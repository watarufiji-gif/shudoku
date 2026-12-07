'use strict';

/**
 * SNS投稿（Instagram カルーセル10枚＋キャプション＋Threads 本文）の企画を、Claude で作る。
 *
 * 旧 lib/content-pipeline.js（旧 instagram-generate が使っていた。いまは本文の取得 fetchSource だけを使う）には触らず、新しく作った。違い：
 *   ・ペルソナは「週読の編集者」（旧は「敏腕SNSマーケター件コピーライター」。誤字も解消）
 *   ・声・想定読者・禁止語（lib/sns-validate.js の FORBIDDEN_WORDS）をプロンプトに入れる
 *   ・出力は構造化出力（output_config.format の json_schema）。Claude Sonnet 5.5 は強制ツール呼び出し
 *     （tool_choice any/tool）が 400 になるため、ツール呼び出しには頼らない
 *   ・hook（1枚目の見出し）は LLM が作る。book_title / book_slug / issue_label は呼び出し側が機械的に決める
 *   ・保存前に検証し、引っかかったら、理由を具体的に渡して1回だけ作り直す
 *
 * モデルの既定は claude-sonnet-5-5（ANTHROPIC_MODEL で上書き可）。temperature などのサンプリング指定は、
 * このモデルでは 400 になるため付けない。
 */

const Anthropic = require('@anthropic-ai/sdk');
const {
  FORBIDDEN_WORDS,
  THREADS_BODY_MAX,
  HOOK_MAX,
  NUM_SLIDES,
  IG_PROFILE_LINK_TEXT,
  validatePlan,
  DELIVERY_PHRASE,
  DELIVERY_HOUR,
} = require('./sns-validate');

const { MOTIF_IDS, motifListText } = require('./motifs');

// Threads 本文の最後に必ず入れる固定の1行（型の6番目）
const THREADS_CLOSING = '毎週土曜の朝、1冊だけ届く無料のメールです。';

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS = 16000;
const MAX_RESEARCH_CONTINUATIONS = 3;

// 費用の見積もり用（$ / 100万トークン）。Claude Sonnet 5.5。ウェブ検索は1回あたり $0.01（想定。最新は公式の料金表で確認）
const PRICE_PER_MTOK = { 'claude-sonnet-5-5': { input: 2, output: 10 } };
const WEB_SEARCH_USD = 0.01;

function modelName() {
  return process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
}

function createClient() {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

// ── 構造化出力のスキーマ ───────────────────────────────────────────────────
const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['hook', 'motifs', 'slides', 'caption', 'hashtags', 'threads_text', 'threads_topic_tag'],
  properties: {
    hook: { type: 'string' },
    motifs: { type: 'array', items: { type: 'string', enum: MOTIF_IDS } },
    slides: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'role', 'headline', 'subtext'],
        properties: {
          index: { type: 'integer' },
          role: { type: 'string', enum: ['hook', 'point', 'cta'] },
          headline: { type: 'string' },
          subtext: { type: 'string' },
        },
      },
    },
    caption: { type: 'string' },
    hashtags: { type: 'array', items: { type: 'string' } },
    threads_text: { type: 'string' },
    threads_topic_tag: { type: 'string' },
  },
};

// ── プロンプト ──────────────────────────────────────────────────────────────
function forbiddenListText() {
  return Object.entries(FORBIDDEN_WORDS)
    .map(([category, words]) => `- ${category}：${words.map((w) => `「${w}」`).join('')}`)
    .join('\n');
}

