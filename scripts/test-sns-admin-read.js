#!/usr/bin/env node
'use strict';

/**
 * test-sns-admin-read.js — Phase 7（管理画面 /admin-sns）の検証。
 *
 *   node scripts/test-sns-admin-read.js          … オフライン（DB・ネットワーク・Meta・メールに触らない）
 *   SNS_DRY_RUN=true node scripts/test-sns-admin-read.js --db
 *                                                 … 加えて、本物の Supabase を読む（読み取りだけ。検証用の行を1つ作って、最後に消す）
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const FN = path.join(ROOT, 'netlify', 'functions');
const lib = (name) => require(path.join(FN, 'lib', name));
const fn = (name) => require(path.join(FN, name));
const { fakeSupabase } = require('./lib/fake-supabase');
const { BOOK, makePlan } = require('./lib/sns-fixtures');

const tests = [];
const test = (name, f) => tests.push({ name, f });
const ENV_KEYS = ['SNS_DRY_RUN', 'ADMIN_PASSWORD', 'INTERNAL_FUNCTION_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function resetEnv(extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, extra);
}
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const assertEq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
async function assertHttp(f, status, m) {
  try { await f(); } catch (err) {
    if (err.status !== status) throw new Error(`${m || ''} ステータスが ${status} のはず: ${err.status} ${err.message}`);
    return err;
  }
  throw new Error(`${m || ''}${status} になるはずが、成功しました`);
}

const A = () => lib('sns-admin-actions.js');
const R = () => lib('sns-admin-read.js');
const NOW = new Date('2026-11-24T03:00:00.000Z'); // 11/24 12:00 JST
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const ago = (days) => iso(NOW.getTime() - days * DAY);
const IMAGES = Array.from({ length: 10 }, (_, i) => `https://example.com/img-${i + 1}.jpg`);
const IG_TOKEN = 'IGTOKEN-SECRET-VALUE-0001';
const TH_TOKEN = 'THTOKEN-SECRET-VALUE-0002';

function post(over = {}) {
  const plan = makePlan();
  return {
    id: 'post-1', book_title: BOOK.title, book_slug: BOOK.slug, issue_label: '第44週', origin: 'weekly_auto', is_test: false,
    status: 'draft', gen_status: 'ready', gen_error: null, render_warnings: [], image_urls: IMAGES,
    slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags,
    threads_text: `${plan.threads_text}\n\nhttps://syudoku.com/?utm_source=threads`, threads_topic_tag: '読書',
    created_at: ago(1), updated_at: ago(1), ...over,
  };
}
const pub = (over = {}) => ({
  id: 'pub-1', post_id: 'post-1', platform: 'instagram', status: 'scheduled', attempts: 0, container_id: 'SECRET-CONTAINER', external_id: null,
  permalink: null, error_message: null, scheduled_at: ago(-1), published_at: null, created_at: ago(1), updated_at: ago(1), ...over,
});
const insight = (pubId, day, over = {}) => ({ id: `ins-${pubId}-${day}`, publication_id: pubId, captured_on: day, views: 100, reach: 80, likes: 10, comments: 1, saves: 8, shares: 2, replies: null, reposts: null, quotes: null, clicks: null, profile_visits: 4, raw: { x: 1 }, ...over });

function seed({ posts = [], pubs = [], insights = [], daily = [], subs = [], settings = [] } = {}) {
  const sb = fakeSupabase();
  sb._db.sns_posts.push(...posts);
  sb._db.sns_publications.push(...pubs);
  sb._db.sns_insights.push(...insights);
  sb._db.sns_account_daily.push(...daily);
  sb._db.subscribers.push(...subs);
  sb._db.app_settings.push(...settings);
  return sb;
}
const deps = (over = {}) => ({ books: { fetchBookBySlug: async () => BOOK }, ...over });
const run = (sb, action, body, { now = NOW, d = deps() } = {}) => A().runAction(sb, action, body, { now, deps: d });
const snapshot = (sb) => JSON.stringify(sb._db);
const stuckPub = (over = {}) => pub({ id: 'pub-stuck', platform: 'threads', status: 'failed', attempts: 3, error_message: '公開済みの可能性あり。', ...over });

// ═══ list_drafts ════════════════════════════════════════════════════════════
test('list_drafts: 下書きと公開（媒体別）を返す。内部の値（container_id）は返さない。archived は出さない。新しい順', async () => {
  const sb = seed({
    posts: [post({ id: 'old', created_at: ago(9) }), post({ id: 'new', created_at: ago(1) }), post({ id: 'arch', status: 'archived' })],
    pubs: [pub({ post_id: 'new' }), pub({ id: 'pub-2', post_id: 'new', platform: 'threads' })],
  });
  const { status, body } = await run(sb, 'list_drafts', {});
  assert(status === 200 && body.ok === true, '成功');
  assertEq(body.posts.map((p) => p.id), ['new', 'old'], '順序・archived');
  const p = body.posts[0];
  assert(p.publications.length === 2 && p.publications.every((u) => !('container_id' in u)), '内部の値');
  assert(!JSON.stringify(body).includes('SECRET-CONTAINER'), 'container_id の値');
  assert(p.hashtags.length === 25 && p.image_urls.length === 10 && p.slides.length === 10 && p.threads_text.includes('utm_source=threads'), '中身');
  assertEq(Object.keys(p.publications[0]).sort(), ['attempts', 'error_message', 'external_id', 'id', 'permalink', 'platform', 'published_at', 'scheduled_at', 'status'], '公開の項目');
});

test('list_drafts: テスト用の行（is_test）は、include_test のときだけ。止まった公開の赤い帯（alerts）も同じ', async () => {
  const sb = seed({
    posts: [post({ id: 'real' }), post({ id: 'test', is_test: true }), post({ id: 'stuck-test', is_test: true })],
    pubs: [stuckPub({ id: 'ps-test', post_id: 'stuck-test' })],
  });
  assertEq((await run(sb, 'list_drafts', {})).body.posts.map((p) => p.id), ['real'], '既定');
  assertEq((await run(sb, 'list_drafts', { include_test: false })).body.posts.map((p) => p.id), ['real'], 'false');
  assertEq((await run(sb, 'list_drafts', { include_test: 'true' })).body.posts.map((p) => p.id), ['real'], '文字列の "true" は有効にしない');
  assertEq((await run(sb, 'list_drafts', { include_test: true })).body.posts.map((p) => p.id).sort(), ['real', 'stuck-test', 'test'], 'include_test');
  assertEq((await run(sb, 'list_drafts', {})).body.alerts, [], 'テストの止まった公開は、既定では帯に出さない');
  assertEq((await run(sb, 'list_drafts', { include_test: true })).body.alerts.map((a) => a.publication_id), ['ps-test'], 'include_test で出る');
});

test('list_drafts: 承認前の下書き（draft・画像完成）だけに、承認で止まる理由（warnings）を付ける。禁止語・題名の除外は承認と同じ判定', async () => {
  const bad = makePlan({ caption: makePlan().caption + '話題の一冊です。' });
  const sb = seed({
    posts: [
      post({ id: 'clean' }),
      post({ id: 'forbidden', caption: bad.caption }),
      post({ id: 'approved', status: 'approved', caption: bad.caption }),
      post({ id: 'generating', gen_status: 'generating', image_urls: [], caption: bad.caption }),
    ],
  });
  const byId = Object.fromEntries((await run(sb, 'list_drafts', {})).body.posts.map((p) => [p.id, p]));
  assertEq(byId.clean.warnings, [], '問題のない下書き');
  assert(byId.forbidden.warnings.some((w) => w.field === 'caption' && w.message.includes('話題')), `禁止語: ${JSON.stringify(byId.forbidden.warnings)}`);
  assertEq(byId.approved.warnings, [], '承認済みは、判定しない');
  assertEq(byId.generating.warnings, [], '生成中は、判定しない');
  // 本の引用（quote）に含まれる語は除外される（承認の判定と同じ）
  const exempt = seed({ posts: [post({ id: 'q', caption: makePlan().caption + 'とろける甘さには。' })] });
  const quoteBook = { ...BOOK, quote: '話題のとろける甘さには、国ごとに異なる近代化の過程が溶け込んでいる。' };
  const r = await run(exempt, 'list_drafts', {}, { d: deps({ books: { fetchBookBySlug: async () => quoteBook } }) });
  assertEq(r.body.posts[0].warnings, [], '引用の語');
  // 本のデータが取れないときは、題名だけで判定して、止まらない
  const r2 = await run(sb, 'list_drafts', {}, { d: deps({ books: { fetchBookBySlug: async () => { throw new Error('microCMS 500'); } } }) });
  assert(r2.status === 200 && r2.body.posts.length === 4, 'microCMS が落ちても返す');
});

test('poll_status: 同じ形で返すが、warnings は付けず、microCMS を呼ばない（5秒ごとの軽い取り直し）', async () => {
  let fetched = 0;
  const bad = makePlan({ caption: makePlan().caption + '話題の一冊です。' });
  const sb = seed({ posts: [post({ caption: bad.caption })], pubs: [pub()] });
  const r = await run(sb, 'poll_status', {}, { d: deps({ books: { fetchBookBySlug: async () => { fetched++; return BOOK; } } }) });
  assert(fetched === 0 && r.body.posts[0].warnings.length === 0 && r.body.posts[0].publications.length === 1 && Array.isArray(r.body.alerts), `microCMS ${fetched} 回`);
});

test('止まった公開（alerts）: failed かつ attempts が上限以上かつ external_id なし。上限未満・external_id あり・published は含めない。古い順', async () => {
  const sb = seed({
    posts: [post({ id: 'a', book_title: '本A' }), post({ id: 'b', book_title: '本B' }), post({ id: 'c' }), post({ id: 'd' }), post({ id: 'e' }), post({ id: 'f' })],
    pubs: [
      stuckPub({ id: 'p-b', post_id: 'b', updated_at: ago(2) }),
      stuckPub({ id: 'p-a', post_id: 'a', updated_at: ago(5), platform: 'instagram' }),
      stuckPub({ id: 'p-c', post_id: 'c', attempts: 2 }),
      stuckPub({ id: 'p-d', post_id: 'd', external_id: 'ext-1' }),
      pub({ id: 'p-e', post_id: 'e', status: 'published', attempts: 3 }),
      stuckPub({ id: 'p-f', post_id: 'f', attempts: 4 }),
    ],
  });
  const { alerts } = (await run(sb, 'list_drafts', {})).body;
  assertEq(alerts.map((a) => a.publication_id), ['p-a', 'p-b', 'p-f'], '対象と順序');
  assert(alerts[0].book_title === '本A' && alerts[0].platform === 'instagram' && alerts[0].error_message.includes('公開済みの可能性あり'), JSON.stringify(alerts[0]));
  // どの action でも、同じ帯の情報が付く
  for (const action of ['poll_status', 'list_publications', 'settings_status']) {
    assertEq((await run(sb, action, {})).body.alerts.map((a) => a.publication_id), ['p-a', 'p-b', 'p-f'], action);
  }
});

// ═══ list_publications ══════════════════════════════════════════════════════
test('list_publications: 期間（直近4週／今月（日本時間）／全期間）。4週の境界・月の境界は日本時間', async () => {
  const mk = (id, publishedAt) => pub({ id, post_id: id, status: 'published', published_at: publishedAt, permalink: `https://www.instagram.com/p/${id}/` });
  const ids = ['d27', 'd29', 'edge', 'edge-out', 'm-in', 'm-out'];
  // NOW は 11/24 12:00 JST。直近4週 = ちょうど28日前（10/27 12:00 JST）以降。今月 = 11/1 0:00 JST 以降
  const sb = seed({
    posts: ids.map((id) => post({ id })),
    pubs: [mk('d27', ago(27)), mk('d29', ago(29)), mk('edge', ago(28)), mk('edge-out', iso(NOW.getTime() - 28 * DAY - 1000)), mk('m-in', '2026-10-31T15:00:00.000Z'), mk('m-out', '2026-10-31T14:59:59.000Z')],
  });
  const got = async (period) => (await run(sb, 'list_publications', { period })).body.rows.map((r) => r.publication_id).sort();
  assertEq(await got('4w'), ['d27', 'edge', 'm-in', 'm-out'], '直近4週（ちょうど28日前は含み、その1秒前は含まない）');
  assertEq((await run(sb, 'list_publications', {})).body.period, '4w', '既定は4週');
  assertEq(await got('month'), ['m-in'], '今月（JST の 11/1 0:00 ちょうどは含み、その1秒前は含まない）');
  assertEq(await got('all'), ['d27', 'd29', 'edge', 'edge-out', 'm-in', 'm-out'], '全期間');
  await assertHttp(() => run(sb, 'list_publications', { period: 'year' }), 400, '不正な期間');
});

test('list_publications: 公開ごとに、最新値と前回の値（captured_on の新しい順の1番目と2番目）。0 は 0、取れていない値は null', async () => {
  const sb = seed({
    posts: [post()],
    pubs: [pub({ status: 'published', published_at: ago(3), permalink: 'https://www.instagram.com/p/x/' })],
    insights: [
      insight('pub-1', '2026-11-21', { views: 100, reach: 80, saves: 5 }),
      insight('pub-1', '2026-11-23', { views: 300, reach: 0, saves: null }),
      insight('pub-1', '2026-11-22', { views: 200, reach: 120, saves: 7 }),
    ],
  });
  const row = (await run(sb, 'list_publications', {})).body.rows[0];
  assert(row.latest.captured_on === '2026-11-23' && row.latest.views === 300 && row.latest.reach === 0 && row.latest.saves === null, JSON.stringify(row.latest));
  assert(row.previous.captured_on === '2026-11-22' && row.previous.views === 200, JSON.stringify(row.previous));
  assert(!('raw' in row.latest) && !('id' in row.latest), '内部の値');
  // 1回しか取れていない／まだ取れていない
  const one = seed({ posts: [post()], pubs: [pub({ status: 'published', published_at: ago(1) })], insights: [insight('pub-1', '2026-11-23')] });
  const r1 = (await run(one, 'list_publications', {})).body.rows[0];
  assert(r1.latest && r1.previous === null, '1回だけ');
  const none = seed({ posts: [post()], pubs: [pub({ status: 'published', published_at: ago(1) })] });
  const r0 = (await run(none, 'list_publications', {})).body.rows[0];
  assert(r0.latest === null && r0.previous === null, 'まだ');
});

test('list_publications: 公開済みを新しい順に。予約済み・公開中・取り消しは出さない。止まった公開は、期間に関係なく出す。テストの行は既定で隠す', async () => {
  const sb = seed({
    posts: [post({ id: 'a' }), post({ id: 'b' }), post({ id: 'c' }), post({ id: 'd' }), post({ id: 't', is_test: true }), post({ id: 'old' })],
    pubs: [
      pub({ id: 'p-a', post_id: 'a', status: 'published', published_at: ago(5) }),
      pub({ id: 'p-b', post_id: 'b', status: 'published', published_at: ago(2) }),
      pub({ id: 'p-c', post_id: 'c', status: 'scheduled' }),
      pub({ id: 'p-d', post_id: 'd', status: 'canceled' }),
      pub({ id: 'p-t', post_id: 't', status: 'published', published_at: ago(1) }),
      stuckPub({ id: 'p-old', post_id: 'old', created_at: ago(200) }),
    ],
  });
  assertEq((await run(sb, 'list_publications', {})).body.rows.map((r) => r.publication_id), ['p-old', 'p-b', 'p-a'].sort((x, y) => (x === 'p-old' ? -1 : y === 'p-old' ? 1 : 0)), '順序');
  assertEq((await run(sb, 'list_publications', { include_test: true })).body.rows.map((r) => r.publication_id).includes('p-t'), true, 'テスト表示');
  const rows = (await run(sb, 'list_publications', {})).body.rows;
  assert(rows[0].publication_id === 'p-old' && rows[0].status === 'failed' && rows[0].published_at === null, '止まった公開');
  assert(rows.every((r) => r.publication_id !== 'p-t'), 'テストの行');
});

test('集計: 投稿数・合計リーチ・平均保存率（投稿ごとの保存÷リーチの平均）。リーチが無い・0 の投稿は平均に入れない', async () => {
  const sb = seed({
    posts: [post({ id: 'a' }), post({ id: 'b' }), post({ id: 'c' }), post({ id: 'd' })],
    pubs: ['a', 'b', 'c', 'd'].map((id) => pub({ id: `p-${id}`, post_id: id, status: 'published', published_at: ago(2) })),
    insights: [
      insight('p-a', '2026-11-23', { reach: 1000, saves: 50 }), // 5%
      insight('p-b', '2026-11-23', { reach: 500, saves: 10 }), // 2%
      insight('p-c', '2026-11-23', { reach: 0, saves: 3 }), // リーチ0：平均に入れない
      insight('p-d', '2026-11-23', { reach: null, saves: null }),
    ],
  });
  const s = (await run(sb, 'list_publications', {})).body.summary;
  assert(s.posts === 4 && s.reach === 1500 && Math.abs(s.save_rate - 0.035) < 1e-9, JSON.stringify(s));
  const empty = (await run(seed(), 'list_publications', {})).body.summary;
  assert(empty.posts === 0 && empty.reach === 0 && empty.save_rate === null && empty.syudoku_clicks === null, JSON.stringify(empty));
});

test('集計: Threads の syudoku.com クリックは、アカウント単位の1日ごとの値（raw.syudoku_clicks）を、期間（日本時間の日付）で合計。Instagram の行・期間外は入れない', async () => {
  const sb = seed({
    daily: [
      { platform: 'threads', captured_on: '2026-11-23', raw: { syudoku_clicks: 7 } },
      { platform: 'threads', captured_on: '2026-11-10', raw: { syudoku_clicks: 5 } },
      { platform: 'threads', captured_on: '2026-10-27', raw: { syudoku_clicks: 3 } }, // 4週の最初の日（11/24 − 28日 = 10/27）
      { platform: 'threads', captured_on: '2026-10-26', raw: { syudoku_clicks: 100 } }, // 4週より前
      { platform: 'threads', captured_on: '2026-11-22', raw: { clicks_links: [] } }, // syudoku_clicks なし
      { platform: 'instagram', captured_on: '2026-11-23', raw: { syudoku_clicks: 999 } },
    ],
  });
  assert((await run(sb, 'list_publications', { period: '4w' })).body.summary.syudoku_clicks === 15, '4週');
  assert((await run(sb, 'list_publications', { period: 'month' })).body.summary.syudoku_clicks === 12, '今月（11/1 以降）');
  assert((await run(sb, 'list_publications', { period: 'all' })).body.summary.syudoku_clicks === 115, '全期間');
  // 1日もクリックの値が無ければ null（0 と区別する）
  const none = seed({ daily: [{ platform: 'threads', captured_on: '2026-11-23', raw: { metrics: {} } }] });
  assert((await run(none, 'list_publications', {})).body.summary.syudoku_clicks === null, 'null');
});

test('集計: 期間内の購読数（source_detail が instagram / threads 別）。誰にも入っていなければ null（未集計）。確認前（confirmed=false）は数えない', async () => {
  const sub = (over) => ({ email: 'a@example.com', confirmed: true, created_at: ago(3), source_detail: null, ...over });
  const untracked = seed({ subs: [sub({}), sub({})] });
  assertEq((await run(untracked, 'list_publications', {})).body.summary.subscribers, { instagram: null, threads: null }, '未集計');
  const sb = seed({
    subs: [
      sub({ source_detail: 'instagram' }), sub({ source_detail: 'instagram' }), sub({ source_detail: 'threads' }),
      sub({ source_detail: 'instagram', created_at: ago(40) }), // 4週より前
      sub({ source_detail: 'threads', confirmed: false }), // 確認前
      sub({ source_detail: 'newsletter_footer' }), // 別の経路は、このふたつに入れない
      sub({}),
    ],
  });
  assertEq((await run(sb, 'list_publications', {})).body.summary.subscribers, { instagram: 2, threads: 1 }, '4週');
  assertEq((await run(sb, 'list_publications', { period: 'all' })).body.summary.subscribers, { instagram: 3, threads: 1 }, '全期間');
  // 入っていて、期間内に0件なら 0（null ではない）
  const zero = seed({ subs: [sub({ source_detail: 'instagram', created_at: ago(60) })] });
  assertEq((await run(zero, 'list_publications', {})).body.summary.subscribers, { instagram: 0, threads: 0 }, '0');
});

// ═══ 速さ：Supabase・microCMS への問い合わせ回数（関数 us-east-1 ←→ DB シドニーで、1回の往復が約0.7秒かかる）═══
/** supabase の from() を数える。表ごとの問い合わせ回数を返す。 */
function counting(sb) {
  const counts = {};
  const orig = sb.from.bind(sb);
  sb.from = (t) => { counts[t] = (counts[t] || 0) + 1; return orig(t); };
  return counts;
}

