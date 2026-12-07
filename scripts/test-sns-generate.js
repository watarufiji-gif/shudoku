#!/usr/bin/env node
'use strict';

/**
 * test-sns-generate.js — Phase 3（下書き生成と毎週の自動下書き）の検証。
 *
 *   node scripts/test-sns-generate.js          … オフライン（DB・ネットワーク・Claude に触らない。Claude は偽物）
 *   SNS_DRY_RUN=true node scripts/test-sns-generate.js --db
 *                                               … 加えて、本物の Supabase に、検証用の行だけを作る確認
 *                                                 （Claude は偽物のまま。作った行・画像は最後に片付ける）
 *
 * 本物の Claude を呼ぶ確認は、このスクリプトではなく scripts/sns-generate-sample.js（費用がかかるため、別）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FN = path.join(ROOT, 'netlify', 'functions');
const lib = (name) => require(path.join(FN, 'lib', name));
const fn = (name) => require(path.join(FN, name));
const { fakeSupabase } = require('./lib/fake-supabase');

const tests = [];
const test = (name, f) => tests.push({ name, f });

// ── 道具 ────────────────────────────────────────────────────────────────────
const ENV_KEYS = ['SNS_DRAFT_GENERATOR', 'SNS_DRY_RUN', 'MICROCMS_API_KEY', 'MICROCMS_SERVICE_DOMAIN', 'SITE_URL', 'URL', 'ADMIN_PASSWORD', 'INTERNAL_FUNCTION_SECRET', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'RESEND_API_KEY', 'ADMIN_NOTIFY_EMAIL', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function resetEnv(extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, extra);
}
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const assertEq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
async function assertRejects(f, includes, m) {
  try { await f(); } catch (err) {
    if (includes && !String(err.message).includes(includes)) throw new Error(`${m || 'エラー文言'}: 「${err.message}」に「${includes}」が含まれません`);
    return err;
  }
  throw new Error(`${m || 'エラーになるはず'}が、成功しました`);
}
async function quiet(f) {
  const o = [console.log, console.warn, console.error];
  const logs = [];
  console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
  try { return { value: await f(), logs }; } finally { [console.log, console.warn, console.error] = o; }
}

const { BOOK, TAGS, makePlan } = require('./lib/sns-fixtures');

function fakeClient(responders) {
  const calls = [];
  const queue = responders.slice();
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push(JSON.parse(JSON.stringify(params)));
        const r = queue.length > 1 ? queue.shift() : queue[0];
        return typeof r === 'function' ? r(params) : r;
      },
    },
  };
}
const textResp = (text, usage) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: usage || { input_tokens: 2000, output_tokens: 1500 } });
const planResp = (plan, usage) => textResp(JSON.stringify(plan), usage);

function seedPost(over = {}) {
  const sb = fakeSupabase();
  sb._db.sns_posts.push({
    id: 'post-1', source_url: BOOK.url, source_title: BOOK.title, slides: [], caption: '', hashtags: [], image_urls: [],
    status: 'draft', origin: 'weekly_auto', gen_status: 'generating', gen_error: null, render_warnings: [], is_test: true,
    book_title: BOOK.title, book_slug: BOOK.slug, issue_label: '第44週', updated_at: '2026-11-14T01:05:00.000Z', ...over,
  });
  return sb;
}
function spyNotify() {
  const calls = { ready: [], failure: [] };
  return {
    calls,
    notify: {
      notifyDraftReady: async (a) => { calls.ready.push(a); return { sent: false }; },
      notifyGenerateFailure: async (a) => { calls.failure.push(a); return { sent: false }; },
    },
  };
}
const fakeBooks = (book = BOOK) => ({ fetchBookBySlug: async () => book, fetchBooksPublishedOn: async () => (book ? [book] : []) });

// ═══ 1) 検証（lib/sns-validate.js）══════════════════════════════════════════
test('検証: 正しい企画は通り、ロール・hook・リンク・ハッシュタグが整う', async () => {
  const v = lib('sns-validate.js');
  const r = v.validatePlan(makePlan({ hashtags: TAGS.map((t, i) => (i % 2 ? `#${t}` : t)) }), BOOK);
  assert(r.ok, JSON.stringify(r.errors));
  assertEq(r.value.slides.map((s) => s.role), ['hook', ...Array(8).fill('point'), 'cta'], 'ロール');
  assert(r.value.slides[0].headline === r.value.hook, '1枚目の見出しが hook と同じになっていません');
  assert(r.value.threads_text === makePlan().threads_text && !r.value.threads_text.includes('http'), '本文にリンクを付けてはいけません');
  assert(r.value.hashtags.length === 25 && r.value.hashtags.every((t) => !t.startsWith('#')), 'ハッシュタグの整形');
});

test('検証: Threads 本文は300字まで（リンクなし）。以前の形の末尾リンクは取り除く／本文の URL・# は不可', async () => {
  const v = lib('sns-validate.js');
  assert(v.THREADS_BODY_MAX === 300, `本文の上限 ${v.THREADS_BODY_MAX}`);
  const ok = v.validatePlan(makePlan({ threads_text: 'あ'.repeat(300) }), BOOK);
  assert(ok.ok && ok.value.threads_text === 'あ'.repeat(300), JSON.stringify(ok.errors));
  const ng = v.validatePlan(makePlan({ threads_text: 'あ'.repeat(301) }), BOOK);
  assert(!ng.ok && ng.errors.some((e) => e.field === 'threads_text' && e.message.includes('300字以内')), JSON.stringify(ng.errors));
  // 「リンク必須」は、やめた（リンクが無くても通る。以前の形の末尾リンクは、取り除かれて本文だけが残る）
  const legacy = v.validatePlan(makePlan({ threads_text: `${'い'.repeat(100)}\n\n${v.THREADS_LINK}` }), BOOK);
  assert(legacy.ok && legacy.value.threads_text === 'い'.repeat(100), `以前の形: ${JSON.stringify(legacy.value.threads_text)}`);
  assert(!v.validatePlan(makePlan({ threads_text: 'あ'.repeat(59) }), BOOK).ok, '短すぎる本文が通っています');
  assert(!v.validatePlan(makePlan({ threads_text: `${'あ'.repeat(100)} #読書` }), BOOK).ok, '本文の # が通っています');
  assert(!v.validatePlan(makePlan({ threads_text: `${'あ'.repeat(100)} https://example.com/x` }), BOOK).ok, '本文のURLが通っています');
  assertEq(Array.from('😀'.repeat(300)).length, 300, '絵文字も1文字');
});

test('Threads のリンク: 返信に付けるリンクは https://syudoku.com/?utm_source=threads。保存のときも本文には付かない', async () => {
  const v = lib('sns-validate.js');
  assert(v.THREADS_LINK === 'https://syudoku.com/?utm_source=threads', `リンク ${v.THREADS_LINK}`);
  const u = new URL(v.THREADS_LINK);
  assert(u.origin === 'https://syudoku.com' && u.searchParams.get('utm_source') === 'threads', 'utm_source=threads が付いていません');
  const saved = v.validateForSave(makePlan({ threads_text: 'あ'.repeat(100) }), BOOK).value.threads_text;
  assert(!saved.includes('http'), '保存のときも、本文にリンクは付かない');
});

test('配信の時刻: 配信の案内に、10時以外の時刻（朝9時・9:00 など）が入っていたら不合格。10時・時刻なし・配信と関係ない時刻・「3時間」（長さ）は通る', async () => {
  const v = lib('sns-validate.js');
  const wrong = ['毎週土曜の朝9時に1冊だけ届く。', '朝9:00に届く', '9時半にお届け', '午後10時に配信', '夜10時にメールが届く', '九時に届く', '土曜の朝9時に更新', '毎週土曜の朝９時にメール', '朝10時30分に届く', '毎週土曜、朝8時に1冊だけ配信', '土曜の朝11時にお届け', '朝0:00に届く'];
  for (const t of wrong) assert(v.findWrongDeliveryTimes(t).length === 1, `誤りとして検出されるはず: ${t}`);
  const fine = ['毎週土曜の朝10時に届きます', '毎週土曜の朝、1冊だけ届く', '毎週土曜の朝１０時に配信', '十時に届く', '毎週土曜の朝10:00に届く', '朝10時00分に届く', '1冊を3日で読む。午後3時のおやつの話', '3時間かけて届く', '朝6時に起きる人の話。毎週土曜に届く', '10冊ではなく1冊'];
  for (const t of fine) assert(v.findWrongDeliveryTimes(t).length === 0, `通るはず: ${t}`);
  assert(v.DELIVERY_HOUR === 10 && v.DELIVERY_PHRASE === '毎週土曜の朝、1冊だけ届く', '定数');
  // どの項目に入っていても落ちる（スライド・hook・キャプション・Threads）。理由に、固定の文言と「朝10時」が入る
  const bad = '毎週土曜の朝9時に届く。';
  const cases = {
    スライド: makePlan({ slides: makePlan().slides.map((sl, i) => (i === 9 ? { ...sl, subtext: bad } : sl)) }),
    hook: makePlan({ hook: '朝9時に届く一冊。' }),
    キャプション: makePlan({ caption: makePlan().caption + bad }),
    Threads: makePlan({ threads_text: makePlan().threads_text + bad }),
  };
  for (const [name, plan] of Object.entries(cases)) {
    const res = v.validatePlan(plan, BOOK);
    const e = res.errors.find((x) => x.kind === 'delivery_time');
    assert(!res.ok && e && e.message.includes('朝9時') && e.message.includes('朝10時') && e.message.includes(v.DELIVERY_PHRASE), `${name}: ${JSON.stringify(res.errors)}`);
  }
  assert(v.validatePlan(makePlan({ caption: makePlan().caption + '毎週土曜の朝10時に届きます。' }), BOOK).ok, '10時は通る');
  assert(v.validatePlan(makePlan({ caption: makePlan().caption + `${v.DELIVERY_PHRASE}。` }), BOOK).ok, '固定の文言は通る');
  // 人が保存するときは警告（保存はできる）。承認のときは必ず止まる
  const save = v.validateForSave(cases.キャプション, BOOK);
  assert(save.errors.length === 0 && save.warnings.some((w) => w.kind === 'delivery_time'), JSON.stringify(save));
  assert(!v.validatePlan(cases.キャプション, BOOK).ok, '承認の検査では止まる');
});

test('生成プロンプト: 配信の案内は固定の文言を使わせる。「朝9時」は書かない。時刻を書くなら「朝10時」だけ', async () => {
  const plan = lib('sns-plan.js');
  const v = lib('sns-validate.js');
  const sys = plan.buildSystemPrompt();
  assert(sys.includes(v.DELIVERY_PHRASE) && sys.includes('朝10時') && sys.includes('配信の案内'), '固定の文言と朝10時が入っていません');
  assert(!/朝9時|9:00|９時|9時/.test(sys), 'プロンプトに「9時」が残っています（誤った時刻を、例としても出さない）');
  assert(sys.includes('それ以外の時刻は誤り'), '10時以外は誤りと伝えている');
  // 再生成のときの理由にも、具体的に伝わる
  const res = v.validatePlan(makePlan({ caption: makePlan().caption + '毎週土曜の朝9時に届く。' }), BOOK);
  const user = plan.buildUserPrompt({ book: BOOK, feedback: res.errors, previous: makePlan() });
  assert(user.includes('朝9時') && user.includes('朝10時') && user.includes(v.DELIVERY_PHRASE), '再生成の理由に、誤った時刻と正しい案内が入っていません');
  // 配信の実際の時刻と、定数がずれていない（send-weekly は UTC 1:00 = JST 10:00）
  const toml = require('fs').readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  const m = toml.match(/\[functions\."send-weekly"\]\s*\n\s*schedule = "(\d+) (\d+) \* \* (\d)"/);
  assert(m && (Number(m[2]) + 9) % 24 === v.DELIVERY_HOUR && Number(m[1]) === 0 && m[3] === '6', `send-weekly のスケジュールと DELIVERY_HOUR が合いません: ${m && m[0]}`);
});

test('検証: 禁止語（一覧の全部）は、どの項目にあっても落ちる（理由に語とカテゴリが入る）', async () => {
  const v = lib('sns-validate.js');
  let n = 0;
  for (const [category, words] of Object.entries(v.FORBIDDEN_WORDS)) {
    for (const word of words) {
      n++;
      for (const field of ['caption', 'threads_text', 'hook', 'slide']) {
        const plan = makePlan();
        if (field === 'caption') plan.caption += word;
        if (field === 'threads_text') plan.threads_text += word;
        if (field === 'hook') plan.hook = `これは${word}`;
        if (field === 'slide') plan.slides[4].headline = `${word}の一冊`;
        const r = v.validatePlan(plan, { title: '無関係な題名', author: '著者', quote: '引用' });
        const hit = r.errors.find((e) => e.message.includes(`「${word}」`) && e.message.includes(category));
        assert(hit, `${field} の「${word}」（${category}）が検出されません: ${JSON.stringify(r.errors.map((e) => e.message))}`);
      }
    }
  }
  assert(n === 19, `禁止語の数 ${n}`);
});

test('検証: 題名・著者名・引用に含まれる語は除外（題名を書いただけでは弾かない）。それ以外の使い方は弾く', async () => {
  const v = lib('sns-validate.js');
  const book = { title: '大人の教養 世界を読み解く', author: '要約 太郎', quote: '限定された世界を、絶対に忘れない。' };
  const exempt = '『大人の教養』を読む。著者は要約 太郎。「限定された世界を、絶対に忘れない。」';
  assertEq(v.findForbidden(exempt, book), [], '除外される');
  assertEq(v.findForbidden('教養を身につけよう', book).map((h) => h.word), ['教養'], '題名の外の使い方は弾く');
  assertEq(v.findForbidden('これは絶対におすすめ', book).map((h) => h.word), ['絶対'], '引用の外の使い方は弾く');
  const plan = makePlan();
  plan.caption += '「大人の教養」という題名に惹かれて。';
  assert(v.validatePlan(plan, book).ok, '題名を書いただけで弾かれています');
  plan.caption += 'この本は教養になる。';
  assert(!v.validatePlan(plan, book).ok, '題名の外の「教養」が通っています');
});

test('検証: hook は30字以内・禁止語なし・題名の繰り返しだけは不可（改行・空白は数えない）', async () => {
  const v = lib('sns-validate.js');
  const hookOf = (h) => v.validatePlan(makePlan({ hook: h }), BOOK);
  assert(hookOf('あ'.repeat(30)).ok, '30字は通るはず');
  assert(hookOf('あ'.repeat(15) + '\n' + 'い'.repeat(15)).ok, '改行は数えない（30字）');
  const long = hookOf('あ'.repeat(31));
  assert(!long.ok && long.errors.some((e) => e.field === 'hook' && e.message.includes('30字以内') && e.message.includes('31字')), JSON.stringify(long.errors));
  for (const rep of ['チョコレートの世界史', '「チョコレートの世界史」', '『チョコレートの世界史』を読む', 'チョコレートの世界史 近代ヨーロッパが磨き上げた褐色の宝石', '近代ヨーロッパが磨き上げた褐色の宝石']) {
    const r = hookOf(rep);
    assert(!r.ok && r.errors.some((e) => e.message.includes('そのまま繰り返し')), `題名の繰り返しが通っています: ${rep}`);
  }
  assert(hookOf('甘い一粒の、長い旅。').ok, '題名を繰り返さない hook は通るはず');
  assert(!hookOf('衝撃の一冊').ok, 'hook の禁止語が通っています');
  assert(!hookOf('').ok, '空の hook が通っています');
});

test('検証: ハッシュタグ（# 除去・重複除去・25個に切る・最低15個）・キャプション（URL不可・プロフィール誘導）・トピックタグ・スライド10枚', async () => {
  const v = lib('sns-validate.js');
  assertEq(v.normalizeHashtagList(['#読書', '＃週読', ' 本 ', 'ab c', '', '#', '読書', 'READ', 'read', null]), ['読書', '週読', '本', 'abc', 'READ'], '整形');
  const many = makePlan({ hashtags: Array.from({ length: 40 }, (_, i) => `タグ${i}`) });
  assert(v.validatePlan(many, BOOK).value.hashtags.length === 25, '25個に切られていません');
  const few = v.validatePlan(makePlan({ hashtags: ['a', 'b', 'c'] }), BOOK);
  assert(!few.ok && few.errors.some((e) => e.field === 'hashtags'), '少ないハッシュタグが通っています');
  const url = makePlan(); url.caption += ' https://syudoku.com/';
  assert(!v.validatePlan(url, BOOK).ok, 'キャプションのURLが通っています');
  const noLink = makePlan({ caption: 'あ'.repeat(100) });
  assert(!v.validatePlan(noLink, BOOK).ok, 'プロフィールの誘導が無いのに通っています');
  const tags = (t) => v.validatePlan(makePlan({ threads_topic_tag: t }), BOOK);
  assert(tags('#読書').ok && tags('#読書').value.threads_topic_tag === '読書', '先頭の # を外すはず');
  assert(!tags('').ok && !tags('a.b').ok && !tags('a&b').ok && !tags('あ'.repeat(51)).ok, 'トピックタグの規則');
  const nine = makePlan(); nine.slides = nine.slides.slice(0, 9);
  assert(!v.validatePlan(nine, BOOK).ok, '9枚が通っています');
  const empty = makePlan(); empty.slides[3].headline = '';
  assert(!v.validatePlan(empty, BOOK).ok, '見出しが空のスライドが通っています');
});

// ═══ 2) 本の取得（lib/books.js）═════════════════════════════════════════════
test('books: 「その朝の本」は JST の当日 0:00〜翌日 0:00。境界・号・URL（process.env.URL ではなく SITE_URL）', async () => {
  resetEnv({ MICROCMS_API_KEY: 'k', URL: 'http://localhost:8888', SITE_URL: 'https://syudoku.com' });
  const b = lib('books.js');
  const now = new Date('2026-11-14T01:05:00Z'); // 土曜 10:05 JST
  const { start, end } = b.jstDayRange(now);
  assertEq([start.toISOString(), end.toISOString()], ['2026-11-13T15:00:00.000Z', '2026-11-14T15:00:00.000Z'], 'JSTの1日');
  const mk = (slug, publishedAt) => ({ slug, title: slug, author: '', publishedAt });
  let seenUrl = null;
  const fetchImpl = async (url, init) => {
    seenUrl = { url, key: init.headers['X-MICROCMS-API-KEY'] };
    return { ok: true, json: async () => ({ contents: [
      mk('prev-2359', '2026-11-13T14:59:59.999Z'), // 前日 23:59:59.999 JST → 対象外
      mk('start-0000', '2026-11-13T15:00:00.000Z'), // 当日 0:00 JST → 対象
      mk('morning-0900', '2026-11-14T00:00:00.000Z'), // 当日 9:00 JST → 対象
      mk('end-2359', '2026-11-14T14:59:59.999Z'), // 当日 23:59:59.999 JST → 対象
      mk('next-0000', '2026-11-14T15:00:00.000Z'), // 翌日 0:00 JST → 対象外
    ] }) };
  };
  const got = await b.fetchBooksPublishedOn(now, { fetchImpl });
  assertEq(got.map((x) => x.slug), ['start-0000', 'morning-0900', 'end-2359'], '範囲の判定');
  assert(decodeURIComponent(seenUrl.url).includes('publishedAt[greater_than]2026-11-13T14:59:59.999Z[and]publishedAt[less_than]2026-11-14T15:00:00.000Z'), seenUrl.url);
  assert(seenUrl.url.includes('shudoku.microcms.io') && seenUrl.key === 'k', '宛先・キー');
  assert(got[1].url === 'https://syudoku.com/morning-0900.html' && !got[1].url.includes('localhost'), `URL ${got[1].url}`);
  assert(b.issueLabelFor('2026-11-14T00:00:00.000Z') === '第46週' && b.issueLabelFor('2026-10-31T00:00:00.000Z') === '第44週', '号');
  assert(b.normalizeBook({ title: 'Hello World' }).slug === 'hello-world', 'slug が空のときの代わり');
  resetEnv({});
  await assertRejects(() => b.fetchBooksPublishedOn(now, { fetchImpl }), 'MICROCMS_API_KEY が未設定です');
  resetEnv({ MICROCMS_API_KEY: 'k' });
  await assertRejects(() => b.fetchBooksPublishedOn(now, { fetchImpl: async () => ({ ok: false, status: 500 }) }), 'HTTP 500');
  assert((await b.fetchBookBySlug('x', { fetchImpl: async () => ({ ok: true, json: async () => ({ contents: [] }) }) })) === null, '無いときは null');
});

// ═══ 3) プロンプトと生成（lib/sns-plan.js）══════════════════════════════════
test('プロンプト: 週読の編集者（誤字「件」なし）・声・想定読者・禁止語・本文の上限・リンクは書かせない', async () => {
  const p = lib('sns-plan.js');
  const v = lib('sns-validate.js');
  const sys = p.buildSystemPrompt();
  assert(sys.includes('週読」の編集者') && !sys.includes('マーケター件') && !sys.includes('件コピーライター'), 'ペルソナ');
  assert(sys.includes('断言する') && sys.includes('体言止め') && sys.includes('読む時間がない人'), '声・想定読者');
  for (const words of Object.values(v.FORBIDDEN_WORDS)) for (const w of words) assert(sys.includes(`「${w}」`), `禁止語「${w}」がプロンプトにありません`);
  assert(sys.includes('300字以内') && sys.includes('プロフィールのリンクから') && sys.includes('30字以内'), '制限');
  assert(sys.includes('「#」も URL も書かない') && sys.includes('題名をそのまま繰り返してはいけません'), '本文・hook の注意');
  const user = p.buildUserPrompt({ book: BOOK, research: '調査メモ', feedback: null });
  assert(user.includes(BOOK.title) && user.includes(BOOK.author) && user.includes(BOOK.quote) && user.includes('調査メモ'), '本のデータ');
  const retry = p.buildUserPrompt({ book: BOOK, feedback: [{ message: 'hook は30字以内にしてください（現在35字）。' }, { message: 'caption に使えない語があります：「絶対」（煽り）。' }], previous: { hook: '前回の hook' } });
  assert(retry.includes('不合格') && retry.includes('現在35字') && retry.includes('「絶対」（煽り）') && retry.includes('前回の hook'), '再生成のプロンプトに、具体的な理由と前回の出力が入っていません');
  assert(p.modelName() === 'claude-sonnet-5-5', `既定のモデル ${p.modelName()}`);
  resetEnv({ ANTHROPIC_MODEL: 'claude-opus-5-5' });
  assert(p.modelName() === 'claude-opus-5-5', '環境変数で上書きできるはず');
});

test('生成: 構造化出力で呼ぶ（強制ツール・temperature・thinking の指定なし）。1回で通る／費用を見積もる', async () => {
  resetEnv({});
  const p = lib('sns-plan.js');
  const client = fakeClient([planResp(makePlan(), { input_tokens: 3000, output_tokens: 4000 })]);
  const r = await p.generateValidatedPlan({ client, book: BOOK, skipResearch: true });
  assert(r.ok && r.attempts === 1 && client.calls.length === 1, JSON.stringify({ ok: r.ok, attempts: r.attempts, calls: client.calls.length }));
  const c = client.calls[0];
  assert(c.model === 'claude-sonnet-5-5', `モデル ${c.model}`);
  assert(c.output_config && c.output_config.format && c.output_config.format.type === 'json_schema' && c.output_config.format.schema.required.includes('threads_text'), '構造化出力');
  assert(!('tool_choice' in c) && !('temperature' in c) && !('top_p' in c) && !('top_k' in c) && !('thinking' in c) && !('tools' in c), `使えない指定が入っています: ${Object.keys(c)}`);
  assert(c.max_tokens === 16000 && c.system.includes('週読」の編集者'), 'max_tokens / system');
  assert(Math.abs(r.costUsd - (3000 / 1e6 * 2 + 4000 / 1e6 * 10)) < 1e-9, `費用 ${r.costUsd}`);
});

test('生成: 検証に失敗したら、1回だけ作り直す。2回目のプロンプトに、1回目の理由を具体的に渡す', async () => {
  resetEnv({});
  const p = lib('sns-plan.js');
  const bad = makePlan({ hook: 'あ'.repeat(35), caption: '絶対に読んでください。プロフィールのリンクから。'.repeat(8) });
  const client = fakeClient([planResp(bad), planResp(makePlan())]);
  const r = await p.generateValidatedPlan({ client, book: BOOK, skipResearch: true });
  assert(r.ok && r.attempts === 2 && client.calls.length === 2, `試行 ${r.attempts} / 呼び出し ${client.calls.length}`);
  const second = client.calls[1].messages[0].content;
  assert(second.includes('hook は30字以内') && second.includes('現在35字') && second.includes('「絶対」（煽り）'), `2回目に、理由が具体的に渡っていません:\n${second.slice(0, 600)}`);
  assert(!client.calls[0].messages[0].content.includes('不合格'), '1回目に理由が入っています');
});

test('生成: 2回とも不合格なら、3回目は呼ばずに ok:false（理由つき）', async () => {
  resetEnv({});
  const p = lib('sns-plan.js');
  const client = fakeClient([planResp(makePlan({ hook: 'あ'.repeat(40) }))]);
  const r = await p.generateValidatedPlan({ client, book: BOOK, skipResearch: true });
  assert(!r.ok && r.attempts === 2 && client.calls.length === 2 && r.errors.some((e) => e.field === 'hook'), JSON.stringify({ ok: r.ok, calls: client.calls.length }));
});

test('生成: 市場調査（ウェブ検索）は pause_turn なら続きを依頼する／省略できる／refusal・途中切れ・JSON不正はエラー', async () => {
  resetEnv({});
  const p = lib('sns-plan.js');
  const search = (stop, text) => ({ content: [{ type: 'text', text }], stop_reason: stop, usage: { input_tokens: 10000, output_tokens: 500, server_tool_use: { web_search_requests: 3 } } });
  const client = fakeClient([search('pause_turn', '途中'), search('end_turn', '調査メモ本文'), planResp(makePlan())]);
  const r = await p.generateValidatedPlan({ client, book: BOOK });
  assert(r.ok && client.calls.length === 3, `呼び出し ${client.calls.length}`);
  assert(client.calls[0].tools[0].type === 'web_search_20260209' && client.calls[0].tools[0].max_uses === 5 && !('tool_choice' in client.calls[0]), '調査の呼び出し');
  assert(client.calls[1].messages.length === 2 && client.calls[1].messages[1].role === 'assistant', 'pause_turn の続き');
  assert(client.calls[2].messages[0].content.includes('調査メモ本文'), '調査結果が企画のプロンプトに入っていません');
  assert(r.usage.webSearches === 6, `検索回数 ${r.usage.webSearches}`);
  const skip = fakeClient([planResp(makePlan())]);
  await p.generateValidatedPlan({ client: skip, book: BOOK, skipResearch: true });
  assert(skip.calls.length === 1 && !('tools' in skip.calls[0]), '調査を省略できていません');
  const base = { content: [], usage: {} };
  await assertRejects(() => p.requestPlan({ client: fakeClient([{ ...base, stop_reason: 'refusal' }]), model: 'm', book: BOOK, usage: { inputTokens: 0, outputTokens: 0, webSearches: 0 } }), '辞退');
  await assertRejects(() => p.requestPlan({ client: fakeClient([{ ...base, stop_reason: 'max_tokens' }]), model: 'm', book: BOOK, usage: { inputTokens: 0, outputTokens: 0, webSearches: 0 } }), '途中で切れ');
  await assertRejects(() => p.requestPlan({ client: fakeClient([textResp('これはJSONではありません')]), model: 'm', book: BOOK, usage: { inputTokens: 0, outputTokens: 0, webSearches: 0 } }), 'JSONとして読めません');
});

// ═══ 4) 生成ジョブ（lib/sns-generate-job.js）════════════════════════════════
test('ジョブ: 成功（毎週の自動・DRY RUN）— 10枚の画像が dryrun/ に入り、ready になり、draft のまま。「下書きができました」を1通', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const { runGenerateJob } = lib('sns-generate-job.js');
  const sb = seedPost();
  const n = spyNotify();
  const client = fakeClient([planResp(makePlan())]);
  const { value: r } = await quiet(() => runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { client, notify: n.notify, books: fakeBooks() } }));
  const row = sb._db.sns_posts[0];
  assert(r.ok, JSON.stringify(r));
  assert(row.gen_status === 'ready' && row.gen_error === null && row.status === 'draft', `gen_status=${row.gen_status} status=${row.status}`);
  assert(row.image_urls.length === 10 && row.image_urls.every((u, i) => new RegExp(`/dryrun/post-1/\\d+/slide_${String(i + 1).padStart(2, '0')}\\.jpg$`).test(u)), JSON.stringify(row.image_urls.slice(0, 2)));
  assert(sb._files.size === 10 && [...sb._files.keys()].every((k) => k.includes('/dryrun/post-1/')) && [...sb._files.values()].every((b) => b.length > 1000), 'Storage の保存');
  assert(row.hook === '一粒の甘さに、世界が溶けている。' && row.threads_text === makePlan().threads_text && row.threads_topic_tag === '読書' && row.hashtags.length === 25 && row.slides.length === 10, '内容の保存');
  assert(row.book_title === BOOK.title && row.issue_label === '第44週' && row.book_slug === BOOK.slug, '本の情報（機械的に決めたもの）');
  assertEq(row.render_warnings, [], '警告なし');
  assert(n.calls.ready.length === 1 && n.calls.ready[0].bookTitle === BOOK.title && n.calls.failure.length === 0, '通知');
});

test('ジョブ: 手動の生成は通知しない／DRY RUN でなければ dryrun/ を使わない', async () => {
  resetEnv({});
  const { runGenerateJob } = lib('sns-generate-job.js');
  const sb = seedPost({ origin: 'manual', is_test: false });
  const n = spyNotify();
  const r = await runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { client: fakeClient([planResp(makePlan())]), notify: n.notify, books: fakeBooks() } });
  assert(r.ok && n.calls.ready.length === 0, '手動なのに「下書きができました」を送っています');
  assert([...sb._files.keys()].every((k) => !k.includes('dryrun/')) && sb._db.sns_posts[0].image_urls.length === 10, '本番の保存先のはず');
});

test('ジョブ: 画像に収まらないスライドは止めずに描画し、render_warnings に残す（メールにも書く）', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const { runGenerateJob } = lib('sns-generate-job.js');
  const notifyLib = lib('notify.js');
  const sb = seedPost();
  const plan = makePlan();
  plan.slides[2].headline = '読書の習慣を取り戻すには、まず本を手に取り、静かに読み進め、ノートに書き留め、見返し、次の一冊を選ぶ。'.repeat(3);
  const n = spyNotify();
  const { value: r } = await quiet(() => runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { client: fakeClient([planResp(plan)]), notify: n.notify, books: fakeBooks() } }));
  assert(r.ok, JSON.stringify(r));
  assertEq(sb._db.sns_posts[0].render_warnings, [{ slide: 3, parts: ['headline'] }], '警告');
  assert(sb._db.sns_posts[0].gen_status === 'ready' && sb._db.sns_posts[0].image_urls.length === 10, '止めずに10枚そろっているはず');
  let sent = null;
  resetEnv({ SNS_DRY_RUN: 'true' });
  const res = await quiet(() => notifyLib.notifyDraftReady({ bookTitle: 'X', postId: 'p', warnings: [{ slide: 3, parts: ['headline'] }] }, { sender: async (m) => { sent = m; } }));
  void res; assert(sent === null, 'DRY RUN ではメールを送らない');
  resetEnv({ RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  await notifyLib.notifyDraftReady({ bookTitle: 'X', postId: 'p', warnings: [{ slide: 3, parts: ['headline'] }] }, { sender: async (m) => { sent = m; } });
  assert(sent && sent.subject.includes('今週の下書きができました') && sent.text.includes('スライド3') && sent.text.includes('/admin-sns') && sent.text.includes('承認するまで'), JSON.stringify(sent));
});

test('ジョブ: 失敗（Claude のエラー／2回とも不合格／APIキーなし）— gen_status=failed・gen_error・通知1通。下書きは draft のまま', async () => {
  const { runGenerateJob } = lib('sns-generate-job.js');
  resetEnv({ SNS_DRY_RUN: 'true' });
  let sb = seedPost(); let n = spyNotify();
  let r = (await quiet(() => runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { client: { messages: { create: async () => { throw new Error('API down'); } } }, notify: n.notify, books: fakeBooks() } }))).value;
  assert(!r.ok && sb._db.sns_posts[0].gen_status === 'failed' && sb._db.sns_posts[0].gen_error.includes('API down') && sb._db.sns_posts[0].status === 'draft', JSON.stringify(sb._db.sns_posts[0]));
  assert(n.calls.failure.length === 1 && n.calls.failure[0].origin === 'weekly_auto', '失敗の通知');

  sb = seedPost(); n = spyNotify();
  r = (await quiet(() => runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { client: fakeClient([planResp(makePlan({ hook: 'あ'.repeat(40) }))]), notify: n.notify, books: fakeBooks() } }))).value;
  assert(!r.ok && sb._db.sns_posts[0].gen_status === 'failed' && sb._db.sns_posts[0].gen_error.includes('検証に通りません') && sb._db.sns_posts[0].gen_error.includes('30字以内'), sb._db.sns_posts[0].gen_error);
  assert(sb._files.size === 0, '不合格なのに画像を作っています');

  sb = seedPost(); n = spyNotify(); resetEnv({ SNS_DRY_RUN: 'true' });
  r = (await quiet(() => runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { notify: n.notify, books: fakeBooks() } }))).value;
  assert(!r.ok && sb._db.sns_posts[0].gen_error.includes('ANTHROPIC_API_KEY が未設定です'), sb._db.sns_posts[0].gen_error);
});

test('ジョブ: 取れない状態は何もしない／同時に2回呼んでも、生成（Claude の呼び出し）は1回だけ', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const { runGenerateJob } = lib('sns-generate-job.js');
  for (const gen_status of ['ready', 'failed']) {
    const sb = seedPost({ gen_status }); const client = fakeClient([planResp(makePlan())]);
    const r = await runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps: { client, notify: spyNotify().notify, books: fakeBooks() } });
    assert(r.skipped && r.reason === `gen_status_${gen_status}` && client.calls.length === 0, `${gen_status}: ${JSON.stringify(r)}`);
  }
  assert((await runGenerateJob({ supabase: seedPost(), postId: 'nope', deps: {} })).reason === 'not_found', '存在しない');
  const sb = seedPost(); const client = fakeClient([planResp(makePlan())]); const n = spyNotify();
  const deps = { client, notify: n.notify, books: fakeBooks() };
  const rs = (await quiet(() => Promise.all([runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps }), runGenerateJob({ supabase: sb, postId: 'post-1', skipResearch: true, deps })]))).value;
  assert(client.calls.length === 1 && rs.filter((x) => x.ok).length === 1 && rs.filter((x) => x.skipped).length === 1, `Claude の呼び出し ${client.calls.length} 回 / ${JSON.stringify(rs)}`);
  assert(n.calls.ready.length === 1, 'メールが二重です');
});

test('ジョブ: 本のデータは microCMS が先。無ければ元のURLのページ。どちらも無ければエラー', async () => {
  resetEnv({});
  const { resolveBook } = lib('sns-generate-job.js');
  assert((await resolveBook({ book_slug: 'x' }, { booksLib: fakeBooks(BOOK) })).title === BOOK.title, 'microCMS');
  const viaPage = await resolveBook({ book_slug: 'x', source_url: 'https://example.com/a', book_title: '題名' }, { booksLib: fakeBooks(null), fetchSource: async () => ({ title: 'ページの題名', body: '本文の抜粋' }) });
  assert(viaPage.title === '題名' && viaPage.description === '本文の抜粋' && viaPage.url === 'https://example.com/a', JSON.stringify(viaPage));
  await assertRejects(() => resolveBook({}, { booksLib: fakeBooks(null) }), '見つかりません');
});

// ═══ 5) 毎週の自動下書き（sns-draft-weekly.js）══════════════════════════════
test('毎週: 今日の本が無ければ何もしない／あれば行を作って起動（承認はしない・draft）／2回目は作らない（SNS_DRAFT_GENERATOR=api のとき）', async () => {
  resetEnv({ SNS_DRY_RUN: 'true', SNS_DRAFT_GENERATOR: 'api' });
  const { run } = fn('sns-draft-weekly.js');
  const started = [];
  const internal = { callInternal: async (name, payload) => { started.push({ name, payload }); } };
  const n = spyNotify();
  let sb = fakeSupabase();
  let r = await run({ supabase: sb, deps: { books: fakeBooks(null), internal, notify: n.notify } });
  assert(r.status === 'no_book' && sb._db.sns_posts.length === 0 && started.length === 0, '本が無いのに作っています');

  sb = fakeSupabase();
  const book = { ...BOOK, issueLabel: '第46週' };
  r = (await quiet(() => run({ supabase: sb, deps: { books: fakeBooks(book), internal, notify: n.notify } }))).value;
  assert(r.status === 'started' && sb._db.sns_posts.length === 1, JSON.stringify(r));
  const row = sb._db.sns_posts[0];
  assert(row.origin === 'weekly_auto' && row.gen_status === 'generating' && row.status === 'draft' && row.is_test === true, JSON.stringify(row));
  assert(row.book_slug === book.slug && row.book_title === book.title && row.issue_label === '第46週' && row.source_url === book.url, '本の情報');
  assertEq(started, [{ name: 'generate', payload: { post_id: row.id } }], '起動');

  r = (await quiet(() => run({ supabase: sb, deps: { books: fakeBooks(book), internal, notify: n.notify } }))).value;
  assert(r.status === 'already_exists' && sb._db.sns_posts.length === 1 && started.length === 1, '2回目に作っています');
  // アーカイブ済みなら、作り直せる
  sb._db.sns_posts[0].status = 'archived';
  r = (await quiet(() => run({ supabase: sb, deps: { books: fakeBooks(book), internal, notify: n.notify } }))).value;
  assert(r.status === 'started' && sb._db.sns_posts.length === 2, 'アーカイブ済みのとき、作り直せるはず');
});

test('毎週: 検証用（DRY RUN）の行と本番の行は、別々に数える。DB のユニーク違反（同時実行）も「すでにある」として扱う', async () => {
  const { run } = fn('sns-draft-weekly.js');
  const internal = { callInternal: async () => {} };
  const n = spyNotify();
  resetEnv({ SNS_DRAFT_GENERATOR: 'api' });
  let sb = fakeSupabase(); sb.uniqueWeeklyAuto = true;
  sb._db.sns_posts.push({ id: 't', origin: 'weekly_auto', book_slug: BOOK.slug, status: 'draft', is_test: true });
  let r = (await quiet(() => run({ supabase: sb, deps: { books: fakeBooks(), internal, notify: n.notify } }))).value;
  assert(r.status === 'started' && sb._db.sns_posts.filter((p) => !p.is_test).length === 1, '検証用の行があっても、本番の行は作れるはず');
  // 同時実行：存在確認をすり抜けて、DBのユニークインデックスに当たる
  sb = fakeSupabase(); sb.uniqueWeeklyAuto = true;
  sb._db.sns_posts.push({ id: 'x', origin: 'weekly_auto', book_slug: BOOK.slug, status: 'draft', is_test: false });
  const realFrom = sb.from.bind(sb);
  let first = true;
  sb.from = (t) => {
    if (t === 'sns_posts' && first) { first = false; const q = { eq: () => q, neq: () => Promise.resolve({ data: [], error: null }) }; return { select: () => q }; }
    return realFrom(t);
  };
  r = (await quiet(() => run({ supabase: sb, deps: { books: fakeBooks(), internal, notify: n.notify } }))).value;
  assert(r.status === 'already_exists' && sb._db.sns_posts.length === 1, JSON.stringify(r));
});

test('毎週: 起動に失敗したら、行を failed にして通知する。環境変数が足りないときは、何が足りないかを返す', async () => {
  const { run, handler } = fn('sns-draft-weekly.js');
  resetEnv({ SNS_DRY_RUN: 'true', SNS_DRAFT_GENERATOR: 'api' });
  const n = spyNotify();
  const sb = fakeSupabase();
  const r = (await quiet(() => run({ supabase: sb, deps: { books: fakeBooks(), internal: { callInternal: async () => { throw new Error('未実装'); } }, notify: n.notify } }))).value;
  assert(r.status === 'start_failed' && sb._db.sns_posts[0].gen_status === 'failed' && sb._db.sns_posts[0].gen_error.includes('生成を開始できませんでした'), JSON.stringify(sb._db.sns_posts[0]));
  assert(n.calls.failure.length === 1 && n.calls.failure[0].origin === 'weekly_auto', '失敗の通知');
  resetEnv({ SNS_DRY_RUN: 'true', SNS_DRAFT_GENERATOR: 'api', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'dummy' });
  const res = (await quiet(() => handler())).value;
  assert(res.statusCode === 500 && JSON.parse(res.body).error.includes('MICROCMS_API_KEY が未設定です'), res.body);
});

test('毎週: SNS_DRAFT_GENERATOR が未設定・claude_task・不明な値のときは、API を呼ばず（本の取得も行の作成もせず）ログだけで終わる。api のときだけ生成する', async () => {
  const { run, draftGenerator } = fn('sns-draft-weekly.js');
  const internal = { callInternal: async () => { throw new Error('呼んではいけません'); } };
  const books = { fetchBooksPublishedOn: async () => { throw new Error('本の取得をしてはいけません'); } };
  for (const extra of [{}, { SNS_DRAFT_GENERATOR: 'claude_task' }, { SNS_DRAFT_GENERATOR: 'typo' }, { SNS_DRAFT_GENERATOR: '' }]) {
    resetEnv({ SNS_DRY_RUN: 'true', ...extra });
    assert(draftGenerator() === 'claude_task', `既定は claude_task: ${JSON.stringify(extra)}`);
    const sb = fakeSupabase();
    const { value: r, logs } = await quiet(() => run({ supabase: sb, deps: { books, internal } }));
    assert(r.status === 'skipped_claude_task' && sb._db.sns_posts.length === 0, JSON.stringify(r));
    assert(logs.some((l) => l.includes('claude_task')), 'ログを残す');
  }
  resetEnv({ SNS_DRY_RUN: 'true', SNS_DRAFT_GENERATOR: 'api' });
  assert(draftGenerator() === 'api', 'api');
  const started = [];
  const r = (await quiet(() => run({ supabase: fakeSupabase(), deps: { books: fakeBooks({ ...BOOK, issueLabel: '第46週' }), internal: { callInternal: async (n) => { started.push(n); } }, notify: spyNotify().notify } }))).value;
  assert(r.status === 'started' && started[0] === 'generate', JSON.stringify(r));
});

test('netlify.toml: sns-draft-weekly は毎週土曜 10:05 JST（UTC 5 1 * * 6）。send-weekly（10:00）の5分後', async () => {
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  assert(/\[functions\."sns-draft-weekly"\]\s*\n\s*schedule = "5 1 \* \* 6"/.test(toml), 'スケジュールが違います');
  assert(/\[functions\."send-weekly"\]\s*\n\s*schedule = "0 1 \* \* 6"/.test(toml), 'send-weekly のスケジュールが変わっています');
});

// ═══ 6) 画面からの入口 ══════════════════════════════════════════════════════
test('sns-generate（画面からの入口）: 認証・入力の検査・行を作って起動（202）・起動失敗は503で failed・GET で状態', async () => {
  const { handle, _internal } = fn('sns-generate.js');
  resetEnv({ ADMIN_PASSWORD: 'pw', SNS_DRY_RUN: 'true' });
  const auth = { authorization: 'Bearer pw' };
  const sb = fakeSupabase();
  const started = [];
  const deps = { getSupabase: () => sb, callInternal: async (name, payload) => { started.push({ name, payload }); } };
  assert((await handle({ httpMethod: 'POST', headers: {}, body: '{}' }, deps)).statusCode === 401, '認証なし');
  assert((await handle({ httpMethod: 'POST', headers: auth, body: '{}' }, deps)).statusCode === 400, 'url なし');
  assert((await handle({ httpMethod: 'POST', headers: auth, body: JSON.stringify({ url: 'ftp://x' }) }, deps)).statusCode === 400, 'http(s) 以外');
  assert((await handle({ httpMethod: 'PUT', headers: auth, body: '{}' }, deps)).statusCode === 405, 'PUT');
  const res = await handle({ httpMethod: 'POST', headers: auth, body: JSON.stringify({ url: 'https://syudoku.com/chocolate-no-sekaishi.html', skipResearch: true }) }, deps);
  const body = JSON.parse(res.body);
  const row = sb._db.sns_posts[0];
  assert(res.statusCode === 202 && body.postId === row.id, res.body);
  assert(row.gen_status === 'generating' && row.origin === 'manual' && row.status === 'draft' && row.book_slug === 'chocolate-no-sekaishi' && row.is_test === true, JSON.stringify(row));
  assertEq(started, [{ name: 'generate', payload: { post_id: row.id, skip_research: true } }], '起動');
  assert(_internal.slugFromOwnUrl('https://example.com/abc.html') === null && _internal.slugFromOwnUrl('https://syudoku.com/') === null && _internal.slugFromOwnUrl('https://syudoku.com/x') === 'x', 'slug の取り出し');
  // GET
  const g = JSON.parse((await handle({ httpMethod: 'GET', headers: auth, queryStringParameters: { postId: row.id } }, deps)).body);
  assert(g.gen_status === 'generating' && g.images === 0, JSON.stringify(g));
  assert((await handle({ httpMethod: 'GET', headers: auth, queryStringParameters: { postId: 'nope' } }, deps)).statusCode === 404, '存在しない');
  assert((await handle({ httpMethod: 'GET', headers: auth, queryStringParameters: {} }, deps)).statusCode === 400, 'postId なし');
  // 起動に失敗
  const failing = { ...deps, callInternal: async () => { throw new Error('未実装'); } };
  const r503 = await handle({ httpMethod: 'POST', headers: auth, body: JSON.stringify({ url: 'https://example.com/a' }) }, failing);
  assert(r503.statusCode === 503 && sb._db.sns_posts[1].gen_status === 'failed' && sb._db.sns_posts[1].gen_error.includes('生成を開始できませんでした'), r503.body);
});

test('sns-generate-background（入口）: 内部認証または管理者。post_id 必須。生成ジョブを呼ぶだけ', async () => {
  const { handle } = fn('sns-generate-background.js');
  const secret = 'z'.repeat(40);
  resetEnv({ ADMIN_PASSWORD: 'pw', INTERNAL_FUNCTION_SECRET: secret });
  const calls = [];
  const deps = { getSupabase: () => ({}), runGenerateJob: async (a) => { calls.push(a); return { ok: true }; } };
  assert((await handle({ httpMethod: 'POST', headers: {}, body: '{"post_id":"p"}' }, deps)).statusCode === 401, '認証なし');
  assert((await handle({ httpMethod: 'GET', headers: { 'x-internal-secret': secret } }, deps)).statusCode === 405, 'GET');
  assert((await handle({ httpMethod: 'POST', headers: { 'x-internal-secret': secret }, body: '{}' }, deps)).statusCode === 400, 'post_id なし');
  assert((await handle({ httpMethod: 'POST', headers: { 'x-internal-secret': secret }, body: '{"post_id":"p","skip_research":true}' }, deps)).statusCode === 200 && calls[0].postId === 'p' && calls[0].skipResearch === true, '内部認証');
  assert((await handle({ httpMethod: 'POST', headers: { authorization: 'Bearer pw' }, body: '{"post_id":"q"}' }, deps)).statusCode === 200 && calls[1].postId === 'q', '管理者');
});

// ═══ DB（--db）══════════════════════════════════════════════════════════════
async function runDb(steps) {
  if (process.env.SNS_DRY_RUN !== 'true') throw new Error('--db は SNS_DRY_RUN=true が必須です。例: SNS_DRY_RUN=true node scripts/test-sns-generate.js --db');
  try {
    fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      // オフラインの検証で入れた偽の値が残っていても、本物の接続情報を使う
      if (m && (process.env[m[1]] === undefined || /^SUPABASE_/.test(m[1]))) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (_) { /* .env が無くても、環境変数があれば動く */ }
  require('./lib/retry-fetch').installRetryFetch(); // 一時的な通信エラーは、数回だけ再試行する（この検証だけ）
  const { randomUUID } = require('node:crypto');
  const { getSupabase, BUCKET } = lib('supabase.js');
  const { runGenerateJob } = lib('sns-generate-job.js');
  const { run } = fn('sns-draft-weekly.js');
  const { cleanup, listDryrunFiles } = require('./cleanup-sns-test');
  const supabase = getSupabase();
  const ok = (name, cond, detail) => steps.push({ name, ok: Boolean(cond), detail: detail || '' });
  const count = async (table) => (await supabase.from(table).select('*', { count: 'exact', head: true })).count;
  const subsBefore = await count('subscribers');
  const smokeIds = [];
  const smokeSlug = `smoke-${randomUUID().slice(0, 8)}`;

  try {
    const pre = await supabase.from('sns_posts').select('id').eq('is_test', true);
    ok('Supabase に接続できる（本物のURL・キー）', !pre.error, pre.error && pre.error.message);
    ok('開始前に、is_test の行が残っていない', !pre.error && (pre.data || []).length === 0, pre.error ? '接続できていません' : `${(pre.data || []).length}件`);

    // ① DB の制約：gen_status の check と、weekly_auto の部分ユニークインデックス
    const base = { slides: [], caption: '', hashtags: [], image_urls: [], status: 'draft', origin: 'weekly_auto', book_slug: smokeSlug, is_test: false, gen_status: 'ready' };
    const a = await supabase.from('sns_posts').insert(base).select().maybeSingle();
    if (a.data) smokeIds.push(a.data.id);
    ok('sns_posts に weekly_auto の行（is_test=false）を作れる', !a.error, a.error && a.error.message);
    const dup = await supabase.from('sns_posts').insert(base).select().maybeSingle();
    if (dup.data) smokeIds.push(dup.data.id);
    ok('同じ本の weekly_auto を、DBが二重に作らせない（23505）', dup.error && dup.error.code === '23505', dup.error ? `${dup.error.code} ${dup.error.message}` : '作れてしまった');
    const asTest = await supabase.from('sns_posts').insert({ ...base, is_test: true }).select().maybeSingle();
    if (asTest.data) smokeIds.push(asTest.data.id);
    ok('is_test=true の行は、ユニークインデックスの対象外', !asTest.error, asTest.error && asTest.error.message);
    if (a.data) await supabase.from('sns_posts').update({ status: 'archived' }).eq('id', a.data.id);
    const again = await supabase.from('sns_posts').insert(base).select().maybeSingle();
    if (again.data) smokeIds.push(again.data.id);
    ok('アーカイブ済みなら、同じ本を作り直せる', !again.error, again.error && again.error.message);
    const bad = await supabase.from('sns_posts').update({ gen_status: 'bogus' }).eq('id', a.data.id);
    ok('gen_status は generating / ready / failed 以外を拒否する（check）', Boolean(bad.error));
    const defaults = (await supabase.from('sns_posts').select('gen_status, render_warnings').eq('id', a.data.id).maybeSingle()).data;
    ok('gen_status の既定は ready、render_warnings の既定は []', defaults && defaults.gen_status === 'ready' && Array.isArray(defaults.render_warnings) && defaults.render_warnings.length === 0, JSON.stringify(defaults));
    await supabase.from('sns_posts').delete().in('id', smokeIds.splice(0));

    // ② 生成ジョブ（偽の Claude・本物の DB と Storage）
    const ins = await supabase.from('sns_posts').insert({
      source_url: BOOK.url, slides: [], caption: '', hashtags: [], image_urls: [], status: 'draft', origin: 'weekly_auto',
      book_slug: smokeSlug, book_title: BOOK.title, issue_label: '第46週', gen_status: 'generating', is_test: true,
    }).select().maybeSingle();
    ok('gen_status=generating の行を作れる', !ins.error && ins.data, ins.error && ins.error.message);
    const postId = ins.data.id;
    const n = spyNotify();
    const r = (await quiet(() => runGenerateJob({ supabase, postId, skipResearch: true, deps: { client: fakeClient([planResp(makePlan())]), notify: n.notify, books: fakeBooks({ ...BOOK, slug: smokeSlug }) } }))).value;
    ok('生成ジョブが成功する（偽の Claude）', r.ok, JSON.stringify(r));
    const row = (await supabase.from('sns_posts').select('*').eq('id', postId).maybeSingle()).data;
    ok('gen_status=ready・status=draft のまま・内容が保存されている', row.gen_status === 'ready' && row.status === 'draft' && row.slides.length === 10 && row.threads_text && !row.threads_text.includes('http') && row.hashtags.length === 25 && row.hook, `${row.gen_status}/${row.status}`);
    ok('画像10枚が、Storage の dryrun/ 配下に保存されている', row.image_urls.length === 10 && row.image_urls.every((u) => u.includes('/dryrun/')), `${row.image_urls.length}枚`);
    const head = await fetch(row.image_urls[0], { method: 'HEAD' });
    ok('画像の公開URLを開ける（image/jpeg）', head.ok && /image\/jpeg/.test(head.headers.get('content-type') || ''), `${head.status} ${head.headers.get('content-type')}`);
    ok('「下書きができました」の通知が1通（DRY RUN なので、実際には送らない）', n.calls.ready.length === 1);

    // ③ 毎週の自動下書き（本物の DB。偽の microCMS・偽の起動で、生成ジョブにつなぐ）
    const slug2 = `smoke-${randomUUID().slice(0, 8)}`;
    const book2 = { ...BOOK, slug: slug2, url: `https://syudoku.com/${slug2}.html` };
    const internal = { callInternal: async (name, payload) => { await quiet(() => runGenerateJob({ supabase, postId: payload.post_id, skipResearch: true, deps: { client: fakeClient([planResp(makePlan())]), notify: n.notify, books: fakeBooks(book2) } })); } };
    const w1 = (await quiet(() => run({ supabase, deps: { books: fakeBooks(book2), internal, notify: n.notify } }))).value;
    const wrow = (await supabase.from('sns_posts').select('*').eq('book_slug', slug2)).data || [];
    ok('毎週の自動下書きが、DBに1件できて、生成まで完了する', w1.status === 'started' && wrow.length === 1 && wrow[0].gen_status === 'ready' && wrow[0].is_test === true && wrow[0].image_urls.length === 10, `${w1.status} ${wrow.length}件 ${wrow[0] && wrow[0].gen_status}`);
    const w2 = (await quiet(() => run({ supabase, deps: { books: fakeBooks(book2), internal, notify: n.notify } }))).value;
    const wrow2 = (await supabase.from('sns_posts').select('id').eq('book_slug', slug2)).data || [];
    ok('2回目は作られない（すでにある）', w2.status === 'already_exists' && wrow2.length === 1, `${w2.status} ${wrow2.length}件`);
  } finally {
    if (smokeIds.length) await supabase.from('sns_posts').delete().in('id', smokeIds);
    // 片付けが失敗しても、ここまでの結果を失わない
    try {
      await supabase.from('sns_posts').delete().like('book_slug', 'smoke-%');
      await cleanup({ supabase, yes: true, log: () => {} });
    } catch (err) {
      ok('片付けを完了できた', false, err.message);
    }
  }

  const left = ((await supabase.from('sns_posts').select('id').eq('is_test', true)).data || []).length;
  const leftSmoke = ((await supabase.from('sns_posts').select('id').like('book_slug', 'smoke-%')).data || []).length;
  const files = (await listDryrunFiles(supabase)).length;
  ok('片付け後、検証用の行・画像が残っていない', left === 0 && leftSmoke === 0 && files === 0, `is_test=${left} smoke=${leftSmoke} 画像=${files}`);
  ok('subscribers の件数が変わっていない', (await count('subscribers')) === subsBefore, `${subsBefore}→${await count('subscribers')}`);
  void BUCKET;
}

