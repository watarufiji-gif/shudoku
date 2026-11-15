#!/usr/bin/env node
'use strict';

/**
 * sns-generate-sample.js — 本物の Claude で、本1冊分の SNS 企画を作り、出力を一覧にして見せる（確認用）。
 *
 *   node scripts/sns-generate-sample.js <slug>                  … 費用の見込みを表示するだけ（API は呼ばない）
 *   node scripts/sns-generate-sample.js <slug> --yes            … 実際に Claude を呼ぶ（費用がかかる）
 *   node scripts/sns-generate-sample.js <slug> --yes --skip-research   … 市場調査（ウェブ検索）を省く
 *   node scripts/sns-generate-sample.js <slug> --self-test      … 偽の Claude で、スクリプト自体の動作を確認（無料）
 *
 * 書き込みは、ローカルの reports/sns-sample/<slug>/ だけ（画像10枚・plan.json）。
 * DB・Storage・メール・SNS には、一切、触らない。本は microCMS から slug で取る（MICROCMS_API_KEY が要る）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
try {
  fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
} catch (_) { /* .env が無くても、環境変数があれば動く */ }

const L = path.join(ROOT, 'netlify', 'functions', 'lib');
const books = require(path.join(L, 'books'));
const plan = require(path.join(L, 'sns-plan'));
const { renderCarousel } = require(path.join(L, 'render-carousel'));

const args = process.argv.slice(2);
const slug = args.find((a) => !a.startsWith('--'));
const flag = (name) => args.includes(`--${name}`);

// 費用の見込み（Claude Sonnet 5.5：入力 $2 / 出力 $10 per 100万トークン、ウェブ検索 $0.01/回（想定））
function estimate({ skipResearch }) {
  const research = skipResearch ? { low: 0, high: 0 } : { low: 0.07, high: 0.16 }; // 入力 約15〜35k・出力 約1〜2k＋検索 3〜5回
  const planOnce = { low: 0.06, high: 0.13 }; // 入力 約3〜4k・出力 約5〜12k（思考を含む）
  return {
    typical: research.low + planOnce.low + (research.high + planOnce.high - research.low - planOnce.low) / 2,
    low: research.low + planOnce.low,
    high: research.high + planOnce.high,
    worstWithRetry: research.high + planOnce.high * 2, // 検証に失敗して、1回作り直した場合
  };
}
const usd = (n) => `$${n.toFixed(2)}`;