test('速さ: settings_status は app_settings を1回で読む（4キー）。赤い帯の問い合わせと合わせても、表ごとの問い合わせは1回ずつ', async () => {
  const sb = seed({ settings: [
    { key: 'ig_access_token', value: 'SECRET-IG', updated_at: ago(2) }, { key: 'ig_access_token_expires_at', value: ago(-30) },
    { key: 'threads_access_token', value: 'SECRET-TH', updated_at: ago(2) }, { key: 'threads_access_token_expires_at', value: ago(-30) },
  ] });
  const counts = counting(sb);
  const { body } = await run(sb, 'settings_status', {});
  assert(counts.app_settings === 1, `app_settings の問い合わせは1回のはず: ${counts.app_settings}`);
  assert(counts.sns_publications === 1, `sns_publications は1回のはず: ${counts.sns_publications}`);
  assert(body.tokens.threads.set === true && body.tokens.threads.days_left > 20 && body.tokens.instagram.set === true, '中身は変わらない');
  assert(!JSON.stringify(body).includes('SECRET'), 'トークンの値を出さない');
});

test('速さ: list_drafts は、承認前の下書きが何件でも microCMS を1回、sns_posts / sns_publications も1回ずつ。別の本の下書きも、それぞれ正しい本で判定する', async () => {
  const sb = seed({ posts: [
    post({ id: 'a', book_slug: 'book-a' }), post({ id: 'b', book_slug: 'book-b', caption: makePlan().caption + '話題の一冊です。' }),
    post({ id: 'c', book_slug: 'book-c' }), post({ id: 'd', book_slug: 'book-a' }),
  ] });
  const counts = counting(sb);
  let calls = 0; let asked = null;
  const books = { fetchBooksBySlugs: async (slugs) => { calls++; asked = slugs; return slugs.filter((x) => x !== 'book-c').map((x) => ({ ...BOOK, slug: x })); }, fetchBookBySlug: async () => { throw new Error('1冊ずつは呼ばない'); } };
  const { body } = await run(sb, 'list_drafts', {}, { d: deps({ books }) });
  assert(calls === 1, `microCMS は1回のはず: ${calls}`);
  assertEq([...asked].sort(), ['book-a', 'book-b', 'book-c'], '重複する slug は1つにまとめる');
  assert(counts.sns_posts === 1 && counts.sns_publications >= 1 && counts.sns_publications <= 2, `問い合わせ回数: ${JSON.stringify(counts)}`);
  const byId = Object.fromEntries(body.posts.map((p) => [p.id, p]));
  assert(byId.b.warnings.some((w) => w.message.includes('話題')), '禁止語の判定は変わらない');
  assertEq(byId.c.warnings, [], 'microCMS に無い本は、題名だけで判定して止まらない');
  // 承認前の下書きが無ければ、microCMS を呼ばない
  calls = 0;
  await run(seed({ posts: [post({ id: 'x', status: 'approved' })] }), 'list_drafts', {}, { d: deps({ books }) });
  assert(calls === 0, '承認前の下書きが無いときは呼ばない');
});

