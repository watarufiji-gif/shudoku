#!/usr/bin/env node
'use strict';

/**
 * test-sns-publish.js — Phase 4（承認・予約・自動実行）の検証。
 *
 *   node scripts/test-sns-publish.js          … オフライン（DB・ネットワーク・Meta・メールに触らない）
 *   SNS_DRY_RUN=true node scripts/test-sns-publish.js --db
 *                                              … 加えて、本物の Supabase に、検証用の行（is_test）だけを作る確認
 *                                                （Meta・メールには触らない。作った行・画像は最後に片付ける）
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FN = path.join(ROOT, 'netlify', 'functions');
const lib = (name) => require(path.join(FN, 'lib', name));
const fn = (name) => require(path.join(FN, name));
const { fakeSupabase } = require('./lib/fake-supabase');
const { BOOK, makePlan } = require('./lib/sns-fixtures');

const tests = [];
const test = (name, f) => tests.push({ name, f });

const ENV_KEYS = ['SNS_DRY_RUN', 'ADMIN_PASSWORD', 'INTERNAL_FUNCTION_SECRET', 'IG_USER_ID', 'THREADS_USER_ID', 'URL', 'SITE_URL', 'RESEND_API_KEY', 'ADMIN_NOTIFY_EMAIL', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'MICROCMS_API_KEY'];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function resetEnv(extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.IG_USER_ID = 'IG-TEST'; // 既定は「Instagram に接続済み」。未接続の検証は、各テストで消す
  Object.assign(process.env, extra);
}
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const assertEq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
async function assertHttp(f, status, includes, m) {
  try { await f(); } catch (err) {
    if (err.status !== status) throw new Error(`${m || ''} ステータスが ${status} のはず: ${err.status} ${err.message}`);
    if (includes && !String(err.message).includes(includes)) throw new Error(`${m || ''} 文言に「${includes}」が含まれません: ${err.message}`);
    return err;
  }
  throw new Error(`${m || ''}${status} になるはずが、成功しました`);
}
async function quiet(f) {
  const o = [console.log, console.warn, console.error];
  const logs = [];
  console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
  try { return { value: await f(), logs }; } finally { [console.log, console.warn, console.error] = o; }
}

const A = () => lib('sns-admin-actions.js');
const IMAGES = Array.from({ length: 10 }, (_, i) => `https://example.com/img/${i + 1}.jpg`);
const NOW = new Date('2026-11-21T00:30:00.000Z'); // 土曜 09:30 JST
const iso = (s) => new Date(s).toISOString();

// 承認できる下書き（検証に合格する内容・画像10枚・ready）
function validPost(over = {}) {
  const v = lib('sns-validate.js').validatePlan(makePlan(), BOOK).value;
  return {
    id: 'post-1', source_url: BOOK.url, source_title: BOOK.title, book_title: BOOK.title, book_slug: BOOK.slug, issue_label: '第47週',
    slides: v.slides, hook: v.hook, caption: v.caption, hashtags: v.hashtags, threads_text: v.threads_text, threads_topic_tag: v.threads_topic_tag,
    image_urls: IMAGES, status: 'draft', origin: 'weekly_auto', gen_status: 'ready', gen_error: null, render_warnings: [], is_test: true,
    updated_at: '2026-11-21T00:00:00.000Z', ...over,
  };
}
function seed({ post = {}, pubs = [], igToken = true } = {}) {
  const sb = fakeSupabase();
  // 偽のトークン（接続済みの状態）。igToken:false なら Instagram は未接続
  if (igToken) sb._db.app_settings.push({ key: 'ig_access_token', value: 'FAKE-IG-TOKEN', updated_at: '2026-11-01T00:00:00.000Z' });
  sb._db.app_settings.push({ key: 'threads_access_token', value: 'FAKE-TH-TOKEN', updated_at: '2026-11-01T00:00:00.000Z' });
  sb._db.sns_posts.push(validPost(post));
  pubs.forEach((p, i) => sb._db.sns_publications.push({ id: `pub-${i + 1}`, post_id: 'post-1', platform: 'instagram', status: 'scheduled', attempts: 0, container_id: null, external_id: null, permalink: null, error_message: null, scheduled_at: iso('2026-11-21T03:00:00Z'), created_at: '2026-11-21T00:00:00.000Z', updated_at: '2026-11-21T00:00:00.000Z', ...p }));
  return sb;
}
function adminDeps(over = {}) {
  const calls = { internal: [], forceMail: [], render: 0 };
  return {
    calls,
    deps: {
      books: { fetchBookBySlug: async () => BOOK },
      callInternal: async (name, payload) => { calls.internal.push({ name, payload }); },
      notify: { notifyForceRepublish: async (a) => { calls.forceMail.push(a); } },
      ...over,
    },
  };
}
const run = (sb, action, body, { now = NOW, deps } = {}) => A().runAction(sb, action, body, { now, deps });

// ═══ 予約時刻 ═══════════════════════════════════════════════════════════════
test('予約時刻の初期値（JST）: 12:00 前→当日12:00／12:00〜21:00→次の15分の枠／21:00 以降→翌日12:00', async () => {
  const { defaultScheduledAt, toJstIso } = A();
  const cases = [
    ['2026-11-21T00:00:00+09:00', '2026-11-21T12:00:00+09:00'],
    ['2026-11-21T09:30:00+09:00', '2026-11-21T12:00:00+09:00'],
    ['2026-11-21T11:59:59+09:00', '2026-11-21T12:00:00+09:00'],
    ['2026-11-21T12:00:00+09:00', '2026-11-21T12:15:00+09:00'],
    ['2026-11-21T14:07:00+09:00', '2026-11-21T14:15:00+09:00'],
    ['2026-11-21T14:15:00+09:00', '2026-11-21T14:30:00+09:00'],
    ['2026-11-21T14:29:59+09:00', '2026-11-21T14:30:00+09:00'],
    ['2026-11-21T20:44:00+09:00', '2026-11-21T20:45:00+09:00'],
    ['2026-11-21T20:59:59+09:00', '2026-11-21T21:00:00+09:00'],
    ['2026-11-21T21:00:00+09:00', '2026-11-22T12:00:00+09:00'],
    ['2026-11-21T23:30:00+09:00', '2026-11-22T12:00:00+09:00'],
    ['2026-11-30T22:00:00+09:00', '2026-12-01T12:00:00+09:00'],
    ['2026-12-31T21:30:00+09:00', '2027-01-01T12:00:00+09:00'],
    ['2026-11-20T15:30:00Z', '2026-11-21T12:00:00+09:00'], // UTC 15:30 = JST 翌日 00:30
  ];
  for (const [now, expected] of cases) assertEq(toJstIso(defaultScheduledAt(new Date(now))), expected, `now=${now}`);
});

test('scheduled_at: +09:00 などのオフセットつきの ISO だけ受け付ける。過去は publish_now 以外では拒否', async () => {
  const { parseScheduledAt } = A();
  assert(parseScheduledAt('2026-11-21T12:00:00+09:00', NOW).toISOString() === '2026-11-21T03:00:00.000Z', '+09:00');
  assert(parseScheduledAt('2026-11-21T03:00:00Z', NOW).toISOString() === '2026-11-21T03:00:00.000Z', 'Z');
  assert(parseScheduledAt('2026-11-21T12:00+09:00', NOW).toISOString() === '2026-11-21T03:00:00.000Z', '秒なし');
  assert(parseScheduledAt('2026-11-21T12:00:00.500+09:00', NOW) instanceof Date, 'ミリ秒つき');
  for (const badInput of ['2026-11-21T12:00:00', '2026-11-21', '12:00', 'あした', '', null, undefined, 123, '2026-13-45T12:00:00+09:00']) {
    await assertHttp(async () => parseScheduledAt(badInput, NOW), 400, null, `${JSON.stringify(badInput)}: `);
  }
  await assertHttp(async () => parseScheduledAt('2026-11-21T09:29:59+09:00', NOW), 400, '過去の時刻', '過去: ');
  assert(parseScheduledAt('2026-11-21T09:29:59+09:00', NOW, { allowPast: true }) instanceof Date, 'allowPast');
});

// ═══ 承認・予約・今すぐ投稿 ═══════════════════════════════════════════════════
test('承認していない下書きは、予約も今すぐ投稿もできない（公開の行を作らず、起動もしない）', async () => {
  resetEnv({});
  const sb = seed();
  const { deps, calls } = adminDeps();
  for (const platform of ['instagram', 'threads']) {
    await assertHttp(() => run(sb, 'schedule', { post_id: 'post-1', platform }, { deps }), 409, '承認していない');
    await assertHttp(() => run(sb, 'publish_now', { post_id: 'post-1', platform, confirm: true }, { deps }), 409, '承認していない');
  }
  assert(sb._db.sns_publications.length === 0 && calls.internal.length === 0, '行を作った／起動した');
  for (const status of ['archived']) {
    const s2 = seed({ post: { status } });
    await assertHttp(() => run(s2, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, '承認していない');
  }
});

test('承認: 検証に合格し画像10枚で ready のときだけ。画像の警告は accept_render_warnings が無ければ拒否', async () => {
  resetEnv({});
  const { deps } = adminDeps();
  let sb = seed();
  const ok = await run(sb, 'approve', { post_id: 'post-1' }, { deps });
  assert(ok.body.status === 'approved' && sb._db.sns_posts[0].status === 'approved', '承認できません');
  await assertHttp(() => run(sb, 'approve', { post_id: 'post-1' }, { deps }), 409, 'draft）だけ');
  await assertHttp(() => run(seed({ post: { gen_status: 'generating' } }), 'approve', { post_id: 'post-1' }, { deps }), 409, '作成中');
  await assertHttp(() => run(seed({ post: { gen_status: 'failed' } }), 'approve', { post_id: 'post-1' }, { deps }), 409, '失敗');
  await assertHttp(() => run(seed({ post: { image_urls: IMAGES.slice(0, 9) } }), 'approve', { post_id: 'post-1' }, { deps }), 409, '10枚');
  await assertHttp(() => run(seed(), 'approve', { post_id: 'nope' }, { deps }), 404);
  await assertHttp(() => run(seed(), 'approve', {}, { deps }), 400);
  // 禁止語（承認のときに、必ず止める）
  const e = await assertHttp(() => run(seed({ post: { caption: `${validPost().caption} 絶対に読んで。` } }), 'approve', { post_id: 'post-1' }, { deps }), 400, '承認できません');
  assert(e.extra.errors.some((x) => x.message.includes('「絶対」')), JSON.stringify(e.extra.errors));
  // 画像に収まらなかったスライド
  sb = seed({ post: { render_warnings: [{ slide: 3, parts: ['headline'] }] } });
  const w = await assertHttp(() => run(sb, 'approve', { post_id: 'post-1' }, { deps }), 409, 'スライド3');
  assert(w.extra.render_warnings.length === 1 && sb._db.sns_posts[0].status === 'draft', '承認されています');
  const accepted = await run(sb, 'approve', { post_id: 'post-1', accept_render_warnings: true }, { deps });
  assert(accepted.body.status === 'approved', 'accept_render_warnings で承認できるはず');
  await assertHttp(() => run(seed({ post: { render_warnings: [{ slide: 3 }] } }), 'approve', { post_id: 'post-1', accept_render_warnings: 'true' }, { deps }), 409, null, '文字列の true は不可: ');
});

test('予約: 初期値の時刻・明示の時刻・二重の予約（更新）・状態ごとの拒否・予約し直し', async () => {
  resetEnv({});
  const { deps } = adminDeps();
  const approved = { status: 'approved' };
  let sb = seed({ post: approved });
  const r1 = await run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps });
  assert(r1.body.defaulted === true && r1.body.scheduled_at === '2026-11-21T12:00:00+09:00', JSON.stringify(r1.body));
  const row = sb._db.sns_publications[0];
  assert(row.status === 'scheduled' && row.scheduled_at === iso('2026-11-21T03:00:00Z') && row.attempts === 0, JSON.stringify(row));
  // 同じ媒体を、もう一度予約すると、時刻を更新する（行は増えない）
  const r2 = await run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram', scheduled_at: '2026-11-21T15:00:00+09:00' }, { deps });
  assert(r2.body.defaulted === false && sb._db.sns_publications.length === 1 && sb._db.sns_publications[0].scheduled_at === iso('2026-11-21T06:00:00Z'), '時刻の更新');
  // もう1つの媒体
  await run(sb, 'schedule', { post_id: 'post-1', platform: 'threads', scheduled_at: '2026-11-21T18:00:00+09:00' }, { deps });
  assert(sb._db.sns_publications.length === 2, '2媒体');
  // 入力の不備
  await assertHttp(() => run(sb, 'schedule', { post_id: 'post-1', platform: 'x' }, { deps }), 400, 'platform');
  await assertHttp(() => run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram', scheduled_at: '2026-11-21T09:00:00+09:00' }, { deps }), 400, '過去');
  await assertHttp(() => run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram', scheduled_at: '2026-11-22T12:00:00' }, { deps }), 400, 'オフセット');
  // 状態ごと
  for (const [status, extra, msg] of [['published', {}, '公開済み'], ['publishing', {}, '公開中']]) {
    const s = seed({ post: approved, pubs: [{ status, ...extra }] });
    await assertHttp(() => run(s, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, msg, `${status}: `);
  }
  let s = seed({ post: approved, pubs: [{ status: 'failed', attempts: 3, error_message: '公開済みの可能性あり' }] });
  await assertHttp(() => run(s, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, 'resolve_as_published');
  s = seed({ post: approved, pubs: [{ status: 'failed', attempts: 1, external_id: 'm1' }] });
  await assertHttp(() => run(s, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, 'external_id');
  // 失敗（再試行中）・取り消し済みは、予約し直せる（attempts と古いコンテナはリセット）
  for (const status of ['failed', 'canceled']) {
    s = seed({ post: approved, pubs: [{ status, attempts: status === 'failed' ? 2 : 0, container_id: 'old', error_message: 'x' }] });
    await run(s, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps });
    const p = s._db.sns_publications[0];
    assert(p.status === 'scheduled' && p.attempts === 0 && p.container_id === null && p.error_message === null, `${status}: ${JSON.stringify(p)}`);
  }
  // 媒体ごとの必須項目・画像
  await assertHttp(() => run(seed({ post: { ...approved, threads_text: '' } }), 'schedule', { post_id: 'post-1', platform: 'threads' }, { deps }), 409, 'Threads の本文');
  await assertHttp(() => run(seed({ post: { ...approved, caption: '' } }), 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, 'キャプション');
  await assertHttp(() => run(seed({ post: { ...approved, gen_status: 'generating' } }), 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, '作成中');
  // (post, platform) の一意制約（同時の予約）
  sb = seed({ post: approved });
  const real = sb.from.bind(sb);
  let first = true;
  sb.from = (t) => { // 読んだ時点では行が無く、書く時点で、他の予約が先に入っていた状況
    if (t === 'sns_publications' && first) {
      first = false;
      const q = { eq: () => q, maybeSingle: () => { sb._db.sns_publications.push({ id: 'race', post_id: 'post-1', platform: 'instagram', status: 'scheduled', attempts: 0 }); return Promise.resolve({ data: null, error: null }); } };
      return { select: () => q };
    }
    return real(t);
  };
  await assertHttp(() => run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, 'すでに予約');
});

test('今すぐ投稿: confirm:true が無ければ拒否。予約の時刻は「いま」。起動する。起動できなくても予約は残る（202）', async () => {
  resetEnv({});
  const { deps, calls } = adminDeps();
  const sb = seed({ post: { status: 'approved' } });
  for (const confirm of [undefined, false, 'true', 1]) {
    await assertHttp(() => run(sb, 'publish_now', { post_id: 'post-1', platform: 'instagram', confirm }, { deps }), 400, 'confirm: true', `confirm=${confirm}: `);
  }
  assert(sb._db.sns_publications.length === 0 && calls.internal.length === 0, '確認なしで動いています');
  const r = await run(sb, 'publish_now', { post_id: 'post-1', platform: 'instagram', confirm: true }, { deps });
  const row = sb._db.sns_publications[0];
  assert(r.status === 202 && r.body.started === true && row.scheduled_at === NOW.toISOString(), JSON.stringify(row));
  assertEq(calls.internal, [{ name: 'publish', payload: { publication_id: row.id } }], '起動');
  // 起動できないとき
  const sb2 = seed({ post: { status: 'approved' } });
  const failing = adminDeps({ callInternal: async () => { throw new Error('未実装'); } });
  const r2 = await run(sb2, 'publish_now', { post_id: 'post-1', platform: 'threads', confirm: true }, { deps: failing.deps });
  assert(r2.status === 202 && r2.body.started === false && r2.body.note.includes('15分以内') && sb2._db.sns_publications[0].status === 'scheduled', JSON.stringify(r2.body));
  // 公開済みには、もう一度できない
  const sb3 = seed({ post: { status: 'approved' }, pubs: [{ status: 'published' }] });
  await assertHttp(() => run(sb3, 'publish_now', { post_id: 'post-1', platform: 'instagram', confirm: true }, { deps }), 409, '公開済み');
});

test('承認の取り消し（unapprove）: draft に戻し、scheduled だけ取り消す（published はそのまま）。公開中なら拒否', async () => {
  resetEnv({});
  const { deps } = adminDeps();
  const sb = seed({ post: { status: 'approved' }, pubs: [{ platform: 'instagram', status: 'scheduled' }, { platform: 'threads', status: 'published' }] });
  const r = await run(sb, 'unapprove', { post_id: 'post-1' }, { deps });
  assert(r.body.status === 'draft' && r.body.canceledPublications === 1, JSON.stringify(r.body));
  assertEq(sb._db.sns_publications.map((p) => p.status), ['canceled', 'published'], '公開の状態');
  await assertHttp(() => run(sb, 'unapprove', { post_id: 'post-1' }, { deps }), 409, '承認済み');
  const busy = seed({ post: { status: 'approved' }, pubs: [{ status: 'publishing' }] });
  await assertHttp(() => run(busy, 'unapprove', { post_id: 'post-1' }, { deps }), 409, '公開中');
  assert(busy._db.sns_posts[0].status === 'approved', '公開中なのに、取り消されています');
});

test('予約の取り消し: scheduled と、自動の再試行中の failed だけ', async () => {
  resetEnv({});
  const { deps } = adminDeps();
  for (const pub of [{ status: 'scheduled' }, { status: 'failed', attempts: 1 }]) {
    const sb = seed({ pubs: [pub] });
    const r = await run(sb, 'cancel_schedule', { publication_id: 'pub-1' }, { deps });
    assert(r.body.status === 'canceled' && sb._db.sns_publications[0].status === 'canceled', JSON.stringify(pub));
  }
  for (const [pub, msg] of [[{ status: 'published' }, 'published'], [{ status: 'publishing' }, 'publishing'], [{ status: 'failed', attempts: 3 }, 'failed'], [{ status: 'failed', attempts: 1, external_id: 'm' }, 'failed'], [{ status: 'canceled' }, 'canceled']]) {
    await assertHttp(() => run(seed({ pubs: [pub] }), 'cancel_schedule', { publication_id: 'pub-1' }, { deps }), 409, msg, `${JSON.stringify(pub)}: `);
  }
  await assertHttp(() => run(seed(), 'cancel_schedule', { publication_id: 'nope' }, { deps }), 404);
});

// ═══ 下書きを直す ═══════════════════════════════════════════════════════════
test('下書きを直す: 構造の違反は保存しない（400）／禁止語は警告つきで保存できる（承認のときに止まる）／不明な項目は不可', async () => {
  resetEnv({});
  const { deps, calls } = adminDeps();
  const sb = seed();
  const tooLong = await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: { threads_text: 'あ'.repeat(301) } }, { deps }), 400, '保存できません');
  assert(tooLong.extra.errors.some((e) => e.field === 'threads_text' && e.message.includes('300字以内')), JSON.stringify(tooLong.extra.errors));
  assert(sb._db.sns_posts[0].threads_text === validPost().threads_text, '保存されています');
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: { threads_text: 'あ'.repeat(100) + ' #読書' } }, { deps }), 400);
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: { threads_topic_tag: 'a.b' } }, { deps }), 400);
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: { image_urls: [] } }, { deps }), 400, '直せない項目');
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: { status: 'approved' } }, { deps }), 400, '直せない項目');
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: {} }, { deps }), 400);
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1' }, { deps }), 400);
  // 禁止語は警告
  const r = await run(sb, 'update_draft', { post_id: 'post-1', patch: { caption: `${validPost().caption} 絶対に読んで。` } }, { deps });
  assert(r.body.warnings.some((w) => w.message.includes('「絶対」')) && sb._db.sns_posts[0].caption.includes('絶対'), '警告つきで保存できるはず');
  await assertHttp(() => run(sb, 'approve', { post_id: 'post-1' }, { deps }), 400, '承認できません', '承認のときに止まる: ');
  assert(calls.internal.length === 0, '文言だけの変更で、画像の作り直しが起動しています');
});

test('下書きを直す: キャプション等だけなら画像は作り直さない。スライドを直したら gen_status=generating にして render を起動。hook とスライド1は同期', async () => {
  resetEnv({});
  const { deps, calls } = adminDeps();
  let sb = seed();
  const r1 = await run(sb, 'update_draft', { post_id: 'post-1', patch: { caption: `${validPost().caption} 追記です。`, hashtags: ['#読書', '#週読', ...validPost().hashtags.slice(0, 20)], threads_topic_tag: '#本' } }, { deps });
  assert(r1.body.rendering === false && sb._db.sns_posts[0].gen_status === 'ready' && calls.internal.length === 0, '画像を作り直しています');
  assert(sb._db.sns_posts[0].hashtags[0] === '読書' && sb._db.sns_posts[0].threads_topic_tag === '本', '# が取り除かれていません');
  // スライドを直す
  sb = seed();
  const slides = validPost().slides.map((s) => ({ ...s }));
  slides[2].headline = '直した見出し。';
  const r2 = await run(sb, 'update_draft', { post_id: 'post-1', patch: { slides } }, { deps });
  assert(r2.body.rendering === true && sb._db.sns_posts[0].gen_status === 'generating' && sb._db.sns_posts[0].slides[2].headline === '直した見出し。', JSON.stringify(r2.body));
  assertEq(calls.internal, [{ name: 'render', payload: { post_id: 'post-1' } }], 'render の起動');
  // hook を直したら、スライド1の見出しも変わり、画像を作り直す
  sb = seed(); calls.internal.length = 0;
  await run(sb, 'update_draft', { post_id: 'post-1', patch: { hook: '新しい hook です。' } }, { deps });
  assert(sb._db.sns_posts[0].slides[0].headline === '新しい hook です。' && sb._db.sns_posts[0].hook === '新しい hook です。' && calls.internal.length === 1, 'hook とスライド1が同期していません');
  // スライド1の見出しを直したら、hook も変わる
  sb = seed();
  const s2 = validPost().slides.map((s) => ({ ...s })); s2[0].headline = 'スライド1から直した。';
  await run(sb, 'update_draft', { post_id: 'post-1', patch: { slides: s2 } }, { deps });
  assert(sb._db.sns_posts[0].hook === 'スライド1から直した。', 'hook が同期していません');
  // 起動できないとき：内容は保存され、gen_status=failed
  sb = seed();
  const failing = adminDeps({ callInternal: async () => { throw new Error('未実装'); } });
  const r3 = await run(sb, 'update_draft', { post_id: 'post-1', patch: { slides } }, { deps: failing.deps });
  assert(r3.body.rendering === false && r3.body.renderError.includes('作り直しを開始できませんでした') && sb._db.sns_posts[0].gen_status === 'failed' && sb._db.sns_posts[0].slides[2].headline === '直した見出し。', JSON.stringify(sb._db.sns_posts[0].gen_status));
});

test('下書きを直す: 承認済みなら draft に戻し、scheduled だけ取り消す（published はそのまま）', async () => {
  resetEnv({});
  const { deps } = adminDeps();
  const sb = seed({ post: { status: 'approved' }, pubs: [{ platform: 'instagram', status: 'scheduled' }, { platform: 'threads', status: 'published', permalink: 'https://www.threads.com/x' }] });
  const r = await run(sb, 'update_draft', { post_id: 'post-1', patch: { caption: `${validPost().caption} 直しました。` } }, { deps });
  assert(r.body.approvalRevoked === true && r.body.status === 'draft' && r.body.canceledPublications === 1, JSON.stringify(r.body));
  assertEq(sb._db.sns_publications.map((p) => p.status), ['canceled', 'published'], '公開の状態');
  assert(sb._db.sns_posts[0].status === 'draft', 'draft に戻っていません');
  // 下書き（未承認）を直しても、予約には触らない
  const sb2 = seed({ pubs: [{ status: 'scheduled' }] });
  const r2 = await run(sb2, 'update_draft', { post_id: 'post-1', patch: { caption: `${validPost().caption} 直しました。` } }, { deps });
  assert(r2.body.approvalRevoked === false && sb2._db.sns_publications[0].status === 'scheduled', '未承認の下書きなのに、予約を触っています');
});

test('下書きを直す: 公開中が1つでもあれば 409（何も保存しない）。画像の作成中・アーカイブ済みも拒否', async () => {
  resetEnv({});
  const { deps, calls } = adminDeps();
  const patch = { caption: `${validPost().caption} 直しました。` };
  const sb = seed({ post: { status: 'approved' }, pubs: [{ platform: 'instagram', status: 'publishing' }, { platform: 'threads', status: 'scheduled' }] });
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch }, { deps }), 409, '公開中');
  assert(sb._db.sns_posts[0].status === 'approved' && sb._db.sns_posts[0].caption === validPost().caption && sb._db.sns_publications[1].status === 'scheduled', '何かが変わっています');
  await assertHttp(() => run(seed({ post: { gen_status: 'generating' } }), 'update_draft', { post_id: 'post-1', patch }, { deps }), 409, '作成中');
  await assertHttp(() => run(seed({ post: { status: 'archived' } }), 'update_draft', { post_id: 'post-1', patch }, { deps }), 409, 'アーカイブ');
  assert(calls.internal.length === 0, '起動しています');
});

// ═══ 「公開済みの可能性あり」の解決 ═══════════════════════════════════════════
const STUCK = { status: 'failed', attempts: 3, error_message: '公開済みの可能性あり。手動で確認' };

test('force_republish: 確認の文言が完全に一致したときだけ。条件（failed・上限・external_id なし・承認済み）。force は内部呼び出しで渡す', async () => {
  resetEnv({});
  const { CONFIRM_FORCE } = A();
  assert(CONFIRM_FORCE === '公開されていないことを、InstagramまたはThreadsで確認しました', '文言');
  const ok = { publication_id: 'pub-1', platform: 'instagram', confirm_text: CONFIRM_FORCE };
  let sb = seed({ post: { status: 'approved' }, pubs: [STUCK] });
  let d = adminDeps();
  for (const [mutate, status, includes] of [
    [{ confirm_text: undefined }, 400, '確認の文言'], [{ confirm_text: '確認しました' }, 400, '確認の文言'], [{ confirm_text: `${CONFIRM_FORCE} ` }, 400, '確認の文言'],
    [{ confirm_text: CONFIRM_FORCE.replace('確認しました', '確認した') }, 400, '確認の文言'], [{ platform: 'threads' }, 400, '一致しません'], [{ platform: 'x' }, 400, 'platform'],
  ]) await assertHttp(() => run(sb, 'force_republish', { ...ok, ...mutate }, { deps: d.deps }), status, includes, `${JSON.stringify(mutate)}: `);
  assert(d.calls.internal.length === 0 && d.calls.forceMail.length === 0, '確認なしで動いています');
  // 条件
  for (const [pub, msg] of [[{ status: 'failed', attempts: 2 }, '上限に達した'], [{ status: 'scheduled', attempts: 3 }, '上限に達した'], [{ ...STUCK, external_id: 'm' }, 'resolve_as_published'], [{ status: 'published', attempts: 3 }, '上限に達した']]) {
    await assertHttp(() => run(seed({ post: { status: 'approved' }, pubs: [pub] }), 'force_republish', ok, { deps: d.deps }), 409, msg, `${JSON.stringify(pub)}: `);
  }
  await assertHttp(() => run(seed({ post: { status: 'draft' }, pubs: [STUCK] }), 'force_republish', ok, { deps: d.deps }), 409, '承認していない');
  await assertHttp(() => run(seed({ pubs: [STUCK] }), 'force_republish', { ...ok, publication_id: 'nope' }, { deps: d.deps }), 404);
  // 成功：force:true が、内部呼び出しで渡る。記録のメールが1通
  const r = await run(sb, 'force_republish', ok, { deps: d.deps });
  assert(r.status === 202 && r.body.forced === true, JSON.stringify(r.body));
  assertEq(d.calls.internal, [{ name: 'publish', payload: { publication_id: 'pub-1', force: true } }], '起動');
  assert(d.calls.forceMail.length === 1 && d.calls.forceMail[0].platform === 'instagram', '記録のメール');
  // 起動できないとき
  d = adminDeps({ callInternal: async () => { throw new Error('未実装'); } });
  await assertHttp(() => run(sb, 'force_republish', ok, { deps: d.deps }), 503, '開始できませんでした');
  assert(d.calls.forceMail.length === 0, '起動できないのにメールしています');
});

test('resolve_as_published: 確認の文言・上限の失敗だけ・投稿のURL（instagram.com / threads.com / threads.net、媒体に合うもの）', async () => {
  resetEnv({});
  const { CONFIRM_RESOLVE, validatePermalink } = A();
  assert(CONFIRM_RESOLVE === '公開されていることを確認しました', '文言');
  const { deps } = adminDeps();
  const body = (o = {}) => ({ publication_id: 'pub-1', platform: 'instagram', confirm_text: CONFIRM_RESOLVE, permalink: 'https://www.instagram.com/p/ABC123/', ...o });
  let sb = seed({ post: { status: 'approved' }, pubs: [STUCK] });
  await assertHttp(() => run(sb, 'resolve_as_published', body({ confirm_text: '公開されています' }), { deps }), 400, '確認の文言');
  await assertHttp(() => run(sb, 'resolve_as_published', body({ platform: 'threads' }), { deps }), 400, '一致しません');
  for (const bad of ['', 'abc', 'http://www.instagram.com/p/x/', 'https://evil.com/p/x/', 'https://instagram.com.evil.com/p/x/', 'https://notinstagram.com/p/x/', 'https://www.threads.com/@a/post/b', 'javascript:alert(1)']) {
    await assertHttp(() => run(sb, 'resolve_as_published', body({ permalink: bad }), { deps }), 400, null, `URL「${bad}」: `);
  }
  for (const [platform, url] of [['instagram', 'https://www.instagram.com/p/ABC/'], ['instagram', 'https://instagram.com/reel/ABC/'], ['threads', 'https://www.threads.com/@syudoku_official/post/ABC'], ['threads', 'https://threads.net/@x/post/1']]) {
    assert(validatePermalink(url, platform), `${platform} ${url}`);
  }
  await assertHttp(async () => validatePermalink('https://www.instagram.com/p/x/', 'threads'), 400, 'threads.com');
  await assertHttp(async () => validatePermalink('https://www.threads.com/@a/post/b', 'instagram'), 400, 'instagram.com');
  // 条件
  for (const pub of [{ status: 'failed', attempts: 1 }, { status: 'scheduled', attempts: 3 }, { status: 'published', attempts: 3 }]) {
    await assertHttp(() => run(seed({ pubs: [pub] }), 'resolve_as_published', body(), { deps }), 409, '上限に達した', `${JSON.stringify(pub)}: `);
  }
  // 成功：再投稿せずに閉じる
  const calls0 = deps.callInternal;
  const r = await run(sb, 'resolve_as_published', body(), { deps });
  const row = sb._db.sns_publications[0];
  assert(r.body.status === 'published' && row.status === 'published' && row.permalink === 'https://www.instagram.com/p/ABC123/' && row.error_message === null && row.published_at, JSON.stringify(row));
  void calls0;
  await assertHttp(() => run(sb, 'resolve_as_published', body(), { deps }), 409, '上限に達した', '二度目は閉じられない: ');
});

// ═══ Instagram が未接続のときは、予約の行を作らない ═══════════════════════════
const IG_MSG = 'Instagram はまだ接続されていません。設定タブで接続してから予約してください。';
test('Instagram 未接続（トークン無し／IG_USER_ID 無し）: schedule も publish_now も 409。行を作らず、起動もしない。SNS_DRY_RUN でも同じ。Threads は変わらない', async () => {
  for (const dry of [undefined, 'true']) {
    for (const [label, igToken, igUser] of [['トークン無し', false, 'IG-TEST'], ['IG_USER_ID 無し', true, null], ['両方無し', false, null]]) {
      resetEnv(dry ? { SNS_DRY_RUN: dry } : {});
      if (!igUser) delete process.env.IG_USER_ID;
      const { deps, calls } = adminDeps();
      const sb = seed({ post: { status: 'approved' }, igToken });
      const tag = `${label}／DRY_RUN=${dry}: `;
      const e1 = await assertHttp(() => run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }), 409, IG_MSG, tag);
      assert(e1.message === IG_MSG, `文言が違います: ${e1.message}`);
      await assertHttp(() => run(sb, 'publish_now', { post_id: 'post-1', platform: 'instagram', confirm: true }, { deps }), 409, IG_MSG, tag);
      assert(sb._db.sns_publications.length === 0 && calls.internal.length === 0, `${tag}行を作った／起動した`);
      assert(!IG_MSG.includes('制限'), 'アカウント制限の話は書かない');
      // Threads は、Instagram の接続とは関係なく動く
      const t = await run(sb, 'schedule', { post_id: 'post-1', platform: 'threads' }, { deps });
      assert(t.body.ok === true && sb._db.sns_publications.length === 1 && sb._db.sns_publications[0].platform === 'threads', `${tag}Threads が動きません`);
    }
  }
});

test('settings_status: Instagram の ready は「トークンあり かつ IG_USER_ID あり」。Threads は常に ready。値は出さない', async () => {
  const st = async (opts, env) => { resetEnv(env); if (env === null) delete process.env.IG_USER_ID; return (await run(seed(opts), 'settings_status', {})).body.tokens; };
  let t = await st({}, {});
  assert(t.instagram.ready === true && t.instagram.not_ready_message === null && t.threads.ready === true, JSON.stringify(t));
  t = await st({ igToken: false }, {});
  assert(t.instagram.ready === false && t.instagram.not_ready_message === IG_MSG && t.threads.ready === true, JSON.stringify(t));
  t = await st({}, null);
  assert(t.instagram.ready === false && t.instagram.not_ready_message === IG_MSG, JSON.stringify(t));
  assert(!JSON.stringify(t).includes('FAKE-IG-TOKEN') && !JSON.stringify(t).includes('IG-TEST'), '値が出ています');
});

test('わざと壊して検出: 未接続のガードを外すと、上の検査が失敗する（検査が空振りしていない）', async () => {
  const read = lib('sns-admin-read.js');
  const original = read.platformReady;
  read.platformReady = () => ({ ready: true, message: null }); // ガードを外した状態
  try {
    resetEnv({});
    delete process.env.IG_USER_ID;
    const { deps } = adminDeps();
    const sb = seed({ post: { status: 'approved' }, igToken: false });
    let blocked = false;
    try { await run(sb, 'schedule', { post_id: 'post-1', platform: 'instagram' }, { deps }); } catch (e) { blocked = e.status === 409 && e.message === IG_MSG; }
    assert(!blocked && sb._db.sns_publications.length === 1, 'ガードを外したのに、拒否されています（検査が効いていません）');
  } finally {
    read.platformReady = original;
  }
});

// ═══ 入口（sns-admin / sns-publish-background / sns-render-background）══════════
test('sns-admin: 管理者の Bearer だけ（内部の秘密では呼べない）。action の検査・ステータスの引き継ぎ', async () => {
  const { handle } = fn('sns-admin.js');
  const secret = 'q'.repeat(40);
  resetEnv({ ADMIN_PASSWORD: 'pw', INTERNAL_FUNCTION_SECRET: secret });
  const sb = seed({ post: { status: 'approved' } });
  const { deps } = adminDeps();
  const call = (headers, body, method = 'POST') => handle({ httpMethod: method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) }, { getSupabase: () => sb, now: NOW, actionDeps: deps });
  assert((await call({}, { action: 'schedule' })).statusCode === 401, '認証なし');
  assert((await call({ 'x-internal-secret': secret }, { action: 'schedule' })).statusCode === 401, '内部の秘密で呼べてしまいます');
  assert((await call({ authorization: 'Bearer wrong' }, { action: 'schedule' })).statusCode === 401, '間違いのパスワード');
  const auth = { authorization: 'Bearer pw' };
  assert((await call(auth, {}, 'GET')).statusCode === 405, 'GET');
  assert((await call(auth, '{')).statusCode === 400, '壊れたJSON');
  assert((await call(auth, {})).statusCode === 400, 'action なし');
  const unknown = await call(auth, { action: 'delete_everything' });
  assert(unknown.statusCode === 400 && JSON.parse(unknown.body).error.includes('不明な action'), unknown.body);
  const ok = await call(auth, { action: 'schedule', post_id: 'post-1', platform: 'instagram', scheduled_at: '2026-11-21T15:00:00+09:00' });
  assert(ok.statusCode === 200 && JSON.parse(ok.body).ok === true, ok.body);
  const conflict = await call(auth, { action: 'schedule', post_id: 'post-1', platform: 'instagram', scheduled_at: '2026-11-21T08:00:00+09:00' });
  assert(conflict.statusCode === 400 && JSON.parse(conflict.body).error.includes('過去'), conflict.body);
  const draft = seed();
  const res = await handle({ httpMethod: 'POST', headers: auth, body: JSON.stringify({ action: 'schedule', post_id: 'post-1', platform: 'threads' }) }, { getSupabase: () => draft, now: NOW, actionDeps: deps });
  assert(res.statusCode === 409 && JSON.parse(res.body).error.includes('承認していない'), res.body);
  const withExtra = await handle({ httpMethod: 'POST', headers: auth, body: JSON.stringify({ action: 'approve', post_id: 'post-1' }) }, { getSupabase: () => seed({ post: { render_warnings: [{ slide: 2, parts: ['subtext'] }] } }), now: NOW, actionDeps: deps });
  assert(withExtra.statusCode === 409 && JSON.parse(withExtra.body).render_warnings.length === 1, withExtra.body);
});

test('sns-publish-background: force は内部の秘密つきの呼び出しのときだけ。管理者が直接 force を指定しても通らない', async () => {
  const { handle } = fn('sns-publish-background.js');
  const secret = 'w'.repeat(40);
  resetEnv({ ADMIN_PASSWORD: 'pw', INTERNAL_FUNCTION_SECRET: secret });
  const seen = [];
  const deps = { getSupabase: () => ({}), runPublishJob: async (a) => { seen.push(a); return { ok: true }; } };
  const ev = (headers, body, method = 'POST') => ({ httpMethod: method, headers, body: JSON.stringify(body) });
  assert((await handle(ev({}, { publication_id: 'p' }), deps)).statusCode === 401, '認証なし');
  assert((await handle(ev({ 'x-internal-secret': secret }, {}), deps)).statusCode === 400, 'publication_id なし');
  assert((await handle(ev({ 'x-internal-secret': secret }, { publication_id: 'p' }, 'GET'), deps)).statusCode === 405, 'GET');
  await handle(ev({ 'x-internal-secret': secret }, { publication_id: 'p1', force: true }), deps);
  await handle(ev({ 'x-internal-secret': secret }, { publication_id: 'p2' }), deps);
  await handle(ev({ authorization: 'Bearer pw' }, { publication_id: 'p3', force: true }), deps); // 管理者が直接 force
  await handle(ev({ authorization: 'Bearer pw' }, { publication_id: 'p4' }), deps);
  await handle(ev({ 'x-internal-secret': secret }, { publication_id: 'p5', force: 'true' }), deps);
  assertEq(seen.map((s) => [s.publicationId, s.force]), [['p1', true], ['p2', false], ['p3', false], ['p4', false], ['p5', false]], 'force の扱い');
});

test('sns-render-background: 認証と引数だけ確認して、作り直しの本体を呼ぶ', async () => {
  const { handle } = fn('sns-render-background.js');
  const secret = 'e'.repeat(40);
  resetEnv({ ADMIN_PASSWORD: 'pw', INTERNAL_FUNCTION_SECRET: secret });
  const seen = [];
  const deps = { getSupabase: () => ({}), runRenderJob: async (a) => { seen.push(a.postId); return { ok: true }; } };
  const ev = (headers, body, method = 'POST') => ({ httpMethod: method, headers, body: JSON.stringify(body) });
  assert((await handle(ev({}, { post_id: 'p' }), deps)).statusCode === 401, '認証なし');
  assert((await handle(ev({ 'x-internal-secret': secret }, {}), deps)).statusCode === 400, 'post_id なし');
  assert((await handle(ev({ 'x-internal-secret': secret }, { post_id: 'a' }), deps)).statusCode === 200 && (await handle(ev({ authorization: 'Bearer pw' }, { post_id: 'b' }), deps)).statusCode === 200, '呼び出し');
  assertEq(seen, ['a', 'b'], '呼ばれた下書き');
});

// ═══ 失敗メールの出し方 ═════════════════════════════════════════════════════
test('失敗メール: 1回目・最後（再試行しない）・「公開済みの可能性あり」・人が再実行したときだけ。2回目は送らない', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const failing = (calls) => ({
    instagram: { publishCarousel: async () => { throw new Error('API error'); }, getPermalink: async () => 'p' },
    notify: { notifyPublishFailure: async (a) => { calls.push(a); } },
    tokens: { requireToken: async () => 'tok' },
  });
  const approved = { status: 'approved' };
  const mailsAt = async (attemptsBefore, force = false) => {
    const sb = seed({ post: approved, pubs: [{ status: attemptsBefore ? 'failed' : 'scheduled', attempts: attemptsBefore }] });
    const mails = [];
    await publishOne({ supabase: sb, publicationId: 'pub-1', deps: failing(mails), force });
    return mails;
  };
  const m1 = await mailsAt(0);
  assert(m1.length === 1 && m1[0].attempts === 1 && m1[0].willRetry === true && m1[0].possiblyPublished === false, `1回目 ${JSON.stringify(m1)}`);
  assert((await mailsAt(1)).length === 0, '2回目に送っています');
  const m3 = await mailsAt(2);
  assert(m3.length === 1 && m3[0].attempts === 3 && m3[0].willRetry === false, `最後 ${JSON.stringify(m3)}`);
  // 公開済みの可能性あり（onPublished の保存失敗）
  const sb = seed({ post: approved, pubs: [{ status: 'scheduled' }] });
  sb.failUpdates((t, patch) => (patch.external_id !== undefined && patch.status === undefined ? 'down' : null));
  const mails = [];
  await publishOne({ supabase: sb, publicationId: 'pub-1', deps: { ...failing(mails), instagram: { publishCarousel: async (a) => { await a.onPublished('m'); return {}; } } } });
  assert(mails.length === 1 && mails[0].possiblyPublished === true && mails[0].willRetry === false && mails[0].attempts === 3, JSON.stringify(mails));
  // 人が再実行（force）したときは、毎回送る
  assert((await mailsAt(3, true)).length === 1, 'force のとき');
  // 文面
  const notifyLib = lib('notify.js');
  const sent = [];
  resetEnv({ RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  await notifyLib.notifyPublishFailure({ platform: 'instagram', publicationId: 'p', postId: 'q', attempts: 1, error: 'e', willRetry: true, possiblyPublished: false }, { sender: async (m) => sent.push(m) });
  await notifyLib.notifyPublishFailure({ platform: 'threads', publicationId: 'p', postId: 'q', attempts: 3, error: 'e', willRetry: false, possiblyPublished: false }, { sender: async (m) => sent.push(m) });
  await notifyLib.notifyPublishFailure({ platform: 'instagram', publicationId: 'p', postId: 'q', attempts: 3, error: 'e', willRetry: false, possiblyPublished: true }, { sender: async (m) => sent.push(m) });
  assert(sent[0].subject.includes('再試行します') && sent[0].text.includes('15分ごとに'), sent[0].subject);
  assert(sent[1].subject.includes('再試行しません') && sent[1].text.includes('終わりました'), sent[1].subject);
  assert(sent[2].subject.includes('公開済みの可能性あり') && sent[2].text.includes('確認してください'), sent[2].subject);
});

// ═══ 期限の来た公開の起動 ═══════════════════════════════════════════════════
test('期限の起動: scheduled で期限の来たもの・failed で attempts<3 のもの。承認済みの下書きだけ。古い順に最大5件', async () => {
  resetEnv({});
  const { selectDue } = lib('sns-due.js');
  const sb = fakeSupabase();
  sb._db.sns_posts.push({ id: 'ok', status: 'approved' }, { id: 'draft', status: 'draft' }, { id: 'ok2', status: 'approved' });
  const mk = (id, over) => sb._db.sns_publications.push({ id, post_id: 'ok', platform: 'instagram', status: 'scheduled', attempts: 0, scheduled_at: '2026-11-21T00:00:00.000Z', created_at: '2026-11-20T00:00:00.000Z', updated_at: '2026-11-21T00:00:00.000Z', ...over });
  mk('due-old', { scheduled_at: '2026-11-21T00:00:00.000Z' });
  mk('due-new', { post_id: 'ok2', scheduled_at: '2026-11-21T00:20:00.000Z' });
  mk('future', { scheduled_at: '2026-11-21T01:00:00.000Z' });
  mk('exactly-now', { scheduled_at: NOW.toISOString() });
  mk('retry-1', { status: 'failed', attempts: 1, scheduled_at: '2026-11-20T23:00:00.000Z' });
  mk('retry-2', { status: 'failed', attempts: 2, scheduled_at: '2026-11-20T23:30:00.000Z' });
  mk('giveup', { status: 'failed', attempts: 3 });
  mk('canceled', { status: 'canceled' });
  mk('published', { status: 'published' });
  mk('publishing', { status: 'publishing' });
  mk('not-approved', { post_id: 'draft' });
  const due = await selectDue({ supabase: sb, now: NOW });
  assertEq(due.map((d) => d.id), ['retry-1', 'retry-2', 'due-old', 'due-new', 'exactly-now'], '古い順（5件まで）');
  const limited = await selectDue({ supabase: sb, now: NOW, limit: 2 });
  assertEq(limited.map((d) => d.id), ['retry-1', 'retry-2'], 'limit');
  assert(!due.some((d) => ['future', 'giveup', 'canceled', 'published', 'publishing', 'not-approved'].includes(d.id)), '対象外のものが入っています');
});

test('期限の起動: 1件ずつ起動する。1件の起動に失敗しても、残りは続ける（失敗した行はそのまま残る）', async () => {
  resetEnv({});
  const { startDue } = lib('sns-due.js');
  const sb = fakeSupabase();
  sb._db.sns_posts.push({ id: 'p', status: 'approved' });
  ['a', 'b', 'c'].forEach((id, i) => sb._db.sns_publications.push({ id, post_id: 'p', platform: 'instagram', status: 'scheduled', attempts: 0, scheduled_at: `2026-11-21T00:0${i}:00.000Z` }));
  const order = [];
  const r = (await quiet(() => startDue({ supabase: sb, now: NOW, deps: { callInternal: async (name, payload) => { order.push(payload.publication_id); if (payload.publication_id === 'b') throw new Error('起動できない'); } } }))).value;
  assertEq(order, ['a', 'b', 'c'], '起動の順序');
  assertEq(r.started, ['a', 'c'], '起動できたもの');
  assert(r.errors.length === 1 && r.errors[0].id === 'b' && sb._db.sns_publications.find((p) => p.id === 'b').status === 'scheduled', 'b は予約のまま残るはず');
  const none = await startDue({ supabase: fakeSupabase(), now: NOW, deps: { callInternal: async () => { throw new Error('呼ばれないはず'); } } });
  assert(none.found === 0 && none.started.length === 0, '対象なし');
});

// ═══ 止まったままの publishing の救済 ═══════════════════════════════════════
const STALE_AT = '2026-11-20T23:00:00.000Z'; // NOW の 90 分前
const FRESH_AT = '2026-11-21T00:20:00.000Z'; // NOW の 10 分前
function staleSeed(pub) {
  const sb = fakeSupabase();
  sb._db.sns_posts.push({ id: 'post-1', status: 'approved' });
  sb._db.sns_publications.push({ id: 'pub-1', post_id: 'post-1', platform: 'instagram', status: 'publishing', attempts: 1, container_id: null, external_id: null, permalink: null, scheduled_at: '2026-11-20T22:00:00.000Z', created_at: '2026-11-20T22:00:00.000Z', updated_at: STALE_AT, ...pub });
  return sb;
}
function rescueDeps({ status, throws, mail } = {}) {
  const reads = [];
  const mails = mail || [];
  return {
    reads, mails,
    deps: {
      instagram: { getContainerStatus: async (a) => { reads.push({ platform: 'instagram', ...a }); if (throws) throw new Error(throws); return typeof status === 'function' ? status() : status; } },
      threads: { getContainerStatus: async (a) => { reads.push({ platform: 'threads', ...a }); if (throws) throw new Error(throws); return typeof status === 'function' ? status() : status; } },
      tokens: { requireToken: async () => 'tok' },
      notify: { notifyPublishedUnknown: async (a) => { mails.push(a); } },
    },
  };
}

test('救済: 20分たっていない publishing には触らない。external_id あり→リンクの取得だけやり直す／コンテナなし→自動の再試行（attempts そのまま）', async () => {
  resetEnv({});
  const { rescueStale } = lib('sns-due.js');
  let sb = staleSeed({ updated_at: FRESH_AT, container_id: 'c1' });
  let d = rescueDeps({ status: 'PUBLISHED' });
  assertEq(await rescueStale({ supabase: sb, now: NOW, deps: d.deps }), [], '新しいものに触っています');
  assert(sb._db.sns_publications[0].status === 'publishing' && d.reads.length === 0, '状態を読んでいます');
  // 20分ちょうど
  sb = staleSeed({ updated_at: new Date(NOW.getTime() - 20 * 60 * 1000 + 1000).toISOString() });
  assertEq(await rescueStale({ supabase: sb, now: NOW, deps: d.deps }), [], '20分に満たないものに触っています');
  // external_id あり
  sb = staleSeed({ external_id: 'm1', container_id: 'c1', attempts: 3 });
  let r = await rescueStale({ supabase: sb, now: NOW, deps: rescueDeps().deps });
  let row = sb._db.sns_publications[0];
  assert(r[0].outcome === 'retry_permalink' && row.status === 'failed' && row.attempts === 2 && row.external_id === 'm1', JSON.stringify(row));
  // コンテナなし
  sb = staleSeed({ attempts: 2 });
  d = rescueDeps();
  r = await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  row = sb._db.sns_publications[0];
  assert(r[0].outcome === 'retry_safe' && row.status === 'failed' && row.attempts === 2 && d.reads.length === 0, JSON.stringify(row));
});

test('救済: container_id ありは、まずコンテナの状態を読む。FINISHED→同じコンテナで再試行／ERROR・EXPIRED→コンテナを消して再試行／IN_PROGRESS→何もしない', async () => {
  resetEnv({});
  const { rescueStale } = lib('sns-due.js');
  // FINISHED
  let sb = staleSeed({ container_id: 'c1', attempts: 2 });
  let d = rescueDeps({ status: 'FINISHED' });
  let r = await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  let row = sb._db.sns_publications[0];
  assert(r[0].outcome === 'retry_same_container' && row.status === 'failed' && row.attempts === 2 && row.container_id === 'c1' && d.mails.length === 0, JSON.stringify(row));
  assertEq(d.reads, [{ platform: 'instagram', containerId: 'c1', accessToken: 'tok' }], '読んだもの');
  // ERROR / EXPIRED
  for (const state of ['ERROR', 'EXPIRED']) {
    sb = staleSeed({ container_id: 'c1', attempts: 1 });
    r = await rescueStale({ supabase: sb, now: NOW, deps: rescueDeps({ status: state }).deps });
    row = sb._db.sns_publications[0];
    assert(r[0].outcome === 'retry_new_container' && row.status === 'failed' && row.container_id === null && row.attempts === 1 && row.error_message.includes(state), `${state}: ${JSON.stringify(row)}`);
  }
  // IN_PROGRESS：何もしない
  sb = staleSeed({ container_id: 'c1' });
  r = await rescueStale({ supabase: sb, now: NOW, deps: rescueDeps({ status: 'IN_PROGRESS' }).deps });
  assert(r[0].outcome === 'still_IN_PROGRESS' && sb._db.sns_publications[0].status === 'publishing', '処理中のものに触っています');
});

test('救済: PUBLISHED→再投稿せず attempts を上限・resolve_as_published を案内・メール。読めない→手動（公開済みの可能性あり）・メール。Threads は Threads の状態を読む', async () => {
  resetEnv({});
  const { rescueStale } = lib('sns-due.js');
  let sb = staleSeed({ container_id: 'c1', attempts: 1 });
  let d = rescueDeps({ status: 'PUBLISHED' });
  let r = await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  let row = sb._db.sns_publications[0];
  assert(r[0].outcome === 'published_detected' && row.status === 'failed' && row.attempts === 3 && row.error_message.includes('resolve_as_published') && row.error_message.includes('再投稿はしていません'), JSON.stringify(row));
  assert(d.mails.length === 1 && d.mails[0].state === 'PUBLISHED' && d.mails[0].publicationId === 'pub-1', 'メール');
  // 読めない（通信エラー）
  sb = staleSeed({ container_id: 'c1', attempts: 1 });
  d = rescueDeps({ throws: 'ECONNRESET access_token=SECRET123' });
  r = await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  row = sb._db.sns_publications[0];
  assert(r[0].outcome === 'manual_unknown' && row.status === 'failed' && row.attempts === 3 && row.error_message.includes('公開済みの可能性あり。手動で確認'), JSON.stringify(row));
  assert(d.mails.length === 1 && d.mails[0].state === 'UNKNOWN' && !JSON.stringify(d.mails).includes('SECRET123'), 'メールにトークンが出ています');
  // トークンが無い・期限切れ
  sb = staleSeed({ container_id: 'c1', attempts: 1 });
  d = rescueDeps({ status: 'FINISHED' });
  d.deps.tokens = { requireToken: async () => { throw new Error('トークンが期限切れ'); } };
  r = await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  assert(r[0].outcome === 'manual_unknown' && sb._db.sns_publications[0].attempts === 3, 'トークンを読めないときは手動のはず');
  // Threads
  sb = staleSeed({ platform: 'threads', container_id: 'tc1', attempts: 1 });
  d = rescueDeps({ status: 'FINISHED' });
  await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  assertEq(d.reads.map((x) => x.platform), ['threads'], 'Threads の状態を読むはず');
  // 公開直前に、別の実行が終わったとき（読んでいる間に published になった）：上書きしない
  sb = staleSeed({ container_id: 'c1', attempts: 1 });
  d = rescueDeps({ status: () => { sb._db.sns_publications[0].status = 'published'; return 'FINISHED'; } });
  r = await rescueStale({ supabase: sb, now: NOW, deps: d.deps });
  assert(r.length === 0 && sb._db.sns_publications[0].status === 'published', '完了した公開を上書きしています');
});

test('救済: dryrun_ のコンテナは読まずに FINISHED（API を呼ばない）。Instagram は status_code、Threads は status を読む', async () => {
  resetEnv({});
  const ig = lib('instagram.js');
  const th = lib('threads.js');
  let fetched = 0;
  const orig = global.fetch;
  const seen = [];
  global.fetch = async (url) => { fetched++; const u = new URL(url); seen.push(u.searchParams.get('fields')); return { ok: true, status: 200, json: async () => ({ status_code: 'IN_PROGRESS', status: 'ERROR' }) }; };
  try {
    assert(await ig.getContainerStatus({ containerId: 'dryrun_abc', accessToken: 't' }) === 'FINISHED' && await th.getContainerStatus({ containerId: 'dryrun_abc', accessToken: 't' }) === 'FINISHED', 'dryrun_ のID');
    assert(fetched === 0, 'API を呼んでいます');
    assert(await ig.getContainerStatus({ containerId: '123', accessToken: 't' }) === 'IN_PROGRESS', 'Instagram は status_code');
    assert(await th.getContainerStatus({ containerId: '123', accessToken: 't' }) === 'ERROR', 'Threads は status');
    assertEq(seen, ['status_code', 'status,error_message'], '読んだ項目');
  } finally { global.fetch = orig; }
  // 救済の流れの中でも、dryrun_ のコンテナは API を呼ばない
  const { rescueStale } = lib('sns-due.js');
  const sb = staleSeed({ container_id: 'dryrun_xyz', attempts: 1 });
  global.fetch = async () => { throw new Error('通信してはいけません'); };
  try {
    const r = await rescueStale({ supabase: sb, now: NOW, deps: { tokens: { requireToken: async () => 'tok' }, notify: { notifyPublishedUnknown: async () => {} } } });
    assert(r[0].outcome === 'retry_same_container', JSON.stringify(r));
  } finally { global.fetch = orig; }
});

test('15分ごとの本体（runDue）: 救済 → 起動の順。救済で自動の再試行に戻ったものは、同じ実行で起動される', async () => {
  resetEnv({});
  const { runDue } = lib('sns-due.js');
  const sb = staleSeed({ container_id: 'c1', attempts: 1 });
  sb._db.sns_publications.push({ id: 'pub-2', post_id: 'post-1', platform: 'threads', status: 'scheduled', attempts: 0, scheduled_at: '2026-11-21T00:00:00.000Z', created_at: '2026-11-20T00:00:00.000Z', updated_at: '2026-11-20T00:00:00.000Z' });
  const started = [];
  const d = rescueDeps({ status: 'FINISHED' });
  const r = await runDue({ supabase: sb, now: NOW, deps: { ...d.deps, callInternal: async (name, payload) => { started.push(payload.publication_id); } } });
  assert(r.rescued.length === 1 && r.rescued[0].outcome === 'retry_same_container', JSON.stringify(r.rescued));
  assertEq(started.sort(), ['pub-1', 'pub-2'], '起動');
});

// ═══ 画像の作り直し ═════════════════════════════════════════════════════════
test('画像の保存先: 作り直すたびに階層（バージョン）を分ける。古い階層は、渡したもの以外を消す（階層なしの旧形式も）', async () => {
  resetEnv({});
  const images = lib('sns-images.js');
  const sb = fakeSupabase();
  const render = async (slides) => slides.map((s) => ({ index: s.index, buffer: Buffer.from('jpeg'), overflow: false, overflowParts: [] }));
  const slides = Array.from({ length: 3 }, (_, i) => ({ index: i + 1 }));
  const a = await images.renderAndUpload({ supabase: sb, postId: 'p', slides, dryRun: true, render, version: '100' });
  const b = await images.renderAndUpload({ supabase: sb, postId: 'p', slides, dryRun: false, render, version: '200' });
  assert(a.imageUrls[0].endsWith('/dryrun/p/100/slide_01.jpg') && b.imageUrls[0].endsWith('/p/200/slide_01.jpg') && !b.imageUrls[0].includes('dryrun'), JSON.stringify([a.imageUrls[0], b.imageUrls[0]]));
  assert(images.newVersion() !== undefined && /^\d+$/.test(images.newVersion()), 'バージョン');
  // 古い階層の掃除（dryRun の側）
  await sb.storage.from('instagram-carousels').upload('dryrun/p/slide_01.jpg', Buffer.from('legacy')); // 階層なし（Phase 3 の形式）
  await images.renderAndUpload({ supabase: sb, postId: 'p', slides, dryRun: true, render, version: '300' });
  const removed = await images.removeOldVersions({ supabase: sb, postId: 'p', keepVersion: '300', dryRun: true });
  const left = [...sb._files.keys()].filter((k) => k.includes('/dryrun/p/'));
  assert(removed === 4 && left.length === 3 && left.every((k) => k.includes('/300/')), `削除 ${removed} / 残り ${left}`);
  assert([...sb._files.keys()].some((k) => k.endsWith('/p/200/slide_01.jpg')), '別の保存先（dryRun でない）のものを消しています');
});

test('画像の作り直し（ジョブ）: 新しい階層に保存して ready。予約・公開中が無ければ古い階層を消す／あれば残す。失敗しても古い画像は残る', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const { runRenderJob } = lib('sns-render-job.js');
  const images = lib('sns-images.js');
  const mkPost = (over) => validPost({ gen_status: 'generating', ...over });
  const stubRender = async (slides) => slides.map((s) => ({ index: s.index, buffer: Buffer.from('jpeg'), overflow: s.index === 3, overflowParts: s.index === 3 ? ['headline'] : [] }));
  const withStub = { images: { renderAndUpload: (a) => images.renderAndUpload({ ...a, render: stubRender }), removeOldVersions: images.removeOldVersions } };

  // 予約が無い：作り直して、古い階層を消す
  let sb = fakeSupabase(); sb._db.sns_posts.push(mkPost());
  await sb.storage.from('instagram-carousels').upload('dryrun/post-1/1/slide_01.jpg', Buffer.from('old'));
  await sb.storage.from('instagram-carousels').upload('dryrun/post-1/slide_01.jpg', Buffer.from('legacy'));
  let r = await runRenderJob({ supabase: sb, postId: 'post-1', deps: withStub });
  let row = sb._db.sns_posts[0];
  assert(r.ok && row.gen_status === 'ready' && row.image_urls.length === 10 && row.image_urls.every((u) => /\/dryrun\/post-1\/\d+\/slide_\d+\.jpg$/.test(u)), JSON.stringify(row.image_urls.slice(0, 1)));
  assertEq(row.render_warnings, [{ slide: 3, parts: ['headline'] }], '警告');
  assert(r.removed === 2 && [...sb._files.keys()].every((k) => !k.includes('/post-1/1/') && !k.endsWith('/post-1/slide_01.jpg')), `古い画像が残っています: ${[...sb._files.keys()].length}`);
  // scheduled の公開がある：古い階層は消さない
  sb = fakeSupabase(); sb._db.sns_posts.push(mkPost());
  sb._db.sns_publications.push({ id: 'x', post_id: 'post-1', platform: 'instagram', status: 'scheduled' });
  await sb.storage.from('instagram-carousels').upload('dryrun/post-1/1/slide_01.jpg', Buffer.from('old'));
  r = await runRenderJob({ supabase: sb, postId: 'post-1', deps: withStub });
  assert(r.ok && r.removed === 0 && [...sb._files.keys()].some((k) => k.includes('/post-1/1/')), '予約済みの画像を消しています');
  // publishing がある
  sb = fakeSupabase(); sb._db.sns_posts.push(mkPost());
  sb._db.sns_publications.push({ id: 'x', post_id: 'post-1', platform: 'threads', status: 'publishing' });
  await sb.storage.from('instagram-carousels').upload('dryrun/post-1/1/slide_01.jpg', Buffer.from('old'));
  r = await runRenderJob({ supabase: sb, postId: 'post-1', deps: withStub });
  assert(r.removed === 0 && [...sb._files.keys()].some((k) => k.includes('/post-1/1/')), '公開中の画像を消しています');
  // 失敗：gen_status=failed、画像は元のまま
  sb = fakeSupabase(); sb._db.sns_posts.push(mkPost());
  r = (await quiet(() => runRenderJob({ supabase: sb, postId: 'post-1', deps: { images: { renderAndUpload: async () => { throw new Error('upload down'); } } } }))).value;
  row = sb._db.sns_posts[0];
  assert(!r.ok && row.gen_status === 'failed' && row.gen_error.includes('upload down') && row.image_urls.length === 10 && row.image_urls[0] === IMAGES[0], JSON.stringify(row.gen_error));
  // 取れない状態・同時実行
  for (const gen_status of ['ready', 'failed']) {
    const s = fakeSupabase(); s._db.sns_posts.push(mkPost({ gen_status }));
    const x = await runRenderJob({ supabase: s, postId: 'post-1', deps: withStub });
    assert(x.skipped && x.reason === `gen_status_${gen_status}`, `${gen_status}: ${JSON.stringify(x)}`);
  }
  assert((await runRenderJob({ supabase: fakeSupabase(), postId: 'nope', deps: withStub })).reason === 'not_found', '存在しない');
  sb = fakeSupabase(); sb._db.sns_posts.push(mkPost());
  let renders = 0;
  const counting = { images: { renderAndUpload: async (a) => { renders++; return images.renderAndUpload({ ...a, render: stubRender }); }, removeOldVersions: async () => 0 } };
  const rs = await Promise.all([runRenderJob({ supabase: sb, postId: 'post-1', deps: counting }), runRenderJob({ supabase: sb, postId: 'post-1', deps: counting })]);
  assert(renders === 1 && rs.filter((x) => x.ok).length === 1 && rs.filter((x) => x.skipped).length === 1, `作り直し ${renders} 回 / ${JSON.stringify(rs)}`);
});

test('公開の本体（runPublishJob）: force を publishOne に渡す', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { runPublishJob } = lib('sns-publish-job.js');
  const deps = { instagram: { publishCarousel: async () => ({ mediaId: 'm', permalink: 'p', containerId: 'c' }) }, tokens: { requireToken: async () => 't' }, notify: { notifyPublishFailure: async () => {} } };
  let sb = seed({ post: { status: 'approved' }, pubs: [STUCK] });
  assert((await runPublishJob({ supabase: sb, publicationId: 'pub-1', deps })).reason === 'max_attempts', 'force なしは取れないはず');
  sb = seed({ post: { status: 'approved' }, pubs: [STUCK] });
  const r = await runPublishJob({ supabase: sb, publicationId: 'pub-1', force: true, deps });
  assert(r.ok && sb._db.sns_publications[0].status === 'published', 'force なら取れるはず');
});

// ═══ まとめて承認して予約（Threads を、次の空いている日の 20:00 JST。土曜は除く）═══════════════
const slotsOf = (arr) => arr.map((d) => A().toJstIso(d));
function seedMany(ids, over = {}) {
  const sb = seed({ post: { id: ids[0], ...(over[ids[0]] || {}) } });
  for (const id of ids.slice(1)) sb._db.sns_posts.push(validPost({ id, book_title: `本${id}`, ...(over[id] || {}) }));
  return sb;
}
const thPub = (at, status = 'scheduled') => ({ platform: 'threads', status, scheduled_at: iso(at) });

test('nextFreeSlots: 20:00 JST・土曜は除く・今日の20:00を過ぎていれば明日から・予約済みの日（取り消し以外）は飛ばす', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1' });
  const { nextFreeSlots } = A();
  // 土曜 09:30 JST → 今日（土）は除き、日・月・火…。土曜（28日）も飛ばす
  let sb = seed();
  assertEq(slotsOf(await nextFreeSlots({ supabase: sb, now: NOW, count: 7 })), ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-29'].map((d) => `${d}T20:00:00+09:00`), '土曜を除く');
  // 金曜 19:00 → 今日の 20:00。次は、土曜を飛ばして日曜
  assertEq(slotsOf(await nextFreeSlots({ supabase: sb, now: new Date('2026-11-20T19:00:00+09:00'), count: 2 })), ['2026-11-20T20:00:00+09:00', '2026-11-22T20:00:00+09:00'], '今日の20時前');
  // 金曜 20:00 ちょうど以降 → 今日は過ぎている
  assertEq(slotsOf(await nextFreeSlots({ supabase: sb, now: new Date('2026-11-20T20:00:00+09:00'), count: 1 })), ['2026-11-22T20:00:00+09:00'], '20時以降');
  // 予約済み・公開中・公開済み・失敗は埋まっている。取り消しは空き。Instagram の予約は関係ない
  sb = seed({ pubs: [thPub('2026-11-22T20:00:00+09:00'), thPub('2026-11-23T20:00:00+09:00', 'published'), thPub('2026-11-24T20:00:00+09:00', 'canceled'), { platform: 'instagram', status: 'scheduled', scheduled_at: iso('2026-11-25T12:00:00+09:00') }, thPub('2026-11-26T20:00:00+09:00', 'failed')] });
  assertEq(slotsOf(await nextFreeSlots({ supabase: sb, now: NOW, count: 3 })), ['2026-11-24', '2026-11-25', '2026-11-27'].map((d) => `${d}T20:00:00+09:00`), '埋まっている日を飛ばす');
});

test('bulk_plan: 何も変更せず、承認できるものにだけ予約日時を割り当てる。作成中・画像のはみ出し・禁止語は対象外（理由つき）', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1' });
  const { deps } = adminDeps();
  const sb = seedMany(['a', 'b', 'c', 'd', 'e'], {
    b: { gen_status: 'needs_render', image_urls: [] },
    c: { render_warnings: [{ slide: 3 }] },
    d: { caption: `${validPost().caption}絶対に読んでください。` },
  });
  const before = JSON.stringify(sb._db);
  const r = await run(sb, 'bulk_plan', { post_ids: ['a', 'b', 'c', 'd', 'e'] }, { deps });
  assert(JSON.stringify(sb._db) === before, 'DB を変えてはいけません');
  const byId = Object.fromEntries(r.body.plan.map((x) => [x.post_id, x]));
  assert(byId.a.eligible && byId.a.scheduled_at === '2026-11-22T20:00:00+09:00' && byId.e.eligible && byId.e.scheduled_at === '2026-11-23T20:00:00+09:00', JSON.stringify(r.body.plan));
  assert(!byId.b.eligible && byId.b.reason.includes('作成中') && !byId.c.eligible && byId.c.reason.includes('はみ出') || byId.c.reason.includes('収まらなかった'), 'b・c');
  assert(!byId.d.eligible && byId.d.reason.includes('検証') && byId.d.scheduled_at === null, 'd');
  await assertHttp(() => run(sb, 'bulk_plan', { post_ids: [] }, { deps }), 400);
  await assertHttp(() => run(sb, 'bulk_plan', { post_ids: Array.from({ length: 11 }, (_, i) => `p${i}`) }, { deps }), 400, '10件まで');
});

test('bulk_approve_schedule: 承認して Threads だけを、1本ずつ別の日の 20:00 に予約する（Instagram は予約しない・公開は起動しない）', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1' });
  const { deps, calls } = adminDeps();
  const sb = seedMany(['a', 'b', 'c'], { b: { render_warnings: [{ slide: 2 }] } });
  const plan = (await run(sb, 'bulk_plan', { post_ids: ['a', 'b', 'c'] }, { deps })).body.plan.filter((x) => x.eligible);
  const expected = plan.map((x) => ({ post_id: x.post_id, scheduled_at: x.scheduled_at }));
  await assertHttp(() => run(sb, 'bulk_approve_schedule', { post_ids: ['a', 'c'], expected }, { deps }), 400, 'confirm');
  const r = await run(sb, 'bulk_approve_schedule', { post_ids: ['a', 'c'], confirm: true, expected }, { deps });
  assert(r.body.scheduled === 2 && r.body.failed === 0, JSON.stringify(r.body));
  const get = (id) => sb._db.sns_posts.find((p) => p.id === id);
  assert(get('a').status === 'approved' && get('c').status === 'approved' && get('b').status === 'draft', '承認');
  const pubs = sb._db.sns_publications.map((p) => [p.post_id, p.platform, p.status, A().toJstIso(new Date(p.scheduled_at))]);
  assertEq(pubs, [['a', 'threads', 'scheduled', '2026-11-22T20:00:00+09:00'], ['c', 'threads', 'scheduled', '2026-11-23T20:00:00+09:00']], '予約');
  assertEq(calls.internal, [], 'publish は起動しない（公開は、予約の時刻に定期実行が行う）');
  // もう一度（承認済みになったので対象外）→ 失敗として返る・二重の予約は作らない
  const again = await run(sb, 'bulk_approve_schedule', { post_ids: ['a'], confirm: true, expected: [] }, { deps });
  assert(again.body.scheduled === 0 && again.body.failed === 1 && sb._db.sns_publications.length === 2, JSON.stringify(again.body));
});

test('bulk_approve_schedule: 確認したときと予約日時が変わっていたら、何もせず409。予約に失敗した下書きは承認を取り消す。1件の失敗で、ほかは止めない', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1' });
  const { deps } = adminDeps();
  let sb = seedMany(['a', 'b']);
  const expected = (await run(sb, 'bulk_plan', { post_ids: ['a', 'b'] }, { deps })).body.plan.map((x) => ({ post_id: x.post_id, scheduled_at: x.scheduled_at }));
  // 確認のあとに、別の予約が入って、日がずれた
  sb._db.sns_publications.push({ id: 'x', post_id: 'other', platform: 'threads', status: 'scheduled', attempts: 0, scheduled_at: iso('2026-11-22T20:00:00+09:00') });
  await assertHttp(() => run(sb, 'bulk_approve_schedule', { post_ids: ['a', 'b'], confirm: true, expected }, { deps }), 409, '変わりました');
  assert(sb._db.sns_posts.every((p) => p.status === 'draft') && sb._db.sns_publications.length === 1, '何も変えていない');
  // 予約の保存が失敗した下書きは、承認を取り消す。ほかの下書きは続ける
  sb = seedMany(['a', 'b']);
  const exp2 = (await run(sb, 'bulk_plan', { post_ids: ['a', 'b'] }, { deps })).body.plan.map((x) => ({ post_id: x.post_id, scheduled_at: x.scheduled_at }));
  const realFrom = sb.from.bind(sb);
  sb.from = (t) => {
    const q = realFrom(t);
    if (t !== 'sns_publications') return q;
    return new Proxy(q, { get(target, prop) { if (prop === 'insert') return (row) => (row.post_id === 'a' ? { select: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'DB down' } }) }) } : target.insert(row)); return target[prop]; } });
  };
  const r = await run(sb, 'bulk_approve_schedule', { post_ids: ['a', 'b'], confirm: true, expected: exp2 }, { deps });
  const get = (id) => sb._db.sns_posts.find((p) => p.id === id);
  assert(r.body.scheduled === 1 && r.body.failed === 1 && get('a').status === 'draft' && get('b').status === 'approved', JSON.stringify(r.body.results));
  assert(r.body.results[0].ok === false && r.body.results[0].error.includes('承認を取り消しました'), r.body.results[0].error);
});

test('画像待ち（needs_render）の下書き: 承認できない・直せない（画像を作成中として扱う）。ready になれば承認できる', async () => {
  resetEnv({});
  const { deps } = adminDeps();
  const sb = seed({ post: { gen_status: 'needs_render', image_urls: [] } });
  await assertHttp(() => run(sb, 'approve', { post_id: 'post-1' }, { deps }), 409, '作成中');
  await assertHttp(() => run(sb, 'update_draft', { post_id: 'post-1', patch: { caption: lib('sns-validate.js').IG_PROFILE_LINK_TEXT.repeat(10) } }, { deps }), 409, '作成中');
  assert(sb._db.sns_posts[0].status === 'draft', '承認されていない');
  sb._db.sns_posts[0].gen_status = 'ready'; sb._db.sns_posts[0].image_urls = IMAGES;
  assert((await run(sb, 'approve', { post_id: 'post-1' }, { deps })).status === 200, 'ready になれば承認できる');
});

test('netlify.toml: sns-publish-due は15分ごと。sns-draft-weekly と send-weekly のスケジュールは変わっていない', async () => {
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  assert(/\[functions\."sns-publish-due"\]\s*\n\s*schedule = "\*\/15 \* \* \* \*"/.test(toml), 'sns-publish-due のスケジュール');
  assert(/\[functions\."sns-draft-weekly"\]\s*\n\s*schedule = "5 1 \* \* 6"/.test(toml) && /\[functions\."send-weekly"\]\s*\n\s*schedule = "0 1 \* \* 6"/.test(toml), '既存のスケジュール');
});

// ═══ DB（--db）══════════════════════════════════════════════════════════════
async function runDb(steps) {
  if (process.env.SNS_DRY_RUN !== 'true') throw new Error('--db は SNS_DRY_RUN=true が必須です。例: SNS_DRY_RUN=true node scripts/test-sns-publish.js --db');
  try {
    fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && (process.env[m[1]] === undefined || /^SUPABASE_/.test(m[1]))) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (_) { /* .env が無くても、環境変数があれば動く */ }
  require('./lib/retry-fetch').installRetryFetch();
  process.env.IG_USER_ID = process.env.IG_USER_ID || 'smoke-ig';
  process.env.THREADS_USER_ID = process.env.THREADS_USER_ID || 'smoke-th';

  const { getSupabase, BUCKET } = lib('supabase.js');
  const { runPublishJob } = lib('sns-publish-job.js');
  const { runRenderJob } = lib('sns-render-job.js');
  const { runDue } = lib('sns-due.js');
  const images = lib('sns-images.js');
  const { cleanup, listDryrunFiles } = require('./cleanup-sns-test');
  const supabase = getSupabase();
  const ok = (name, cond, detail) => steps.push({ name, ok: Boolean(cond), detail: detail || '' });
  const count = async (table) => (await supabase.from(table).select('*', { count: 'exact', head: true })).count;
  const subsBefore = await count('subscribers');
  const fakeNotify = { notifyPublishFailure: async () => {}, notifyPublishedUnknown: async () => {}, notifyForceRepublish: async () => {} };
  const tokens = { requireToken: async () => 'smoke-token' }; // app_settings には何も書かない
  const internalCalls = [];
  // 「起動」の代わり：Background Function の代わりに、公開の本体を、その場で呼ぶ
  const callInternal = async (name, payload) => {
    internalCalls.push({ name, payload });
    if (name === 'publish') await quiet(() => runPublishJob({ supabase, publicationId: payload.publication_id, force: payload.force, deps: { tokens, notify: fakeNotify } }));
    if (name === 'render') await quiet(() => runRenderJob({ supabase, postId: payload.post_id }));
  };
  const deps = { books: { fetchBookBySlug: async () => BOOK }, callInternal, notify: fakeNotify };
  const now = new Date();
  const act = (action, body, d = deps) => A().runAction(supabase, action, body, { now, deps: d });
  const expectHttp = async (f, status) => { try { await f(); return false; } catch (e) { return e.status === status; } };
  const pubsOf = async (postId) => (await supabase.from('sns_publications').select('*').eq('post_id', postId)).data || [];
  const getPost = async (id) => (await supabase.from('sns_posts').select('*').eq('id', id).maybeSingle()).data;

  try {
    const pre = await supabase.from('sns_posts').select('id').eq('is_test', true);
    ok('Supabase に接続できる（本物のURL・キー）', !pre.error, pre.error && pre.error.message);
    ok('開始前に、is_test の行が残っていない', !pre.error && (pre.data || []).length === 0);

    const v = lib('sns-validate.js').validatePlan(makePlan(), BOOK).value;
    const base = { slides: v.slides, hook: v.hook, caption: v.caption, hashtags: v.hashtags, threads_text: v.threads_text, threads_topic_tag: v.threads_topic_tag, image_urls: IMAGES, status: 'draft', origin: 'manual', gen_status: 'ready', is_test: true, book_title: BOOK.title, book_slug: 'smoke-pub' };
    const mkDraft = async (over = {}) => (await supabase.from('sns_posts').insert({ ...base, ...over }).select().maybeSingle()).data;

    // ① 未承認は拒否（行が作られない）
    const d1 = await mkDraft();
    ok('未承認の下書きは、予約・今すぐ投稿を拒否する（DBに公開の行を作らない）', (await expectHttp(() => act('schedule', { post_id: d1.id, platform: 'instagram' }), 409)) && (await expectHttp(() => act('publish_now', { post_id: d1.id, platform: 'threads', confirm: true }), 409)) && (await pubsOf(d1.id)).length === 0 && internalCalls.length === 0);

    // ② 承認 → 予約（初期値の時刻）→ 公開済みの二重を拒否
    await act('approve', { post_id: d1.id });
    ok('承認できる（status=approved）', (await getPost(d1.id)).status === 'approved');
    const s1 = await act('schedule', { post_id: d1.id, platform: 'instagram' });
    const s1row = (await pubsOf(d1.id))[0];
    ok('予約できる（初期値の時刻が入る・scheduled）', s1.body.defaulted === true && s1row.status === 'scheduled' && new Date(s1row.scheduled_at).getTime() > now.getTime() - 1000, JSON.stringify(s1.body));
    ok('同じ媒体の二重の予約は、行を増やさず更新する（unique）', (await act('schedule', { post_id: d1.id, platform: 'instagram', scheduled_at: new Date(now.getTime() + 3600000).toISOString().replace('Z', '+00:00') })) && (await pubsOf(d1.id)).length === 1);

    // ③ 今すぐ投稿（threads）→ 起動 → published（DRY RUN）
    const n1 = await act('publish_now', { post_id: d1.id, platform: 'threads', confirm: true });
    const trow = (await pubsOf(d1.id)).find((p) => p.platform === 'threads');
    ok('今すぐ投稿で、公開の本体が動いて published になる（DRY RUN。ダミーID・ダミーURL）', n1.body.started === true && trow.status === 'published' && String(trow.external_id).startsWith('dryrun_') && trow.permalink.startsWith('dryrun://') && trow.attempts === 1, JSON.stringify(trow));
    ok('公開済みの媒体は、もう一度、投稿・予約できない', (await expectHttp(() => act('publish_now', { post_id: d1.id, platform: 'threads', confirm: true }), 409)) && (await expectHttp(() => act('schedule', { post_id: d1.id, platform: 'threads' }), 409)));

    // ④ 承認済みの下書きを直す → draft に戻り、scheduled だけ取り消し（published はそのまま）
    const edit = await act('update_draft', { post_id: d1.id, patch: { caption: `${v.caption} 直しました。` } });
    const afterEdit = await pubsOf(d1.id);
    ok('承認済みの下書きを直すと draft に戻り、予約だけ取り消される（公開済みはそのまま）', edit.body.approvalRevoked && (await getPost(d1.id)).status === 'draft' && afterEdit.find((p) => p.platform === 'instagram').status === 'canceled' && afterEdit.find((p) => p.platform === 'threads').status === 'published');
    ok('取り消された予約は、承認し直して、予約し直せる', (await act('approve', { post_id: d1.id })) && (await act('schedule', { post_id: d1.id, platform: 'instagram' })).body.ok);

    // ⑤ 期限の来た予約を、15分ごとの本体が起動する（過去の時刻の予約を、DBに直接作る）
    const d2 = await mkDraft({ status: 'approved', book_slug: 'smoke-pub2' });
    const due1 = (await supabase.from('sns_publications').insert({ post_id: d2.id, platform: 'instagram', status: 'scheduled', scheduled_at: new Date(now.getTime() - 60000).toISOString() }).select().maybeSingle()).data;
    const d2draft = await mkDraft({ status: 'draft', book_slug: 'smoke-pub3' });
    const notApproved = (await supabase.from('sns_publications').insert({ post_id: d2draft.id, platform: 'instagram', status: 'scheduled', scheduled_at: new Date(now.getTime() - 60000).toISOString() }).select().maybeSingle()).data;
    const due = await runDue({ supabase, now, deps: { callInternal, tokens, notify: fakeNotify } });
    const dueRow = (await supabase.from('sns_publications').select('*').eq('id', due1.id).maybeSingle()).data;
    const naRow = (await supabase.from('sns_publications').select('*').eq('id', notApproved.id).maybeSingle()).data;
    ok('期限の来た予約が起動され、published になる', due.started.includes(due1.id) && dueRow.status === 'published');
    ok('承認していない下書きの予約は、起動されない（scheduled のまま）', !due.started.includes(notApproved.id) && naRow.status === 'scheduled');

    // ⑥ 止まったままの publishing の救済（コンテナの状態を読む。dryrun_ のIDなので API は呼ばない）
    const d3 = await mkDraft({ status: 'approved', book_slug: 'smoke-pub4' });
    const stale = (await supabase.from('sns_publications').insert({ post_id: d3.id, platform: 'instagram', status: 'publishing', attempts: 1, container_id: `dryrun_${d3.id}`, updated_at: new Date(now.getTime() - 3600000).toISOString() }).select().maybeSingle()).data;
    const rescue = await runDue({ supabase, now, deps: { callInternal, tokens, notify: fakeNotify } });
    const staleRow = (await supabase.from('sns_publications').select('*').eq('id', stale.id).maybeSingle()).data;
    ok('止まった公開（コンテナは未公開）は、再投稿せず、同じコンテナで自動の再試行になり、published になる', rescue.rescued.some((x) => x.id === stale.id && x.outcome === 'retry_same_container') && staleRow.status === 'published' && staleRow.container_id === `dryrun_${d3.id}`, JSON.stringify(rescue.rescued));

    // ⑦ 「公開済みの可能性あり」を、人が解決する
    const d4 = await mkDraft({ status: 'approved', book_slug: 'smoke-pub5' });
    const stuck = (await supabase.from('sns_publications').insert({ post_id: d4.id, platform: 'instagram', status: 'failed', attempts: 3, error_message: '公開済みの可能性あり' }).select().maybeSingle()).data;
    const phrase = A().CONFIRM_FORCE;
    ok('確認の文言なしでは、再実行（force）できない', (await expectHttp(() => act('force_republish', { publication_id: stuck.id, platform: 'instagram' }), 400)) && (await expectHttp(() => act('force_republish', { publication_id: stuck.id, platform: 'instagram', confirm_text: '確認しました' }), 400)));
    ok('自動の起動では、上限に達した失敗は取られない', !(await runDue({ supabase, now, deps: { callInternal, tokens, notify: fakeNotify } })).started.includes(stuck.id) && (await supabase.from('sns_publications').select('status').eq('id', stuck.id).maybeSingle()).data.status === 'failed');
    ok('予約し直しも、拒否される（公開済みの可能性あり）', await expectHttp(() => act('schedule', { post_id: d4.id, platform: 'instagram' }), 409));
    await act('force_republish', { publication_id: stuck.id, platform: 'instagram', confirm_text: phrase });
    ok('確認の文言が正しければ、再実行できる（force）→ published', (await supabase.from('sns_publications').select('status').eq('id', stuck.id).maybeSingle()).data.status === 'published');
    const d5 = await mkDraft({ status: 'approved', book_slug: 'smoke-pub6' });
    const stuck2 = (await supabase.from('sns_publications').insert({ post_id: d5.id, platform: 'threads', status: 'failed', attempts: 3 }).select().maybeSingle()).data;
    ok('投稿のURLが媒体に合わなければ、公開済みとして閉じられない', await expectHttp(() => act('resolve_as_published', { publication_id: stuck2.id, platform: 'threads', confirm_text: A().CONFIRM_RESOLVE, permalink: 'https://www.instagram.com/p/x/' }), 400));
    await act('resolve_as_published', { publication_id: stuck2.id, platform: 'threads', confirm_text: A().CONFIRM_RESOLVE, permalink: 'https://www.threads.com/@syudoku_official/post/ABC' });
    const closed = (await supabase.from('sns_publications').select('*').eq('id', stuck2.id).maybeSingle()).data;
    ok('公開済みとして閉じる（再投稿せず、permalink を保存）', closed.status === 'published' && closed.permalink.includes('threads.com') && closed.error_message === null && !internalCalls.some((c) => c.payload.publication_id === stuck2.id));

    // ⑧ 画像の作り直し（本物の Storage）：スライドを直す → render → 新しい階層・古い階層は消える
    const d6 = await mkDraft({ book_slug: 'smoke-pub7' });
    const first = await images.renderAndUpload({ supabase, postId: d6.id, slides: v.slides, dryRun: true });
    await supabase.from('sns_posts').update({ image_urls: first.imageUrls }).eq('id', d6.id);
    const slides = v.slides.map((s) => ({ ...s })); slides[3].headline = '直した見出し。';
    const upd = await act('update_draft', { post_id: d6.id, patch: { slides } });
    const rendered = await getPost(d6.id);
    ok('スライドを直すと、画像が作り直される（gen_status が generating → ready）', upd.body.rendering === true && rendered.gen_status === 'ready' && rendered.slides[3].headline === '直した見出し。', rendered.gen_status);
    ok('新しい階層に10枚保存され、古い階層は消える', rendered.image_urls.length === 10 && rendered.image_urls.every((u) => !first.imageUrls.includes(u)) && (await listDryrunFiles(supabase)).filter((p) => p.includes(d6.id)).length === 10, `${(await listDryrunFiles(supabase)).filter((p) => p.includes(d6.id)).length}ファイル`);
    const head = await fetch(rendered.image_urls[0], { method: 'HEAD' });
    ok('作り直した画像の公開URLを開ける（image/jpeg）', head.ok && /image\/jpeg/.test(head.headers.get('content-type') || ''), `${head.status}`);
    // 予約済みの公開が、古い画像を参照しているあいだは、古い階層を消さない
    const refPub = (await supabase.from('sns_publications').insert({ post_id: d6.id, platform: 'instagram', status: 'scheduled', scheduled_at: new Date(now.getTime() + 3600000).toISOString() }).select().maybeSingle()).data;
    const slides2 = slides.map((s) => ({ ...s })); slides2[4].headline = 'もう一度直した見出し。';
    await act('update_draft', { post_id: d6.id, patch: { slides: slides2 } });
    const afterSecond = await getPost(d6.id);
    const filesWithRef = (await listDryrunFiles(supabase)).filter((p) => p.includes(d6.id));
    ok('予約済みの公開があるあいだは、作り直しても、古い階層を消さない（20枚ある）', afterSecond.gen_status === 'ready' && filesWithRef.length === 20, `${filesWithRef.length}ファイル`);
    await supabase.from('sns_publications').delete().eq('id', refPub.id);
    const slides3 = slides2.map((s) => ({ ...s })); slides3[5].headline = '三度目に直した見出し。';
    await act('update_draft', { post_id: d6.id, patch: { slides: slides3 } });
    const filesAfterCleanup = (await listDryrunFiles(supabase)).filter((p) => p.includes(d6.id));
    ok('予約が無くなったあとの作り直しで、古い階層がまとめて消える（10枚だけ残る）', (await getPost(d6.id)).gen_status === 'ready' && filesAfterCleanup.length === 10, `${filesAfterCleanup.length}ファイル`);
  } finally {
    try {
      await supabase.from('sns_posts').delete().like('book_slug', 'smoke-pub%');
      await cleanup({ supabase, yes: true, log: () => {} });
    } catch (err) {
      ok('片付けを完了できた', false, err.message);
    }
  }

  const left = ((await supabase.from('sns_posts').select('id').eq('is_test', true)).data || []).length;
  const leftSmoke = ((await supabase.from('sns_posts').select('id').like('book_slug', 'smoke-pub%')).data || []).length;
  const files = (await listDryrunFiles(supabase)).length;
  ok('片付け後、検証用の行・画像が残っていない（公開の行は CASCADE で消える）', left === 0 && leftSmoke === 0 && files === 0, `is_test=${left} smoke=${leftSmoke} 画像=${files}`);
  ok('subscribers の件数が変わっていない', (await count('subscribers')) === subsBefore, `${subsBefore}→${await count('subscribers')}`);
  void BUCKET;
}

(async () => {
  let failed = 0;
  console.log('■ Phase 4 オフライン検証');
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
    console.log('\n■ DB の確認（SNS_DRY_RUN=true。Meta・メールには触らない。検証用の行だけを作り、最後に片付ける）');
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
      console.log(`  FAIL  DBの確認が途中で止まりました\n        → ${stopped.message}\n        ${String(stopped.stack || '').split('\n').slice(1, 3).join(' / ')}\n        （残った行は、node scripts/cleanup-sns-test.js --yes と、book_slug が smoke-pub の行の削除で片付けます）`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