function buildSystemPrompt() {
  return `あなたは「週読」の編集者です。週読は、読書習慣から離れた社会人に向けて、毎週土曜の朝に1冊だけを紹介する、無料のメールの読み物です。広告もセールも勧誘もありません。

# 読者
読む時間がない人。キャリアや教養に漠然と不安がある人。身構えずに、1冊だけ静かに出会いたい人。

# 週読の声
- 断言する。説明しすぎない。体言止めを使う。
- 静かで上品。急かさない。煽らない。
- 事実は、渡された本のデータに書かれていることだけを使う。数字・受賞歴・売れ行き・評判を、作らない。

# 使ってはいけない語（機械的に検査され、1つでも入ると不合格になります）
${forbiddenListText()}
- ただし、本の題名・著者名・引用に含まれる語は、そのまま書いてかまいません。
- 「ベストセラー」は、事実であれば使えます。

# 配信の案内（時刻を間違えないこと）
- 週読の配信を案内するときは、固定の文言「${DELIVERY_PHRASE}」を使う（言い換えてもよいが、時刻は書かない）。
- 配信の時刻（何時か）は、原則として書かない。どうしても書くなら「朝${DELIVERY_HOUR}時」だけ。それ以外の時刻は誤りで、機械的に検査され、不合格になります。

# Instagram カルーセル（画像${NUM_SLIDES}枚）
- 1枚目（hook）：${HOOK_MAX}字以内。読者の手を止める一言。数字・問い・断言・意外性など。本の題名をそのまま繰り返してはいけません。
- 2〜${NUM_SLIDES - 1}枚目（point）：1枚に1つのメッセージ。本の内容を、保存したくなる形に噛み砕く。見出し（headline）は全角20〜28字程度。補足（subtext）は任意で全角30字程度まで（無いときは空文字）。
- 1枚目の絵（motifs）：1枚目には線画のモチーフを入れます。次の一覧から、この本の「中身」に合うものを1〜2個だけ選んでください：${motifListText()}。本の表紙・題名・実在のデザインを連想させるものではなく、本が描く情景・物・季節・感情を表すものを選びます。1個で足りるなら1個。
- ${NUM_SLIDES}枚目（cta）：保存・フォロー・プロフィールのリンクへの、静かな誘い。
- キャプション：最初の2行で、読者の手を止める。URLは書かない。「${IG_PROFILE_LINK_TEXT}無料で届きます」と案内する。
- ハッシュタグ：25個（# は付けない）。大きな語・中くらいの語・ニッチな語を混ぜる。

# Threads
- 本文は、次の6つのブロックを、この順に、空行で区切って書く（型は固定。中身だけを本に合わせる）。全体で200〜280字を目安に、${THREADS_BODY_MAX}字以内（超えると不合格）。
  1. 問いかけ、または心に引っかかる一文（1〜2行。読む人に向けて）
  2. どんな話か：誰が・どこで・何をするか（1〜2行）
  3. 具体的な場面や例を3つ（短く。1行に1つ。改行で並べる）
  4. 読み終えたあとに残るもの（1行）
  5. 著者名『書名』（この1行だけ。例：小川糸『ツバキ文具店』）
  6. 固定の1行：${THREADS_CLOSING}
- 事実は渡された本のデータの範囲だけ。場面は、紹介文にあることから選ぶ（作らない）。
- 本文に「#」も URL も書かない（リンクは、公開のあと、返信として自動で付きます）。
- トピックタグ：1つだけ（例：読書）。「.」と「&」は使えません。

出力は、指定されたJSONの形式だけです。`;
}

function buildUserPrompt({ book, research, feedback, previous }) {
  const lines = [
    '# 紹介する本',
    `題名：${book.title || '(不明)'}`,
    `著者：${book.author || '(不明)'}`,
    book.publisher ? `出版社：${book.publisher}` : null,
    book.category ? `カテゴリ：${book.category}` : null,
    book.issueLabel ? `号：${book.issueLabel}` : null,
    book.quote ? `本からの引用：${book.quote}` : null,
    book.conclusion ? `この一冊で何が変わるか：${book.conclusion}` : null,
    '',
    '## 週読の紹介文（この内容の範囲で書いてください）',
    String(book.description || '').slice(0, 4000) || '(なし)',
  ].filter((l) => l !== null);

  if (research) {
    lines.push('', '# 市場調査（参考。事実として書くのは、上の本のデータだけにしてください）', research.slice(0, 3000));
  }

  if (feedback && feedback.length) {
    lines.push(
      '',
      '# 前回の出力は、次の理由で不合格でした。直してください',
      ...feedback.map((f) => `- ${f.message}`),
      '',
      '## 前回の出力',
      JSON.stringify(previous || {}, null, 2).slice(0, 6000),
      '',
      '上の理由をすべて直した、新しいJSONを出力してください。'
    );
  } else {
    lines.push('', '上の本の、Instagram カルーセル企画と Threads 本文を、JSONで出力してください。');
  }
  return lines.join('\n');
}