test('速さ: list_publications は、表ごとに1回ずつだけ問い合わせる（赤い帯は公開情報から作り、別に読まない）。止まった公開・テストの扱いは変えない', async () => {
  const sb = seed({
    posts: [post({ id: 'p1' }), post({ id: 'pt', is_test: true }), post({ id: 'ps' })],
    pubs: [pub({ id: 'u1', post_id: 'p1', status: 'published', published_at: ago(1) }), pub({ id: 'ut', post_id: 'pt', status: 'published', published_at: ago(1) }), stuckPub({ id: 'us', post_id: 'ps' })],
    insights: [insight('u1', '2026-11-20'), insight('ut', '2026-11-20')],
    daily: [], subs: [],
  });
  const counts = counting(sb);
  const { body } = await run(sb, 'list_publications', { period: 'all' });
  assertEq(counts, { sns_publications: 1, sns_account_daily: 1, subscribers: 1, sns_posts: 1, sns_insights: 1 }, '表ごとの問い合わせ回数');
  assertEq(body.rows.map((r) => r.publication_id).sort(), ['u1', 'us'], 'テストの行は出さない');
  assertEq(body.alerts.map((a) => a.publication_id), ['us'], '赤い帯');
  assert(body.rows.find((r) => r.publication_id === 'u1').latest, '数字は付く');
  const inc = await run(sb, 'list_publications', { period: 'all', include_test: true });
  assertEq(inc.body.rows.map((r) => r.publication_id).sort(), ['u1', 'ut', 'us'].sort(), 'include_test');
});

