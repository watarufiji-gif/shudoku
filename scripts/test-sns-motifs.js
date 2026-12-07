#!/usr/bin/env node
'use strict';

/**
 * test-sns-motifs.js — 「週読の絵柄」（カルーセル1枚目の線画モチーフ）の検証。オフライン（DB・ネットワークに触らない）。
 *   node scripts/test-sns-motifs.js
 */

const path = require('path');
const crypto = require('crypto');
const FN = path.join(__dirname, '..', 'netlify', 'functions', 'lib');
const lib = (n) => require(path.join(FN, n));
const { fakeSupabase } = require('./lib/fake-supabase');
const { BOOK, makePlan } = require('./lib/sns-fixtures');

const tests = [];
const test = (name, f) => tests.push({ name, f });
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const assertEq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
const sha = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

const TSUBAKI_HOOK = '最後に手書きで宛名を書いたのは、誰宛てでしたか。';

test('ライブラリ: 12個以上。id は重複なし。手紙・万年筆・花・椿・本・カップ・窓・鍵・時計・傘・灯り・葉・椅子がある', () => {
  const m = lib('motifs.js');
  assert(m.MOTIF_IDS.length >= 12, `${m.MOTIF_IDS.length}個`);
  assertEq(new Set(m.MOTIF_IDS).size, m.MOTIF_IDS.length, 'id の重複');
  for (const id of ['letter', 'pen', 'flower', 'camellia', 'book', 'cup', 'window', 'key', 'clock', 'umbrella', 'lamp', 'leaf', 'chair']) assert(m.MOTIF_IDS.includes(id), `${id} がありません`);
});