(async () => {
  let failed = 0;
  console.log('■ Phase 3 オフライン検証');
  for (const t of tests) {
    try {
      await t.f();
      console.log(`  PASS  ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL  ${t.name}\n        → ${err.message}`);
    } finally {
      resetEnv(Object.fromEntries(Object.entries(ORIGINAL_ENV).filter(([, v]) => v !== undefined)));
    }
  }
  console.log(`\n  ${tests.length - failed}/${tests.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);

  if (process.argv.includes('--db')) {
    console.log('\n■ DB の確認（SNS_DRY_RUN=true。Claude は偽物。検証用の行だけを作り、最後に片付ける）');
    const steps = [];
    let stopped = null;
    try {
      await runDb(steps);
    } catch (err) {
      stopped = err;
    }
    for (const s of steps) {
      if (!s.ok) failed++;
      console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}${!s.ok && s.detail ? `\n        → ${s.detail}` : ''}`);
    }
    console.log(`\n  ${steps.filter((s) => s.ok).length}/${steps.length} 件 PASS`);
    if (stopped) {
      const err = stopped;
      failed++;
      console.log(`  FAIL  DBの確認が途中で止まりました\n        → ${err.message}\n        ${String(err.stack || '').split('\n').slice(1, 3).join(' / ')}\n        （残った行は、node scripts/cleanup-sns-test.js --yes と、book_slug が smoke- の行の削除で片付けます）`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