test('速さ: 画面は、下書きと settings_status を同時に呼ぶ（Promise.all）', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'admin-sns.js'), 'utf8');
  const m = src.match(/async function loadDrafts\(\) \{[\s\S]*?\n  \}/);
  assert(m && /Promise\.all\(\[[\s\S]*list_drafts[\s\S]*settings_status[\s\S]*\]\)/.test(m[0]), 'loadDrafts が Promise.all で2つを呼ぶ');
  assert(!/await api\('list_drafts'/.test(m[0]), '直列に呼ばない');
});

test('速さ: ログインは、パスワードの確認で取った下書き・接続状態を、そのまま最初の表示に使う（list_drafts を2回呼ばない）', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'admin-sns.js'), 'utf8');
  const m = src.match(/async function attemptLogin[\s\S]*?\n  \}/);
  assert(m && /state\.preload\s*=/.test(m[0]) && /Promise\.all/.test(m[0]), 'attemptLogin が2つを同時に取って state.preload に置く');
  assert(/state\.preload/.test(src.match(/async function loadDrafts[\s\S]*?\n  \}/)[0]), 'loadDrafts が preload を使う');
});

// ═══ settings_status / connection_test ═════════════════════════════════════
test('settings_status: トークンの有無・有効期限・残り日数・最終更新を返す。トークンの値は、どこにも含めない', async () => {
  const sb = seed({
    settings: [
      { key: 'ig_access_token', value: IG_TOKEN, updated_at: ago(19) },
      { key: 'ig_access_token_expires_at', value: iso(NOW.getTime() + 41.5 * DAY), updated_at: ago(19) },
      { key: 'threads_access_token', value: TH_TOKEN, updated_at: ago(51) },
      { key: 'threads_access_token_expires_at', value: iso(NOW.getTime() + 9.2 * DAY), updated_at: ago(51) },
    ],
  });
  const { body } = await run(sb, 'settings_status', {});
  assert(body.tokens.instagram.set === true && body.tokens.instagram.days_left === 41 && body.tokens.threads.days_left === 9, JSON.stringify(body.tokens));
  assert(body.tokens.instagram.updated_at === ago(19) && body.tokens.threads.expires_at === iso(NOW.getTime() + 9.2 * DAY), '日時');
  assertEq(Object.keys(body.tokens.instagram).sort(), ['days_left', 'expires_at', 'not_ready_message', 'ready', 'set', 'updated_at'], '項目');
  const text = JSON.stringify(body);
  assert(!text.includes(IG_TOKEN) && !text.includes(TH_TOKEN), 'トークンの値が出ています');
  const none = (await run(seed(), 'settings_status', {})).body.tokens;
  assert(none.instagram.set === false && none.threads.set === false && none.instagram.days_left === null && none.instagram.expires_at === null, '未設定');
});