test('ライブラリ: 色はブランドの4色だけ。線の太さは全部同じ。余白（viewBox）も同じ。文字・画像・外部参照を含まない', () => {
  const m = lib('motifs.js');
  const allowed = new Set(Object.values(m.COLORS).map((c) => c.toLowerCase()));
  assertEq([...allowed].sort(), ['#2c2824', '#8b7355', '#c9a962', '#f6f5f1'], '色の定義');
  for (const id of m.MOTIF_IDS) {
    const svg = m.motifSvg(id);
    const colors = (svg.match(/#[0-9a-fA-F]{3,8}\b/g) || []).map((c) => c.toLowerCase());
    assert(colors.length > 0 && colors.every((c) => allowed.has(c)), `${id}: ブランド以外の色 ${JSON.stringify(colors.filter((c) => !allowed.has(c)))}`);
    const widths = new Set((svg.match(/stroke-width="([^"]+)"/g) || []));
    assertEq([...widths], [`stroke-width="${m.STROKE}"`], `${id}: 線の太さ`);
    assert(svg.includes('viewBox="0 0 240 240"'), `${id}: viewBox`);
    assert(!/<(text|image|use|script|foreignObject)\b|href=|url\(/i.test(svg), `${id}: 文字・画像・外部参照`);
    assert(!/stroke="none"|fill="#(?!f6f5f1)/i.test(svg.replace(/fill="none"/g, '')), `${id}: 塗りは地色だけ`);
    assert(svg.includes('stroke-linecap="round"') && svg.includes('stroke-linejoin="round"'), `${id}: 線の端`);
  }
});

test('ライブラリ: 描画が空でない（墨の線がある）。線は外側の余白にはみ出さない', async () => {
  const sharp = require('sharp');
  const m = lib('motifs.js');
  for (const id of m.MOTIF_IDS) {
    const { data, info } = await sharp(Buffer.from(m.motifSvg(id)), { density: 72 }).flatten({ background: m.COLORS.bg }).raw().toBuffer({ resolveWithObject: true });
    let ink = 0;
    for (let i = 0; i < data.length; i += info.channels) if (data[i] < 120 && data[i + 1] < 120) ink++;
    assert(ink > 300, `${id}: 墨の線が少なすぎます（${ink}画素）`);
    // 余白：線は外側24（=10%）の外に出ない
    const margin = 8; // 240px 画像で 8px までは許す（丸めた線の端）
    for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
      if (x >= margin && x < info.width - margin && y >= margin && y < info.height - margin) continue;
      const i = (y * info.width + x) * info.channels;
      assert(Math.abs(data[i] - 0xf6) < 12 && Math.abs(data[i + 1] - 0xf5) < 12, `${id}: 端に絵がはみ出しています（${x},${y}）`);
    }
  }
});

test('normalizeMotifs: 文字列の id だけ・重複なし・ライブラリにあるものだけ・最大2個。無効な値は捨てる', () => {
  const { normalizeMotifs } = lib('motifs.js');
  assertEq(normalizeMotifs(['letter', 'camellia', 'book']), ['letter', 'camellia'], '最大2個');
  assertEq(normalizeMotifs(['letter', 'letter']), ['letter'], '重複');
  assertEq(normalizeMotifs(['nope', 5, null, 'cup']), ['cup'], '無効な値');
  assertEq(normalizeMotifs('letter'), [], '配列でない');
  assertEq(normalizeMotifs(undefined), [], '未指定');
});

test('保存: validatePlan は、1枚目の motifs（slides の中）を残す。plan の motifs からも入る。無効なら付けない。2枚目以降には付けない。DB の列は増やさない', () => {
  const { validatePlan } = lib('sns-validate.js');
  const base = makePlan();
  const a = validatePlan({ ...base, motifs: ['letter', 'camellia', 'cup'] }, BOOK);
  assertEq(a.value.slides[0].motifs, ['letter', 'camellia'], 'plan の motifs から');
  assert(a.value.slides.slice(1).every((s) => !('motifs' in s)), '2枚目以降に付いている');
  const b = validatePlan({ ...base, slides: base.slides.map((s, i) => (i === 0 ? { ...s, motifs: ['book'] } : s)) }, BOOK);
  assertEq(b.value.slides[0].motifs, ['book'], 'slides の中から');
  const c = validatePlan({ ...base, motifs: ['unknown'] }, BOOK);
  assert(!('motifs' in c.value.slides[0]), '無効な id が残っています');
  const d = validatePlan(base, BOOK);
  assert(!('motifs' in d.value.slides[0]), 'motifs が無い企画に、勝手に付いています');
  assert(!('motifs' in d.value), '企画の値に motifs が出ています（slides の中だけ）');
});

test('生成: スキーマの motifs はライブラリの id だけ（enum）で必須。プロンプトに一覧と「表紙・実在のデザインは選ばない」が入る', () => {
  const plan = lib('sns-plan.js');
  const { MOTIF_IDS, MOTIFS } = lib('motifs.js');
  assertEq(plan.PLAN_SCHEMA.properties.motifs.items.enum, MOTIF_IDS, 'enum');
  assert(plan.PLAN_SCHEMA.required.includes('motifs'), 'required');
  const sys = plan.buildSystemPrompt();
  for (const id of MOTIF_IDS) assert(sys.includes(`${id}（${MOTIFS[id].label}）`), `${id} がプロンプトにありません`);
  assert(sys.includes('1〜2個') && sys.includes('表紙'), '選び方の指示');
});

test('描画: 1枚目にモチーフを入れると画像が変わり、見出しは収まる（fitText・禁則処理は既存のまま）。motifs が無ければ従来と同じ画像', async () => {
  const rc = lib('render-carousel.js');
  const mk = (motifs) => [
    { index: 1, role: 'hook', headline: TSUBAKI_HOOK, subtext: '', ...(motifs ? { motifs } : {}) },
    { index: 2, role: 'point', headline: '手紙は、書く人の時間そのもの。', subtext: '補足の一文です。' },
    { index: 3, role: 'cta', headline: '週に一冊。静かな朝に届きます。', subtext: '' },
  ];
  const withM = await rc.renderCarousel(mk(['letter', 'camellia']));
  const without = await rc.renderCarousel(mk(null));
  const emptyM = await rc.renderCarousel(mk([]));
  assert(sha(withM[0].buffer) !== sha(without[0].buffer), '1枚目が変わっていません');
  assertEq(sha(emptyM[0].buffer), sha(without[0].buffer), 'motifs が空なら従来の1枚目');
  assert(withM[0].overflow === false && withM[0].layout.headline.lines.length <= 4, `見出しが収まっていません: ${JSON.stringify(withM[0].layout)}`);
  // 見出しの折り返しは、既存の fitText と同じ結果（モチーフ用に行数の上限だけ4行）
  const direct = rc.fitText(TSUBAKI_HOOK, 700, 80, 44, 1080 - 96 * 2, 4);
  assertEq(withM[0].layout.headline.lines, direct.lines, 'fitText と同じ折り返し');
  // 2枚目以降は、1枚目の絵に関係なく、まったく同じ画像
  for (const i of [1, 2]) assertEq(sha(withM[i].buffer), sha(without[i].buffer), `${i + 1}枚目が変わっています`);
});

test('描画: 1個でも、2個でも、30字のフックでも、はみ出さない（全モチーフ × 最長のフック）', async () => {
  const rc = lib('render-carousel.js');
  const { MOTIF_IDS } = lib('motifs.js');
  const long30 = '忙しい毎日のなかで本を読む時間を取り戻す、いちばん静かな方法。'.slice(0, 30);
  for (const [i, id] of MOTIF_IDS.entries()) {
    const motifs = i % 2 ? [id, MOTIF_IDS[(i + 3) % MOTIF_IDS.length]] : [id];
    const r = await rc.renderCarousel([{ index: 1, role: 'hook', headline: long30, subtext: '補足の一文です。', motifs }, { index: 2, role: 'cta', headline: 'x', subtext: '' }]);
    assert(r[0].overflow === false, `${motifs.join('+')}: 見出しが収まりません ${JSON.stringify(r[0].layout)}`);
  }
});

test('編集: 文言を直しても（slides に motifs が無い patch でも）、1枚目のモチーフは消えない', async () => {
  const A = lib('sns-admin-actions.js');
  const plan = makePlan();
  const slides = plan.slides.map((s, i) => (i === 0 ? { ...s, motifs: ['letter', 'camellia'] } : s));
  const sb = fakeSupabase();
  sb._db.sns_posts.push({ id: 'p1', status: 'draft', gen_status: 'ready', is_test: false, origin: 'manual', book_slug: BOOK.slug, book_title: BOOK.title, slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags, threads_text: `${plan.threads_text}\n\nhttps://syudoku.com/?utm_source=threads`, threads_topic_tag: '読書', image_urls: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  const deps = { books: { fetchBookBySlug: async () => BOOK }, callInternal: async () => {} };
  // slides を丸ごと送る（motifs なし）
  const sent = plan.slides.map((s, i) => (i === 0 ? { ...s, headline: '手紙を、誰かに書きたくなる。' } : s));
  await A.runAction(sb, 'update_draft', { post_id: 'p1', patch: { slides: sent } }, { deps });
  assertEq(sb._db.sns_posts[0].slides[0].motifs, ['letter', 'camellia'], 'motifs が消えました');
  assertEq(sb._db.sns_posts[0].slides[0].headline, '手紙を、誰かに書きたくなる。', '見出しは直る');
  sb._db.sns_posts[0].gen_status = 'ready'; // 画像の作り直しが終わったことにする
  // hook だけの patch
  await A.runAction(sb, 'update_draft', { post_id: 'p1', patch: { hook: '手紙を、書いてみませんか。' } }, { deps });
  assertEq(sb._db.sns_posts[0].slides[0].motifs, ['letter', 'camellia'], 'hook だけの直しで消えました');
});

test('生成の保存: 生成した企画の motifs が、1枚目の slides に入って保存される（列は増やさない）', async () => {
  const { runGenerateJob } = lib('sns-generate-job.js');
  const plan = makePlan({ motifs: ['book', 'window'] });
  const sb = fakeSupabase();
  sb._db.sns_posts.push({ id: 'g1', status: 'draft', gen_status: 'generating', origin: 'manual', is_test: true, book_slug: BOOK.slug, slides: [], caption: '', hashtags: [], image_urls: [], updated_at: new Date().toISOString() });
  const fakeClient = { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...plan, threads_text: plan.threads_text }) }], usage: {} }) } };
  let renderedSlides = null;
  await runGenerateJob({ supabase: sb, postId: 'g1', skipResearch: true, deps: {
    client: fakeClient, books: { fetchBookBySlug: async () => BOOK }, notify: { notifyDraftReady: async () => {}, notifyGenerateFailure: async () => {} },
    images: { renderAndUpload: async ({ slides }) => { renderedSlides = slides; return { imageUrls: ['u'], warnings: [] }; } },
  } });
  assertEq(sb._db.sns_posts[0].slides[0].motifs, ['book', 'window'], '保存された slides');
  assertEq(renderedSlides[0].motifs, ['book', 'window'], '描画に渡った slides');
  assertEq(Object.keys(sb._db.sns_posts[0]).filter((k) => /motif/i.test(k)), [], '新しい列が増えています');
});