function printPlan(book, result) {
  const v = result.value;
  const bar = '─'.repeat(60);
  console.log(`\n${bar}\n■ ${book.title}（${book.author}）  ${book.issueLabel}\n${bar}`);
  console.log(`\n【hook（1枚目の見出し）】${v.hook}  （${Array.from(v.hook.replace(/\s/g, '')).length}字）`);
  console.log('\n【スライド10枚】');
  for (const s of v.slides) console.log(`  ${String(s.index).padStart(2)} [${s.role}] ${s.headline.replace(/\n/g, ' / ')}${s.subtext ? `\n      └ ${s.subtext}` : ''}`);
  console.log(`\n【Instagram キャプション】（${Array.from(v.caption).length}字）\n${v.caption}`);
  console.log(`\n【ハッシュタグ】（${v.hashtags.length}個）\n${v.hashtags.map((t) => `#${t}`).join(' ')}`);
  console.log(`\n【Threads 本文】（${Array.from(v.threads_text).length}字 / 上限500字）\n${v.threads_text}`);
  console.log(`\n【Threads トピックタグ】${v.threads_topic_tag}`);
  console.log(`\n【検証】${result.ok ? '合格' : `不合格 → ${result.errors.map((e) => e.message).join(' / ')}`}（試行${result.attempts}回）`);
  const u = result.usage;
  console.log(`【使用量】入力 ${u.inputTokens} / 出力 ${u.outputTokens} トークン / ウェブ検索 ${u.webSearches} 回 → 費用の見込み ${result.costUsd != null ? usd(result.costUsd) : '(不明)'}`);
}

(async () => {
  if (!slug) {
    console.error('使い方: node scripts/sns-generate-sample.js <slug> [--yes] [--skip-research] [--self-test]\n例: node scripts/sns-generate-sample.js chocolate-no-sekaishi');
    process.exit(2);
  }
  const skipResearch = flag('skip-research');
  const e = estimate({ skipResearch });
  console.log(`モデル: ${plan.modelName()}（入力 $2 / 出力 $10 per 100万トークン）`);
  console.log(`費用の見込み（1回）: ふつう ${usd(e.typical)}（${usd(e.low)}〜${usd(e.high)}）／検証に失敗して作り直した場合の最大 ${usd(e.worstWithRetry)}${skipResearch ? '（市場調査を省く）' : ''}`);

  const selfTest = flag('self-test');
  if (!flag('yes') && !selfTest) {
    console.log('\nAPI は呼んでいません。実行するには --yes を付けてください。');
    process.exit(0);
  }

  const book = await books.fetchBookBySlug(slug);
  if (!book) {
    console.error(`microCMS に slug「${slug}」の本が見つかりません。`);
    process.exit(1);
  }

  let client;
  if (selfTest) {
    // 偽の Claude（無料）：スクリプト自体の確認用
    const fake = {
      hook: '一粒の甘さに、世界が溶けている。',
      slides: Array.from({ length: 10 }, (_, i) => ({ index: i + 1, role: i === 0 ? 'hook' : i === 9 ? 'cta' : 'point', headline: `見出し${i + 1}。一粒のチョコから、歴史が見える。`, subtext: '' })),
      caption: '一粒のチョコレートの向こうに、数百年の世界史がある。週に一冊、静かな朝に本を紹介する「週読」。今週の一冊は、身近なモノを歴史でたどる新書です。プロフィールのリンクから無料で届きます。',
      hashtags: Array.from({ length: 25 }, (_, i) => `タグ${i + 1}`),
      threads_text: '甘いものを食べる午後に、ふと思う。この一粒は、どこから来たのか。カカオは神々の飲み物だった。砂糖と出会い、工場で固まり、世界に広がった。今週の一冊は、そんな問いをくれる新書です。',
      threads_topic_tag: '読書',
    };
    client = { messages: { create: async () => ({ content: [{ type: 'text', text: JSON.stringify(fake) }], stop_reason: 'end_turn', usage: { input_tokens: 3000, output_tokens: 6000 } }) } };
  } else {
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error('\nANTHROPIC_API_KEY が未設定です（.env または環境変数に設定してください）。API は呼んでいません。');
      process.exit(1);
    }
    client = plan.createClient();
  }

  console.log(`\n本: ${book.title}（${book.issueLabel}）— Claude を呼びます…`);
  const result = await plan.generateValidatedPlan({ client, book, skipResearch: skipResearch || selfTest });
  printPlan(book, result);

  const outDir = path.join(ROOT, 'reports', 'sns-sample', slug);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify({ book: book.title, ok: result.ok, errors: result.errors, value: result.value, research: result.research, usage: result.usage, costUsd: result.costUsd }, null, 2));
  const rendered = await renderCarousel(result.value.slides);
  for (const r of rendered) fs.writeFileSync(path.join(outDir, `slide_${String(r.index).padStart(2, '0')}.jpg`), r.buffer);
  console.log(`\n画像10枚と plan.json を保存しました: ${outDir}`);
  if (rendered.overflowSlides && rendered.overflowSlides.length) console.log(`⚠ 画像に収まらなかったスライド: ${rendered.overflowSlides.join('、')}`);
  process.exit(result.ok ? 0 : 1);
})().catch((err) => {
  console.error(`\nエラー: ${err.message}`);
  process.exit(1);
});