test('connection_test: アカウント名を返す。未設定は 409、API のエラーは 502（トークンの値は伏せる）、platform の不正は 400', async () => {
  const sb = seed({ settings: [{ key: 'ig_access_token', value: IG_TOKEN }, { key: 'threads_access_token', value: TH_TOKEN }] });
  const seen = [];
  const d = deps({
    instagram: { getMe: async ({ accessToken }) => { seen.push(['instagram', accessToken]); return { id: '1', username: 'syudoku_official' }; } },
    threads: { getMe: async ({ accessToken }) => { seen.push(['threads', accessToken]); throw new Error(`Invalid OAuth access token. access_token=${accessToken} (${accessToken})`); } },
  });
  const ok = await run(sb, 'connection_test', { platform: 'instagram' }, { d });
  assert(ok.status === 200 && ok.body.ok === true && ok.body.username === 'syudoku_official', JSON.stringify(ok.body));
  assert(!JSON.stringify(ok.body).includes(IG_TOKEN), 'トークンの値');
  const err = await assertHttp(() => run(sb, 'connection_test', { platform: 'threads' }, { d }), 502, 'API のエラー');
  assert(!err.message.includes(TH_TOKEN) && err.message.includes('Invalid OAuth'), `トークンが出ています: ${err.message}`);
  assertEq(seen, [['instagram', IG_TOKEN], ['threads', TH_TOKEN]], '現行のトークンで呼ぶ');
  const unset = await assertHttp(() => run(seed(), 'connection_test', { platform: 'instagram' }, { d }), 409, '未設定');
  assert(unset.message.includes('未設定') && !unset.message.includes(IG_TOKEN), unset.message);
  await assertHttp(() => run(sb, 'connection_test', { platform: 'x' }, { d }), 400, 'platform');
  await assertHttp(() => run(sb, 'connection_test', {}, { d }), 400, 'platform なし');
  // 期限切れ
  const expired = seed({ settings: [{ key: 'ig_access_token', value: IG_TOKEN }, { key: 'ig_access_token_expires_at', value: ago(2) }] });
  await assertHttp(() => run(expired, 'connection_test', { platform: 'instagram' }, { d }), 409, '期限切れ');
});