test('Threads の型: プロンプトに6ブロック（問いかけ→どんな話か→場面3つ→読後に残るもの→著者『書名』→固定の1行）を、この順に書かせる。固定の1行は検証を通る', () => {
  const plan = lib('sns-plan.js');
  const v = lib('sns-validate.js');
  const sys = plan.buildSystemPrompt();
  const at = ['問いかけ', 'どんな話か', '具体的な場面や例を3つ', '読み終えたあとに残るもの', '著者名『書名』', plan.THREADS_CLOSING].map((w) => sys.indexOf(w, sys.indexOf('# Threads')));
  assert(at.every((i) => i > 0) && at.every((x, i) => i === 0 || x > at[i - 1]), `6ブロックの順序: ${JSON.stringify(at)}`);
  assertEq(plan.THREADS_CLOSING, '毎週土曜の朝、1冊だけ届く無料のメールです。', '固定の1行');
  assert(sys.includes('300字以内') && sys.includes('「#」も URL も書かない'), '上限・# と URL');
  // 型どおりの本文は、検証を通る（固定の1行を含む。配信の時刻を書かないので、誤った時刻の検査にも掛からない）
  const body = ['最後に手書きで宛名を書いたのは、誰宛てでしたか。', '鎌倉の代書屋・鳩子が、人に代わって手紙を書く。祖母から受け継いだ文具店が舞台。', '亡き人への最後の手紙\n絶縁の知らせ\n借金の断りの文面', '言葉を選ぶことは、相手を思うことだと知る。', '小川糸『ツバキ文具店』', plan.THREADS_CLOSING].join('\n\n');
  const r = v.validateForSave({ ...makePlan(), threads_text: body }, BOOK);
  assertEq(r.errors.filter((e) => e.field === 'threads_text'), [], '型どおりの本文');
  assert(r.value.threads_text === body && Array.from(body).length <= v.THREADS_BODY_MAX, '本文はそのまま保存される（リンクは付かない・300字以内）');
});

(async () => {
  let failed = 0;
  console.log('■ 週読の絵柄（線画モチーフ）\n');
  for (const t of tests) {
    try { await t.f(); console.log(`  PASS  ${t.name}`); } catch (err) { failed++; console.log(`  FAIL  ${t.name}\n        → ${err.message}`); }
  }
  console.log(`\n  ${tests.length - failed}/${tests.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);
  process.exit(failed ? 1 : 0);
})();