// ── 呼び出し ────────────────────────────────────────────────────────────────
function addUsage(total, usage) {
  if (!usage) return;
  total.inputTokens += usage.input_tokens || 0;
  total.outputTokens += usage.output_tokens || 0;
  total.webSearches += (usage.server_tool_use && usage.server_tool_use.web_search_requests) || 0;
}

function estimateCostUsd(usage, model = modelName()) {
  const price = PRICE_PER_MTOK[model];
  if (!price) return null;
  return (usage.inputTokens / 1e6) * price.input + (usage.outputTokens / 1e6) * price.output + usage.webSearches * WEB_SEARCH_USD;
}

function textOf(response) {
  return (response.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** 本の市場調査（ウェブ検索）。サーバーツールが長引いて pause_turn になったら、続きを依頼する。 */
async function researchBook({ client, model, book, usage }) {
  const prompt = `あなたは、読書メディアの編集リサーチャーです。次の本を、SNS（Instagram・Threads）で紹介する企画の参考にするため、ウェブ検索で調べてください。

題名：${book.title}
著者：${book.author}
内容の要約：${String(book.description || '').slice(0, 1500)}

調べること（簡潔に、箇条書きで。合計400〜600字）：
1. この本・テーマに関心を持つ読者の層と悩み
2. 同じテーマで、読者が反応している切り口（問い・数字・意外性）
3. 避けるべき、ありきたりな表現
事実（売れ行き・受賞など）は、検索で確認できたものだけを書いてください。`;

  const messages = [{ role: 'user', content: prompt }];
  let response;
  for (let i = 0; i <= MAX_RESEARCH_CONTINUATIONS; i++) {
    response = await client.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      messages,
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 5 }],
    });
    addUsage(usage, response.usage);
    if (response.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: response.content });
  }
  return textOf(response);
}

/** 企画を1回作る（構造化出力）。 */
async function requestPlan({ client, model, book, research, feedback, previous, usage }) {
  const response = await client.messages.create({
    model,
    max_tokens: MAX_TOKENS,
    system: buildSystemPrompt(),
    messages: [{ role: 'user', content: buildUserPrompt({ book, research, feedback, previous }) }],
    output_config: { format: { type: 'json_schema', schema: PLAN_SCHEMA } },
  });
  addUsage(usage, response.usage);
  if (response.stop_reason === 'refusal') throw new Error('Claude が、この内容の生成を辞退しました（refusal）。');
  if (response.stop_reason === 'max_tokens') throw new Error('Claude の出力が、長すぎて途中で切れました（max_tokens）。');
  const text = textOf(response);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Claude の出力を、JSONとして読めませんでした: ${err.message}`);
  }
}

/**
 * 市場調査 → 企画 → 検証。検証に失敗したら、理由を渡して1回だけ作り直す。
 *   book … lib/books.js の normalizeBook の形
 *   skipResearch … true のとき、市場調査（ウェブ検索）を省く
 *   maxAttempts … 企画を作る最大回数（既定2＝最初の1回＋作り直し1回）
 * 戻り値: { ok, value, errors, attempts, research, usage, costUsd }
 *   ok=false のとき、errors は最後の検証の不合格の理由
 */
async function generateValidatedPlan({ client, model = modelName(), book, skipResearch = false, maxAttempts = 2 }) {
  const usage = { inputTokens: 0, outputTokens: 0, webSearches: 0 };
  let research = '';
  if (!skipResearch) research = await researchBook({ client, model, book, usage });

  let feedback = null;
  let previous = null;
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const plan = await requestPlan({ client, model, book, research, feedback, previous, usage });
    last = validatePlan(plan, book);
    if (last.ok) {
      return { ok: true, value: last.value, errors: [], attempts: attempt, research, usage, costUsd: estimateCostUsd(usage, model) };
    }
    feedback = last.errors;
    previous = plan;
  }
  return { ok: false, value: last.value, errors: last.errors, attempts: maxAttempts, research, usage, costUsd: estimateCostUsd(usage, model) };
}

module.exports = {
  THREADS_CLOSING,
  DEFAULT_MODEL,
  PLAN_SCHEMA,
  modelName,
  createClient,
  buildSystemPrompt,
  buildUserPrompt,
  researchBook,
  requestPlan,
  generateValidatedPlan,
  estimateCostUsd,
};