// ═══ 共通の性質 ═════════════════════════════════════════════════════════════
test('読み取りの action は、DB を1行も書き換えない（すべて）', async () => {
  const sb = seed({
    posts: [post(), post({ id: 'p2', status: 'approved', is_test: true })],
    pubs: [pub({ status: 'published', published_at: ago(1) }), stuckPub({ post_id: 'p2' })],
    insights: [insight('pub-1', '2026-11-23')],
    daily: [{ platform: 'threads', captured_on: '2026-11-23', raw: { syudoku_clicks: 1 } }],
    subs: [{ email: 'a@example.com', confirmed: true, created_at: ago(1), source_detail: 'instagram' }],
    settings: [{ key: 'ig_access_token', value: IG_TOKEN }],
  });
  const before = snapshot(sb);
  const d = deps({ instagram: { getMe: async () => ({ id: '1', username: 'u' }) } });
  for (const [action, body] of [['list_drafts', { include_test: true }], ['poll_status', {}], ['list_publications', { period: 'all', include_test: true }], ['settings_status', {}], ['connection_test', { platform: 'instagram' }]]) {
    await run(sb, action, body, { d });
  }
  assert(snapshot(sb) === before, 'DB が変わりました');
  assertEq(A().READ_ACTIONS, ['list_drafts', 'poll_status', 'list_publications', 'settings_status', 'connection_test'], '読み取りの一覧');
});

test('sns-admin（入口）: 読み取りの action も、管理者の認証が必要（内部の秘密では呼べない）。正しい認証なら、画面が使う形で返る', async () => {
  const { handle } = fn('sns-admin.js');
  resetEnv({ ADMIN_PASSWORD: 'pw-admin', INTERNAL_FUNCTION_SECRET: 'k'.repeat(40) });
  const sb = seed({ posts: [post()] });
  const ev = (headers, body) => ({ httpMethod: 'POST', headers, body: JSON.stringify(body) });
  const d = { getSupabase: () => sb, now: NOW, actionDeps: deps() };
  for (const action of A().READ_ACTIONS) {
    assert((await handle(ev({}, { action }), d)).statusCode === 401, `${action}: 認証なし`);
    assert((await handle(ev({ authorization: 'Bearer wrong' }, { action }), d)).statusCode === 401, `${action}: 違うパスワード`);
    assert((await handle(ev({ 'x-internal-secret': 'k'.repeat(40) }, { action }), d)).statusCode === 401, `${action}: 内部の秘密`);
  }
  const res = await handle(ev({ authorization: 'Bearer pw-admin' }, { action: 'list_drafts' }), d);
  const out = JSON.parse(res.body);
  assert(res.statusCode === 200 && out.ok === true && out.posts.length === 1 && Array.isArray(out.alerts), res.body);
  const bad = await handle(ev({ authorization: 'Bearer pw-admin' }, { action: 'list_publications', period: 'year' }), d);
  assert(bad.statusCode === 400 && JSON.parse(bad.body).error.includes('period'), bad.body);
  const unknown = await handle(ev({ authorization: 'Bearer pw-admin' }, { action: 'nope' }), d);
  assert(unknown.statusCode === 400 && JSON.parse(unknown.body).error.includes('list_drafts'), unknown.body);
});

test('見本（?mock=1）と本物の形が一致する: 画面が使う項目は、本物の action がすべて返す（見本だけで通る画面にならない）', async () => {
  const ctx = { window: {}, setTimeout, Promise };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'admin-sns-mock.js'), 'utf8'), ctx);
  const mock = ctx.window.SNS_MOCK;
  const insights = ['views', 'reach', 'likes', 'saves', 'shares', 'replies', 'clicks', 'profile_visits'];

  const mDrafts = await mock.call('list_drafts', { include_test: true });
  const sb = seed({
    posts: [post({ render_warnings: [{ slide: 4 }] })],
    pubs: [pub({ status: 'published', published_at: ago(1), permalink: 'https://www.instagram.com/p/a/' }), stuckPub()],
    insights: [insight('pub-1', '2026-11-22'), insight('pub-1', '2026-11-23')],
    daily: [{ platform: 'threads', captured_on: '2026-11-23', raw: { syudoku_clicks: 3 } }],
    subs: [{ email: 'a@example.com', confirmed: true, created_at: ago(1), source_detail: 'threads' }],
    settings: [{ key: 'ig_access_token', value: IG_TOKEN }, { key: 'ig_access_token_expires_at', value: iso(NOW.getTime() + 30 * DAY) }],
  });
  const rDrafts = (await run(sb, 'list_drafts', { include_test: true })).body;
  const missing = (want, have, label) => {
    const miss = Object.keys(want).filter((k) => !(k in have));
    assert(!miss.length, `${label}: 本物に無い項目: ${miss.join('、')}`);
  };
  missing(mDrafts.posts[0], rDrafts.posts[0], 'posts');
  const mPub = mDrafts.posts.flatMap((p) => p.publications)[0];
  missing(mPub, rDrafts.posts[0].publications[0], 'publications');
  missing(mDrafts.alerts[0], rDrafts.alerts[0], 'alerts');
  assert(mDrafts.posts.some((p) => p.warnings.length && p.warnings[0].message && p.warnings[0].field), '見本の warnings の形');
  assertEq(Object.keys(rDrafts.posts[0].warnings[0] || { field: 1, message: 1 }).sort(), ['field', 'message'], '本物の warnings の形');

  const mTable = await mock.call('list_publications', { include_test: true });
  const rTable = (await run(sb, 'list_publications', { include_test: true })).body;
  const mRow = mTable.rows.find((x) => x.latest);
  const rRow = rTable.rows.find((x) => x.latest);
  missing(mTable.rows[0], rTable.rows[0], 'rows');
  missing(mTable.summary, rTable.summary, 'summary');
  missing(mRow.latest, rRow.latest, 'rows.latest');
  insights.forEach((k) => assert(k in rRow.latest, `latest.${k}`));
  assertEq(Object.keys(mTable.summary.subscribers).sort(), Object.keys(rTable.summary.subscribers).sort(), 'subscribers');

  const mSettings = await mock.call('settings_status', {});
  const rSettings = (await run(sb, 'settings_status', {})).body;
  missing(mSettings.tokens.instagram, rSettings.tokens.instagram, 'tokens');
  const mConn = await mock.call('connection_test', { platform: 'instagram' });
  assert('ok' in mConn && 'username' in mConn, '見本の接続テスト');
});

// ═══ 配信・設定ファイル ══════════════════════════════════════════════════════
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('admin-sns.html: 外部の読み込みは、CSP（_headers）で許されたものだけ。インラインの script なし。noindex', async () => {
  const html = read('admin-sns.html');
  const csp = read('_headers').split('\n').find((l) => l.includes('Content-Security-Policy'));
  const directive = (name) => (csp.match(new RegExp(`${name} ([^;]+)`)) || [])[1] || '';
  const allowed = (name, host) => directive(name).split(' ').some((h) => h === host || h === "'self'" && host === 'self');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert(scripts.length === 1 && /src="\/admin-sns\.js"/.test(scripts[0][1]) && scripts[0][2].trim() === '', `script は /admin-sns.js だけのはず: ${scripts.length} 個`);
  assert(!/\son[a-z]+\s*=/.test(html.replace(/<style[\s\S]*?<\/style>/, '')), 'インラインのイベント属性');
  const hosts = [...html.matchAll(/(?:href|src)="(https?:\/\/[^"/]+)/g)].map((m) => m[1]);
  assert(hosts.every((h) => ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'].includes(h)), `外部の読み込み: ${hosts}`);
  assert(allowed('style-src', 'https://fonts.googleapis.com') && allowed('font-src', 'https://fonts.gstatic.com'), 'CSP がフォントを許している');
  assert(/<meta name="robots" content="noindex, nofollow">/.test(html), 'noindex');
  // 画面から呼ぶ先は、自分のサイトの sns-admin だけ（admin-sns.js）
  const js = read('admin-sns.js');
  assert((js.match(/fetch\(/g) || []).length === 1 && js.includes("const API_URL = '/.netlify/functions/sns-admin'") && js.includes('await fetch(API_URL,'), 'fetch の先は自分のサイトの sns-admin だけ');
  assert(!/(XMLHttpRequest|sendBeacon|WebSocket|EventSource|import\()/.test(js), '他の通信手段');
  assert(directive('connect-src').includes("'self'"), 'connect-src');
  // 画面が呼ぶ action は、すべてサーバーに存在する
  const used = new Set([...js.matchAll(/api\('([a-z_]+)'/g)].map((m) => m[1]).concat([...js.matchAll(/doAction\([^,]+,\s*'([a-z_]+)'/g)].map((m) => m[1])).concat([...js.matchAll(/run\('[^']+',\s*'([a-z_]+)'/g)].map((m) => m[1])));
  const server = new Set([...A().ACTIONS, ...A().READ_ACTIONS]);
  const unknown = [...used].filter((a) => !server.has(a));
  assert(used.size === server.size && !unknown.length, `画面が呼ぶ action（${[...used].join(',')}）のうち、サーバーに無いもの: ${unknown}（画面は、サーバーの action を全部使うはず: ${server.size} 個）`);
  // 確認の文言は、サーバーと同じ
  assert(js.includes(`'${A().CONFIRM_FORCE}'`) && js.includes(`'${A().CONFIRM_RESOLVE}'`), '確認の文言');
});

test('_redirects / _headers / admin.html / 旧ファイルの削除（Phase 7 の仕上げ）', async () => {
  const redirects = read('_redirects');
  assert(/^\/admin-instagram\s+\/admin-sns\s+301!?\s*$/m.test(redirects) && /^\/admin-instagram\.html\s+\/admin-sns\s+301!?\s*$/m.test(redirects), 'リダイレクト');
  const headers = read('_headers');
  for (const p of ['/admin-sns', '/admin-sns.html', '/admin-instagram', '/admin-instagram.html']) {
    const m = headers.match(new RegExp(`^${p.replace('.', '\\.')}\\s*\\n\\s+X-Robots-Tag: noindex, nofollow`, 'm'));
    assert(m, `${p} の noindex`);
  }
  assert(/^\/admin\.html\s*\n\s+X-Robots-Tag: noindex, nofollow/m.test(headers), '既存の /admin.html の noindex は残す');
  assert(/^\/admin\s*\n\s+X-Robots-Tag: noindex, nofollow/m.test(headers), '/admin（拡張子なし）にも noindex');
  assert(/^\/\*\s*\n\s+X-Frame-Options/m.test(headers), '全体のヘッダーは変更なし');
  const admin = read('admin.html');
  assert(admin.includes('href="/admin-sns"') && !admin.includes('/admin-instagram'), 'admin.html のリンク');
  for (const f of ['admin-instagram.html', 'admin-instagram.js', 'netlify/functions/instagram-generate.js', 'netlify/functions/instagram-render.js', 'netlify/functions/instagram-publish.js', 'netlify/functions/instagram-history.js', 'netlify/functions/instagram-token-refresh.js', 'netlify/functions/lib/instagram-api.js']) {
    assert(!fs.existsSync(path.join(ROOT, f)), `${f} が残っています`);
  }
  assert(fs.existsSync(path.join(FN, 'lib', 'instagram.js')) && fs.existsSync(path.join(FN, 'lib', 'content-pipeline.js')), '新しい側が使うファイルは残す');
  const toml = read('netlify.toml');
  assert(!toml.includes('instagram-token-refresh'), '旧スケジュール');
  assert(/\[functions\."sns-token-refresh"\]/.test(toml) && /\[functions\."sns-publish-due"\]/.test(toml) && /\[functions\."sns-insights-sync"\]/.test(toml) && /\[functions\."sns-draft-weekly"\]/.test(toml) && /\[functions\."send-weekly"\]/.test(toml), '新しいスケジュールは残す');
  // どのコードも、消したファイルを require していない
  const offenders = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    if (/\.js$/.test(e.name) && /instagram-api|instagram-(generate|render|publish|history|token-refresh)/.test(fs.readFileSync(full, 'utf8').split('\n').filter((l) => /require\(/.test(l)).join('\n'))) offenders.push(path.relative(ROOT, full));
  });
  walk(FN);
  assert(!offenders.length, `消したファイルを require しています: ${offenders}`);
});

// ═══ DB（--db）══════════════════════════════════════════════════════════════
async function runDb(steps) {
  if (process.env.SNS_DRY_RUN !== 'true') throw new Error('--db は SNS_DRY_RUN=true が必須です。例: SNS_DRY_RUN=true node scripts/test-sns-admin-read.js --db');
  try {
    fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && (process.env[m[1]] === undefined || /^SUPABASE_/.test(m[1]))) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (_) { /* .env が無くても、環境変数があれば動く */ }
  require('./lib/retry-fetch').installRetryFetch();
  const { getSupabase } = lib('supabase.js');
  const { randomUUID } = require('node:crypto');
  const supabase = getSupabase();
  const ok = (name, cond, detail) => steps.push({ name, ok: Boolean(cond), detail: detail || '' });
  const slug = `smoke-adm-${randomUUID().slice(0, 8)}`;
  const settingsBefore = JSON.stringify((await supabase.from('app_settings').select('key, value, updated_at').order('key')).data);
  let postId = null;
  const real = { ...deps(), books: { fetchBookBySlug: async () => BOOK }, instagram: { getMe: async () => { throw new Error('接続テストは、DB の確認では呼びません'); } } };
  try {
    const p = (await supabase.from('sns_posts').insert({ slides: makePlan().slides, hook: makePlan().hook, caption: makePlan().caption, hashtags: makePlan().hashtags, threads_text: `${makePlan().threads_text}\n\nhttps://syudoku.com/?utm_source=threads`, threads_topic_tag: '読書', image_urls: IMAGES, status: 'draft', origin: 'manual', gen_status: 'ready', is_test: true, book_slug: slug, book_title: '（検証）管理画面の読み取り' }).select().maybeSingle()).data;
    postId = p.id;
    ok('Supabase に接続できる・検証用の下書きを作れる', Boolean(p));

    const hidden = (await A().runAction(supabase, 'list_drafts', {}, { deps: real })).body;
    ok('list_drafts: テスト用の行は、既定では出ない', !hidden.posts.some((x) => x.id === postId));
    const shown = (await A().runAction(supabase, 'list_drafts', { include_test: true }, { deps: real })).body;
    const mine = shown.posts.find((x) => x.id === postId);
    ok('list_drafts: include_test で出る（本物の列名で読めている）', mine && mine.image_urls.length === 10 && mine.hook === makePlan().hook && mine.status === 'draft' && Array.isArray(mine.publications));
    ok('list_drafts: 検証に通る下書きは warnings が空', mine && mine.warnings.length === 0, JSON.stringify(mine && mine.warnings));
    ok('list_drafts / poll_status: alerts は配列', Array.isArray(shown.alerts) && Array.isArray((await A().runAction(supabase, 'poll_status', {}, { deps: real })).body.alerts));

    for (const period of ['4w', 'month', 'all']) {
      const t = (await A().runAction(supabase, 'list_publications', { period, include_test: true }, { deps: real })).body;
      ok(`list_publications（${period}）: 本物の表で読める（rows・summary・subscribers の形）`, Array.isArray(t.rows) && t.summary && typeof t.summary.posts === 'number' && 'subscribers' in t.summary && 'syudoku_clicks' in t.summary, JSON.stringify(t.summary));
    }
    const s = (await A().runAction(supabase, 'settings_status', {}, { deps: real })).body;
    const text = JSON.stringify(s);
    const tokenRows = (await supabase.from('app_settings').select('key, value').in('key', ['ig_access_token', 'threads_access_token'])).data || [];
    ok('settings_status: 本物の app_settings で読める。トークンの値は含まれない', s.tokens.instagram && s.tokens.threads && tokenRows.every((r) => !r.value || !text.includes(r.value)), text.slice(0, 200));
  } finally {
    try { if (postId) await supabase.from('sns_posts').delete().eq('id', postId); } catch (err) { ok('片付けを完了できた', false, err.message); }
  }
  const left = ((await supabase.from('sns_posts').select('id').like('book_slug', 'smoke-adm-%')).data || []).length;
  ok('片付け後、検証用の行が残っていない', left === 0, `残り ${left}`);
  ok('app_settings が、検証の前と同じ（読み取りだけ）', JSON.stringify((await supabase.from('app_settings').select('key, value, updated_at').order('key')).data) === settingsBefore);
}

(async () => {
  let failed = 0;
  console.log('■ Phase 7 オフライン検証');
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
    console.log('\n■ DB の確認（SNS_DRY_RUN=true。読み取りだけ。検証用の下書きを1つ作って、最後に消す）');
    const steps = [];
    let stopped = null;
    try { await runDb(steps); } catch (err) { stopped = err; }
    for (const s of steps) {
      if (!s.ok) failed++;
      console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}${!s.ok && s.detail ? `\n        → ${s.detail}` : ''}`);
    }
    console.log(`\n  ${steps.filter((s) => s.ok).length}/${steps.length} 件 PASS`);
    if (stopped) {
      failed++;
      console.log(`  FAIL  DBの確認が途中で止まりました\n        → ${stopped.message}\n        （残った行は、book_slug が smoke-adm- の下書きを削除してください）`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
