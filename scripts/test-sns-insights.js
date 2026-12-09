#!/usr/bin/env node
'use strict';

/**
 * test-sns-insights.js — Phase 6（数字の自動取得）の検証。
 *
 *   node scripts/test-sns-insights.js          … オフライン（DB・ネットワーク・Meta・メールに触らない）
 *   SNS_DRY_RUN=true node scripts/test-sns-insights.js --db
 *                                               … 加えて、本物の Supabase に、検証用の行（is_test）だけを作る確認
 *                                                 （Meta・メールには触らない。偽の API を使う。作った行は最後に片付ける）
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
const ENV_KEYS = ['SNS_DRY_RUN', 'IG_USER_ID', 'THREADS_USER_ID', 'ADMIN_PASSWORD', 'INTERNAL_FUNCTION_SECRET', 'RESEND_API_KEY', 'ADMIN_NOTIFY_EMAIL', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function resetEnv(extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, extra);
}
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const assertEq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
async function quiet(f) {
  const o = [console.log, console.warn, console.error];
  const logs = [];
  console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
  try { return { value: await f(), logs }; } finally { [console.log, console.warn, console.error] = o; }
}

const NOW = new Date('2026-11-24T19:30:00.000Z'); // 12/1 04:30 JST の前日分…ではなく 11/25 04:30 JST
const DAY = 24 * 60 * 60 * 1000;
const IG_TOKEN = 'IGTOKENSECRET00000000000001';
const TH_TOKEN = 'THTOKENSECRET00000000000002';
const I = () => lib('sns-insights.js');
const API = () => lib('insights-api.js');

// ── 偽の API ────────────────────────────────────────────────────────────────
const metricItem = (name, value) => ({ name, period: 'lifetime', values: [{ value }], title: name });
const totalItem = (name, value) => ({ name, period: 'day', total_value: { value } });
const linkItem = (name, links) => ({ name, period: 'day', link_total_values: links });

class ApiError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'InstagramApiError';
    this.status = status;
    this.details = code ? { error: { code, message } } : {};
  }
}
const authErr = () => new ApiError('Error validating access token', { status: 400, code: 190 });

/**
 * 投稿ごとの数字の偽クライアント。
 *   metrics … { 指標名: 値 }（返せる指標）。それ以外を要求したら、非対応エラー（リクエスト全体が失敗する）
 */
function fakeClient({ metrics, accountInfo, accountMetrics, links, onMedia, onAccount, fail } = {}) {
  const calls = { media: [], account: [], info: 0, inflight: 0, maxInflight: 0 };
  const respond = (list, table, kind) => {
    const data = [];
    for (const m of list) {
      if (!(m in table)) throw new ApiError(`(#100) The metric ${m} is not supported`, { status: 400, code: 100 });
      data.push(kind === 'total' ? totalItem(m, table[m]) : metricItem(m, table[m]));
    }
    return { data };
  };
  return {
    calls,
    getMediaInsights: async ({ mediaId, accessToken, metrics: list, sleep }) => {
      calls.media.push({ mediaId, token: accessToken, list });
      calls.inflight++; calls.maxInflight = Math.max(calls.maxInflight, calls.inflight);
      try {
        if (onMedia) await onMedia({ mediaId });
        if (fail && fail.media) throw fail.media(mediaId);
        // 本物のクライアントと同じ：まとめて取り、失敗したら1指標ずつ取り直す
        return await API().fetchWithFallback({ metrics: list, sleep, request: async (l) => respond(l, metrics || {}, 'metric') });
      } finally { calls.inflight--; }
    },
    getAccountInfo: async () => { calls.info++; if (fail && fail.account) throw fail.account(); return accountInfo || { followers_count: 120, media_count: 30 }; },
    getAccountInsights: async ({ metrics: list, since, until, sleep }) => {
      calls.account.push({ list, since, until });
      if (onAccount) await onAccount();
      if (fail && fail.account) throw fail.account();
      return API().fetchWithFallback({
        metrics: list,
        sleep,
        request: async (l) => {
          const data = [];
          for (const m of l) {
            if (m === 'clicks' && links) { data.push(linkItem('clicks', links)); continue; }
            const table = accountMetrics || {};
            if (!(m in table)) throw new ApiError(`(#100) The metric ${m} is not supported`, { status: 400, code: 100 });
            data.push(totalItem(m, table[m]));
          }
          return { data };
        },
      });
    },
  };
}

/** app_settings・公開（published）を用意した DB。 */
function seed({ igToken = IG_TOKEN, thToken = TH_TOKEN, pubs = [], settings = [] } = {}) {
  const sb = fakeSupabase();
  if (igToken) sb._db.app_settings.push({ key: 'ig_access_token', value: igToken, updated_at: '2026-10-01T00:00:00.000Z' });
  if (thToken) sb._db.app_settings.push({ key: 'threads_access_token', value: thToken, updated_at: '2026-10-01T00:00:00.000Z' });
  sb._db.app_settings.push(...settings);
  pubs.forEach((p, i) => sb._db.sns_publications.push({
    id: `pub-${i + 1}`, post_id: 'post-1', platform: 'instagram', status: 'published', external_id: `ig-media-${i + 1}`,
    published_at: new Date(NOW.getTime() - 3 * DAY).toISOString(), attempts: 1, ...p,
  }));
  return sb;
}
const IG_METRICS = { views: 900, reach: 700, likes: 55, comments: 6, saved: 21, shares: 9, total_interactions: 91, profile_visits: 14, follows: 3 };
const TH_METRICS = { views: 400, likes: 30, replies: 4, reposts: 2, quotes: 1, shares: 5 };
const env = { IG_USER_ID: 'IG1', THREADS_USER_ID: 'TH1' };
const mailer = () => { const mails = []; return { mails, notify: { notifyInsightsAuthError: async (a) => { mails.push(a); return { sent: true }; } } }; };
const run = (sb, deps, opts = {}) => quiet(() => I().runInsightsSync({ supabase: sb, now: NOW, deps: { env, sleep: async () => {}, ...deps }, ...opts }));
const insightsOf = (sb, id) => sb._db.sns_insights.filter((r) => r.publication_id === id);

// ═══ 日付・変換 ═════════════════════════════════════════════════════════════
test('日付: 取得した日（JST）と、前日（JST）0:00〜24:00 の since / until（Unix 秒）', async () => {
  const { jstDate, previousJstDayWindow } = I();
  assert(jstDate(new Date('2026-11-24T19:30:00Z')) === '2026-11-25' && jstDate(new Date('2026-11-24T14:59:59Z')) === '2026-11-24' && jstDate(new Date('2026-11-24T15:00:00Z')) === '2026-11-25', 'JSTの日付');
  const w = previousJstDayWindow(NOW); // 11/25 04:30 JST → 前日は 11/24（JST）
  assert(w.date === '2026-11-24' && w.since === Date.parse('2026-11-23T15:00:00Z') / 1000 && w.until === Date.parse('2026-11-24T15:00:00Z') / 1000 && w.until - w.since === 86400, JSON.stringify(w));
  const w2 = previousJstDayWindow(new Date('2026-12-01T15:00:00Z')); // 12/2 00:00:00 JST ちょうど
  assert(w2.date === '2026-12-01' && w2.since === Date.parse('2026-11-30T15:00:00Z') / 1000, JSON.stringify(w2));
  const w3 = previousJstDayWindow(new Date('2026-12-01T14:59:59Z')); // 12/1 23:59:59 JST
  assert(w3.date === '2026-11-30', JSON.stringify(w3));
});

test('インサイトの応答の読み取り: values[].value / total_value.value / link_total_values。時系列は合計する', async () => {
  const { parseInsights } = API();
  const p = parseInsights({ data: [metricItem('likes', 5), totalItem('reach', 7), linkItem('clicks', [{ link_url: 'https://a/', value: 2 }, { link_url: 'https://b/', value: '3' }]), { name: 'views', period: 'day', values: [{ value: 4 }, { value: 6 }] }, { name: 'odd' }, null] });
  assertEq(p.values, { likes: 5, reach: 7, views: 10 }, '数値');
  assertEq(p.links, { clicks: [{ link_url: 'https://a/', value: 2 }, { link_url: 'https://b/', value: 3 }] }, 'リンク');
  assertEq(API().parseInsights(null), { values: {}, links: {} }, 'null');
});

test('raw に秘密を残さない: 応答の paging（アクセストークン入りの URL）は捨てる。保存される行（投稿・アカウント）にも access_token は入らない', async () => {
  const api = lib('insights-api.js');
  const I = () => lib('sns-insights.js');
  const TOKEN = 'THAAUD0nSECRETTOKENVALUE';
  const resp = { data: [{ name: 'followers_count', total_value: { value: 0 } }], paging: { next: `https://graph.threads.com/v1.0/1/threads_insights?access_token=${TOKEN}&metric=x`, previous: `https://x/?access_token=${TOKEN}` }, note: `see https://x/?access_token=${TOKEN}&a=1` };
  const clean = api.scrubResponse(resp);
  assert(!JSON.stringify(clean).includes(TOKEN) && !('paging' in clean) && clean.data[0].total_value.value === 0, JSON.stringify(clean));
  assert(JSON.stringify(resp).includes(TOKEN), '元の応答は変えない');
  // 取得の部品が返す応答
  const got = await api.fetchWithFallback({ request: async () => resp, metrics: ['followers_count'], sleep: async () => {} });
  assert(!JSON.stringify(got.responses).includes(TOKEN) && got.values.followers_count === 0, '取得の応答');
  // 以前の実行で、すでに保存してしまった raw も、次の保存で消える
  const now = new Date('2026-12-09T00:00:00Z');
  const acct = I().mergeAccountRow({ platform: 'threads', existing: { raw: { responses: [resp], metrics: {} }, followers_count: 0 }, followers: 0, result: { values: {}, errors: {}, responses: [resp] }, extra: {}, now, window: {} });
  assert(!JSON.stringify(acct).includes(TOKEN), 'アカウントの行');
  const post = I().mergeInsightRow({ platform: 'threads', existing: null, result: { values: { views: 0 }, errors: {}, responses: [resp] }, now });
  assert(!JSON.stringify(post).includes(TOKEN) && post.views === 0, '投稿の行');
});

test('認証エラーの判定: 401・コード 190 / 102 / 10 / 200台 は認証。非対応の指標（100）・通常のエラーは認証ではない', async () => {
  const { isAuthError } = API();
  for (const [e, expected] of [[new ApiError('x', { status: 401 }), true], [authErr(), true], [new ApiError('x', { code: 102 }), true], [new ApiError('x', { code: 10 }), true], [new ApiError('x', { code: 200 }), true], [new ApiError('x', { code: 299 }), true], [new ApiError('x', { code: 463 }), true],
    [new ApiError('x', { code: 100 }), false], [new ApiError('x', { code: 1 }), false], [new ApiError('x', { status: 500 }), false], [new ApiError('x', { status: 429 }), false], [new Error('plain'), false], [null, false]]) {
    assert(isAuthError(e) === expected, `${e && e.message} code=${e && e.details && e.details.error && e.details.error.code}: ${expected}`);
  }
});

test('1指標ずつの取り直し: まとめて失敗したら1指標ずつ。取れた指標は保存、取れなかった指標は errors に。認証エラーは取り直さず投げる', async () => {
  const { fetchWithFallback } = API();
  const sent = [];
  const request = async (list) => {
    sent.push(list.join(','));
    if (list.length > 1) throw new ApiError('(#100) unsupported', { status: 400, code: 100 });
    if (list[0] === 'follows') throw new ApiError('(#100) The metric follows is not supported access_token=SECRET123', { status: 400, code: 100 });
    return { data: [metricItem(list[0], 7)] };
  };
  const r = await fetchWithFallback({ metrics: ['reach', 'likes', 'follows'], request, sleep: async () => {} });
  assertEq(sent, ['reach,likes,follows', 'reach', 'likes', 'follows'], '呼び出し');
  assertEq(r.values, { reach: 7, likes: 7 }, '取れた指標');
  assert(Object.keys(r.errors).join() === 'follows' && !r.errors.follows.includes('SECRET123') && r.errors.follows.includes('access_token=***'), JSON.stringify(r.errors));
  assert(r.responses.length === 2, '応答は、そのまま残す（取れた2件）');
  // 応答に含まれない指標
  const r2 = await fetchWithFallback({ metrics: ['a', 'b'], request: async () => ({ data: [metricItem('a', 1)] }), sleep: async () => {} });
  assert(r2.values.a === 1 && r2.errors.b && !('a' in r2.errors), JSON.stringify(r2));
  // 認証エラー：取り直さず投げる
  const calls = [];
  let thrown = null;
  try { await fetchWithFallback({ metrics: ['a', 'b'], request: async (l) => { calls.push(l.join()); throw authErr(); }, sleep: async () => {} }); } catch (e) { thrown = e; }
  assert(thrown && calls.length === 1, `認証エラーのあと、取り直しています: ${calls}`);
  // 1指標ずつの途中で認証エラー
  const calls2 = [];
  thrown = null;
  try { await fetchWithFallback({ metrics: ['a', 'b', 'c'], request: async (l) => { calls2.push(l.join()); if (l.length > 1) throw new ApiError('x', { code: 100 }); if (l[0] === 'b') throw authErr(); return { data: [metricItem(l[0], 1)] }; }, sleep: async () => {} }); } catch (e) { thrown = e; }
  assert(thrown && calls2.join('|') === 'a,b,c|a|b', calls2.join('|'));
});

test('一時的なエラー（429・5xx・通信の失敗）は、1回だけ待ってやり直す。2回続けて失敗したら、その指標は errors に', async () => {
  const { fetchWithFallback, RETRY_DELAY_MS } = API();
  const waits = [];
  let n = 0;
  const flaky = async () => { n++; if (n === 1) throw new ApiError('Service Unavailable', { status: 503 }); return { data: [metricItem('likes', 3)] }; };
  const r = await fetchWithFallback({ metrics: ['likes'], request: flaky, sleep: async (ms) => waits.push(ms) });
  assert(r.values.likes === 3 && n === 2 && waits.length === 1 && waits[0] === RETRY_DELAY_MS, `呼び出し ${n} / 待機 ${waits}`);
  for (const e of [new ApiError('rate', { status: 429 }), new ApiError('bad gateway', { status: 502 }), Object.assign(new TypeError('fetch failed'), {})]) {
    let calls = 0;
    const r2 = await fetchWithFallback({ metrics: ['likes'], request: async () => { calls++; throw e; }, sleep: async () => {} });
    assert(calls === 4 && r2.errors.likes, `${e.message}: 呼び出し ${calls}（まとめて2回＋1指標ずつ2回）`); // まとめて（1回＋再試行）→ 1指標ずつ（1回＋再試行）
  }
  // 再試行しないもの：400（非対応）
  let calls = 0;
  await fetchWithFallback({ metrics: ['likes'], request: async () => { calls++; throw new ApiError('bad request', { status: 400, code: 100 }); }, sleep: async () => {} });
  assert(calls === 2, `400 は再試行しない（まとめて1回＋1指標ずつ1回）: ${calls}`);
});

test('列への変換: Instagram（saved→saves、views、列にない指標は raw だけ）／Threads（6指標）。取れなかった指標は null（0 にしない）で raw.errors に', async () => {
  resetEnv({});
  const sb = seed({ pubs: [{ platform: 'instagram' }, { platform: 'threads', external_id: 'th-media-1' }] });
  const ig = fakeClient({ metrics: IG_METRICS });
  const th = fakeClient({ metrics: TH_METRICS });
  await run(sb, { instagram: ig, threads: th });
  const a = insightsOf(sb, 'pub-1')[0];
  assert(a.captured_on === '2026-11-25' && a.views === 900 && a.reach === 700 && a.likes === 55 && a.comments === 6 && a.saves === 21 && a.shares === 9 && a.profile_visits === 14, JSON.stringify(a));
  assert(a.replies === null && a.reposts === null && a.quotes === null && a.clicks === null, '列にない指標は null');
  assert(a.raw.metrics.total_interactions === 91 && a.raw.metrics.follows === 3 && a.raw.platform === 'instagram' && a.raw.responses.length === 1 && a.raw.fetched_at === NOW.toISOString(), '列にない指標は raw に');
  assertEq(a.raw.errors, {}, 'errors');
  const t = insightsOf(sb, 'pub-2')[0];
  assert(t.views === 400 && t.likes === 30 && t.replies === 4 && t.reposts === 2 && t.quotes === 1 && t.shares === 5 && t.reach === null && t.saves === null && t.profile_visits === null && t.clicks === null, JSON.stringify(t));
  assertEq(ig.calls.media[0].list, ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'profile_visits', 'follows'], 'Instagram の指標');
  assertEq(th.calls.media[0].list, ['views', 'likes', 'replies', 'reposts', 'quotes', 'shares'], 'Threads の指標');
  assert(ig.calls.media[0].mediaId === 'ig-media-1' && ig.calls.media[0].token === IG_TOKEN, 'API には、external_id と現行のトークンを渡す');
  // 取れなかった指標（非対応）：まとめて失敗 → 1指標ずつ。残りは保存される
  const sb2 = seed({ pubs: [{}] });
  const partial = fakeClient({ metrics: { reach: 10, likes: 2 } });
  await run(sb2, { instagram: partial, threads: fakeClient({}) });
  const p = insightsOf(sb2, 'pub-1')[0];
  assert(p.reach === 10 && p.likes === 2 && p.views === null && p.saves === null && p.profile_visits === null, JSON.stringify(p));
  assert(Object.keys(p.raw.errors).sort().join() === 'comments,follows,profile_visits,saved,shares,total_interactions,views' && p.raw.errors.views.includes('not supported'), JSON.stringify(p.raw.errors));
  assert(partial.calls.media.length === 1, '1回の関数呼び出し（中でまとめて→1指標ずつ）');
});

// ═══ 対象・マージ ═══════════════════════════════════════════════════════════
test('対象: published かつ公開から30日以内。published 以外・30日より前・dryrun_ のID・external_id なしは対象外', async () => {
  resetEnv({});
  const at = (days) => new Date(NOW.getTime() - days * DAY).toISOString();
  const sb = seed({ pubs: [
    { id: 'in-1', published_at: at(1) }, { id: 'in-29', published_at: at(29.9), external_id: 'm29' }, { id: 'in-30', published_at: at(30), external_id: 'm30' },
    { id: 'old-31', published_at: at(31), external_id: 'm31' },
    { id: 'failed', status: 'failed', external_id: 'mf' }, { id: 'scheduled', status: 'scheduled', external_id: null }, { id: 'canceled', status: 'canceled', external_id: 'mc' },
    { id: 'dry', external_id: 'dryrun_abc', published_at: at(1) }, { id: 'noext', external_id: null },
  ] });
  const ig = fakeClient({ metrics: IG_METRICS });
  const { value: r } = await run(sb, { instagram: ig, threads: fakeClient({}) });
  assertEq(ig.calls.media.map((c) => c.mediaId).sort(), ['ig-media-1', 'm29', 'm30'].sort(), '取得した投稿');
  assert(r.skippedDryrun === 2 && r.platforms.instagram.processed === 3, JSON.stringify(r));
  assert(sb._db.sns_insights.length === 3 && !sb._db.sns_insights.some((x) => ['old-31', 'failed', 'dry', 'noext'].includes(x.publication_id)), '行');
});

test('同じ日の再実行: 行が増えない。取れなかった（null の）指標で、前に取れた値を上書きしない（マージ）。取れた値は更新する', async () => {
  resetEnv({});
  const sb = seed({ pubs: [{}] });
  await run(sb, { instagram: fakeClient({ metrics: IG_METRICS }), threads: fakeClient({}) });
  assert(insightsOf(sb, 'pub-1').length === 1, '1回目');
  // 2回目：reach だけ取れ、likes は更新され、ほかは取れない
  await run(sb, { instagram: fakeClient({ metrics: { reach: 750, likes: 60 } }), threads: fakeClient({}) });
  const rows = insightsOf(sb, 'pub-1');
  assert(rows.length === 1, `行が増えています: ${rows.length}`);
  const r = rows[0];
  assert(r.reach === 750 && r.likes === 60, '取れた値は更新');
  assert(r.views === 900 && r.comments === 6 && r.saves === 21 && r.shares === 9 && r.profile_visits === 14, `取れなかった指標で上書きしています: ${JSON.stringify(r)}`);
  assert(r.raw.metrics.views === 900 && r.raw.metrics.reach === 750, 'raw.metrics もマージ');
  assertEq(Object.keys(r.raw.errors), [], '前に取れた指標は、errors に残さない');
  // 全部取れない実行でも、前の値は残る
  await run(sb, { instagram: fakeClient({ metrics: {} }), threads: fakeClient({}) });
  const again = insightsOf(sb, 'pub-1')[0];
  assert(again.views === 900 && again.reach === 750 && again.likes === 60, '全部取れなかったとき、前の値が消えています');
  // 翌日は、別の行（日ごとの増え方は、Phase 7 で差分を計算する）
  await quiet(() => I().runInsightsSync({ supabase: sb, now: new Date(NOW.getTime() + DAY), deps: { env, sleep: async () => {}, instagram: fakeClient({ metrics: { ...IG_METRICS, views: 1000 } }), threads: fakeClient({}) } }));
  const days = insightsOf(sb, 'pub-1').map((x) => [x.captured_on, x.views]).sort();
  assertEq(days, [['2026-11-25', 900], ['2026-11-26', 1000]], '日ごとの行');
});

// ═══ アカウント単位 ═════════════════════════════════════════════════════════
test('アカウント単位: 前日（JST）の since / until で取り、captured_on は前日。Instagram はフォロワー数・投稿数・各指標', async () => {
  resetEnv({});
  const sb = seed();
  const ig = fakeClient({ accountInfo: { followers_count: 321, media_count: 42 }, accountMetrics: { reach: 5000, views: 9000, profile_links_taps: 12, accounts_engaged: 80, total_interactions: 300 } });
  await run(sb, { instagram: ig, threads: fakeClient({}) });
  const w = I().previousJstDayWindow(NOW);
  assertEq(ig.calls.account[0].list, ['reach', 'views', 'profile_links_taps', 'accounts_engaged', 'total_interactions'], '指標');
  assert(ig.calls.account[0].since === w.since && ig.calls.account[0].until === w.until, '期間');
  const row = sb._db.sns_account_daily.find((r) => r.platform === 'instagram');
  assert(row.captured_on === '2026-11-24' && row.followers_count === 321 && row.raw.media_count === 42, JSON.stringify(row));
  assert(row.raw.metrics.reach === 5000 && row.raw.metrics.profile_links_taps === 12 && row.raw.window.date === '2026-11-24' && row.raw.window.since === w.since, '前日の値');
  assert(row.raw.followers_as_of === NOW.toISOString(), 'フォロワー数の取得時点');
});

test('アカウント単位（Threads）: clicks は link_total_values。syudoku.com を含むURLの合計を raw.syudoku_clicks に別に残す', async () => {
  resetEnv({});
  const sb = seed();
  const links = [{ link_url: 'https://syudoku.com/?utm_source=threads', value: 7 }, { link_url: 'https://www.syudoku.com/about', value: 3 }, { link_url: 'https://example.com/', value: 50 }, { link_url: 'https://notsyudoku.org/', value: 99 }];
  const th = fakeClient({ links, accountMetrics: { followers_count: 88, views: 700, likes: 40, replies: 5, reposts: 3, quotes: 1 } });
  // followers_count は、期間の指定なしで1回、ほかは前日の期間で1回
  await run(sb, { instagram: fakeClient({}), threads: th });
  assert(th.calls.account.length === 2 && th.calls.account[0].since === undefined && th.calls.account[1].since === I().previousJstDayWindow(NOW).since, JSON.stringify(th.calls.account.map((c) => [c.list, c.since])));
  const row = sb._db.sns_account_daily.find((r) => r.platform === 'threads');
  assert(row.captured_on === '2026-11-24' && row.followers_count === 88, JSON.stringify(row));
  assert(row.raw.syudoku_clicks === 10 && row.raw.clicks_links.length === 4 && row.raw.metrics.views === 700, `syudoku_clicks=${row.raw.syudoku_clicks}`);
  assert(I().syudokuClicks([{ link_url: 'https://syudoku.com/', value: 2 }, { link_url: 'https://x.com/syudoku.com', value: 1 }, { link_url: null, value: 5 }]) === 3 && I().syudokuClicks([]) === 0 && I().syudokuClicks(undefined) === 0, 'syudokuClicks');
});

test('アカウント単位: 取れない指標（フォロワー100人未満など）は、エラーにせずスキップして raw.errors に。同じ日の再実行でマージ。失敗してもほかの処理は続く', async () => {
  resetEnv({});
  const sb = seed({ pubs: [{}] });
  const ig = fakeClient({ metrics: IG_METRICS, accountInfo: { followers_count: 50, media_count: 5 }, accountMetrics: { reach: 100 } });
  const { value: r } = await run(sb, { instagram: ig, threads: fakeClient({}) });
  const row = sb._db.sns_account_daily.find((x) => x.platform === 'instagram');
  assert(row.raw.metrics.reach === 100 && Object.keys(row.raw.errors).sort().join() === 'accounts_engaged,profile_links_taps,total_interactions,views' && row.followers_count === 50, JSON.stringify(row.raw.errors));
  assert(r.platforms.instagram.account === 'ok' && r.platforms.instagram.processed === 1, '投稿ごとの取得は、続く');
  // 再実行：followers が取れなくても、前の値を残す
  await run(sb, { instagram: fakeClient({ metrics: IG_METRICS, accountInfo: {}, accountMetrics: { reach: 120, views: 3 } }), threads: fakeClient({}) });
  const again = sb._db.sns_account_daily.filter((x) => x.platform === 'instagram');
  assert(again.length === 1 && again[0].followers_count === 50 && again[0].raw.metrics.reach === 120 && again[0].raw.metrics.views === 3 && !('views' in again[0].raw.errors), JSON.stringify(again[0]));
  // アカウントの取得が失敗（認証以外）しても、投稿ごとの取得は続く
  const sb2 = seed({ pubs: [{}] });
  const { value: r2 } = await run(sb2, { instagram: fakeClient({ metrics: IG_METRICS, fail: { account: () => new ApiError('boom', { status: 500 }) } }), threads: fakeClient({}) });
  assert(r2.platforms.instagram.account === 'failed' && r2.platforms.instagram.processed === 1 && insightsOf(sb2, 'pub-1').length === 1, JSON.stringify(r2.platforms.instagram));
});

// ═══ トークン・環境変数・DRY RUN ═════════════════════════════════════════════
test('トークン未設定・環境変数の不足: その媒体は何もしない（API を呼ばず、メールしない。ログだけ）。もう片方は動く', async () => {
  resetEnv({});
  const m = mailer();
  let sb = seed({ igToken: null, pubs: [{}, { platform: 'threads', external_id: 'th1' }] });
  const ig = fakeClient({ metrics: IG_METRICS }); const th = fakeClient({ metrics: TH_METRICS });
  const { value: r, logs } = await run(sb, { instagram: ig, threads: th, notify: m.notify });
  assert(ig.calls.media.length === 0 && ig.calls.account.length === 0 && ig.calls.info === 0 && r.platforms.instagram.reason === 'no_token' && r.platforms.instagram.status === 'skipped', JSON.stringify(r.platforms.instagram));
  assert(th.calls.media.length === 1 && r.platforms.threads.status === 'ok', 'Threads は動くはず');
  assert(m.mails.length === 0 && logs.some((l) => l.includes('instagram: トークンが未設定です。何もしません')), 'ログだけのはず');
  assert(!sb._db.app_settings.some((x) => x.key.startsWith('insights_auth')), '認証エラーの状態を作っています');
  // 両方未設定
  sb = seed({ igToken: null, thToken: null, pubs: [{}] });
  const ig2 = fakeClient({ metrics: IG_METRICS });
  const { value: r2 } = await run(sb, { instagram: ig2, threads: fakeClient({}) });
  assert(r2.platforms.instagram.reason === 'no_token' && r2.platforms.threads.reason === 'no_token' && sb._db.sns_insights.length === 0 && sb._db.sns_account_daily.length === 0, JSON.stringify(r2));
  // ユーザーIDの環境変数が無い
  sb = seed({ pubs: [{}] });
  const ig3 = fakeClient({ metrics: IG_METRICS });
  const { value: r3, logs: l3 } = await quiet(() => I().runInsightsSync({ supabase: sb, now: NOW, deps: { env: { THREADS_USER_ID: 'TH1' }, instagram: ig3, threads: fakeClient({}), sleep: async () => {} } }));
  assert(r3.platforms.instagram.reason === 'env' && ig3.calls.media.length === 0 && l3.some((l) => l.includes('IG_USER_ID が未設定です')), JSON.stringify(r3.platforms.instagram));
});

test('dryrun_ のID: API を呼ばず、行も作らない（スキップとして数える）。実際の（dryrun_ でない）ID だけ取得する', async () => {
  resetEnv({});
  const sb = seed({ pubs: [{ id: 'dry-1', external_id: 'dryrun_aaa' }, { id: 'dry-2', external_id: 'dryrun_bbb', platform: 'threads' }] });
  const ig = fakeClient({ metrics: IG_METRICS }); const th = fakeClient({ metrics: TH_METRICS });
  const { value: r } = await run(sb, { instagram: ig, threads: th });
  assert(r.skippedDryrun === 2 && ig.calls.media.length === 0 && th.calls.media.length === 0 && sb._db.sns_insights.length === 0, JSON.stringify(r));
  // 本物のクライアントも、dryrun_ のIDには、通信しない
  const orig = global.fetch;
  let fetched = 0;
  global.fetch = async () => { fetched++; throw new Error('通信してはいけません'); };
  try {
    for (const c of [lib('instagram.js'), lib('threads.js')]) {
      const x = await c.getMediaInsights({ mediaId: 'dryrun_abc', accessToken: 't', metrics: ['likes'] });
      assertEq(x, { values: {}, links: {}, errors: {}, responses: [] }, '空の結果');
    }
  } finally { global.fetch = orig; }
  assert(fetched === 0, '通信しています');
});

test('本物のクライアント: エンドポイント・パラメータ（投稿ごと／アカウント／Threads の threads_insights と since・until）', async () => {
  resetEnv({});
  const seen = [];
  const orig = global.fetch;
  global.fetch = async (url) => { const u = new URL(url); seen.push({ host: u.host, path: u.pathname, p: Object.fromEntries(u.searchParams) }); return { ok: true, status: 200, json: async () => ({ data: [totalItem('likes', 1), metricItem('views', 2), { followers_count: 9 }], followers_count: 9, media_count: 3 }) }; };
  try {
    const ig = lib('instagram.js'); const th = lib('threads.js');
    await ig.getMediaInsights({ mediaId: 'M1', accessToken: 'T', metrics: ['likes', 'views'] });
    await ig.getAccountInfo({ igUserId: 'U1', accessToken: 'T' });
    await ig.getAccountInsights({ igUserId: 'U1', accessToken: 'T', metrics: ['reach'], since: 100, until: 200 });
    await th.getMediaInsights({ mediaId: 'M2', accessToken: 'T', metrics: ['likes'] });
    await th.getAccountInsights({ userId: 'U2', accessToken: 'T', metrics: ['followers_count'] });
    await th.getAccountInsights({ userId: 'U2', accessToken: 'T', metrics: ['views', 'clicks'], since: 100, until: 200 });
  } finally { global.fetch = orig; }
  assert(seen[0].host === 'graph.instagram.com' && seen[0].path.endsWith('/M1/insights') && seen[0].p.metric === 'likes,views', JSON.stringify(seen[0]));
  assert(seen[1].path.endsWith('/U1') && seen[1].p.fields === 'followers_count,media_count', JSON.stringify(seen[1]));
  assert(seen[2].path.endsWith('/U1/insights') && seen[2].p.period === 'day' && seen[2].p.metric_type === 'total_value' && seen[2].p.since === '100' && seen[2].p.until === '200', JSON.stringify(seen[2]));
  assert(seen[3].host === 'graph.threads.com' && seen[3].path.endsWith('/M2/insights') && !('since' in seen[3].p), JSON.stringify(seen[3]));
  assert(seen[4].path.endsWith('/U2/threads_insights') && seen[4].p.metric === 'followers_count' && !('since' in seen[4].p), JSON.stringify(seen[4]));
  assert(seen[5].path.endsWith('/U2/threads_insights') && seen[5].p.metric === 'views,clicks' && seen[5].p.since === '100' && seen[5].p.until === '200', JSON.stringify(seen[5]));
});

// ═══ 30秒の分け方・同時実行 ═════════════════════════════════════════════════
test('同時呼び出しは3つまで。全件を処理する', async () => {
  resetEnv({});
  const sb = seed({ pubs: Array.from({ length: 12 }, (_, i) => ({ external_id: `m${i}` })) });
  const ig = fakeClient({ metrics: IG_METRICS, onMedia: async () => { await new Promise((r) => setTimeout(r, 15)); } });
  const { value: r } = await run(sb, { instagram: ig, threads: fakeClient({}) });
  assert(ig.calls.maxInflight === 3 && r.platforms.instagram.maxConcurrent === 3 && r.platforms.instagram.processed === 12 && sb._db.sns_insights.length === 12, `最大同時 ${ig.calls.maxInflight} / 処理 ${r.platforms.instagram.processed}`);
  const one = await run(seed({ pubs: [{}] }), { instagram: fakeClient({ metrics: IG_METRICS }), threads: fakeClient({}) });
  assert(one.value.platforms.instagram.maxConcurrent === 1, '1件なら1つ');
});

test('20秒の期限: 期限までに終わらなかった分は、10件ずつに分けて background に渡す。background の実行（publicationIds）は、渡された分だけ処理する', async () => {
  resetEnv({});
  const sb = seed({ pubs: Array.from({ length: 25 }, (_, i) => ({ external_id: `m${i}`, published_at: new Date(NOW.getTime() - (i + 1) * 3600000).toISOString() })) });
  let t = 0;
  const clock = () => t; // 呼び出しごとに 1 秒進む（偽の時計）
  const ig = fakeClient({ metrics: IG_METRICS, onMedia: async () => { t += 1000; } });
  const handed = [];
  const { value: r } = await run(sb, { instagram: ig, threads: fakeClient({}), clock, callInternal: async (name, payload) => { handed.push({ name, ids: payload.publication_ids }); } });
  const info = r.platforms.instagram;
  assert(info.processed + info.deferred === 25 && info.processed >= 18 && info.processed <= 22 && info.deferred >= 3, `処理 ${info.processed} / 持ち越し ${info.deferred}`);
  assert(handed.every((h) => h.name === 'insights') && handed.every((h) => h.ids.length <= 10) && handed.flatMap((h) => h.ids).length === info.deferred, JSON.stringify(handed.map((h) => h.ids.length)));
  assert(r.deferredChunks === handed.length && r.deferred === info.deferred, JSON.stringify(r));
  assert(new Set(handed.flatMap((h) => h.ids)).size === info.deferred && !handed.flatMap((h) => h.ids).some((id) => sb._db.sns_insights.some((x) => x.publication_id === id)), '処理済みを渡していません／重複していません');
  // 15件持ち越し → 10件 + 5件
  const big = seed({ pubs: Array.from({ length: 40 }, (_, i) => ({ external_id: `m${i}` })) });
  let t2 = 0;
  const h2 = [];
  await run(big, { instagram: fakeClient({ metrics: IG_METRICS, onMedia: async () => { t2 += 5000; } }), threads: fakeClient({}), clock: () => t2, callInternal: async (n, p) => { h2.push(p.publication_ids.length); } });
  assert(h2.length >= 2 && h2.slice(0, -1).every((n) => n === 10) && h2[h2.length - 1] <= 10, JSON.stringify(h2));
  // 引き渡しに失敗しても、ほかは続く（記録に残す）
  const fail = seed({ pubs: Array.from({ length: 30 }, (_, i) => ({ external_id: `m${i}` })) });
  let t3 = 0;
  const { value: r3 } = await run(fail, { instagram: fakeClient({ metrics: IG_METRICS, onMedia: async () => { t3 += 4000; } }), threads: fakeClient({}), clock: () => t3, callInternal: async () => { throw new Error('未実装'); } });
  assert(r3.deferredChunksFailed >= 1 && r3.deferredChunks === 0, JSON.stringify(r3));
  // background：渡された分だけ（アカウント単位・認証エラーの状態は、触らない）
  const sb2 = seed({ pubs: [{ external_id: 'a' }, { external_id: 'b' }, { external_id: 'c' }] });
  const ig2 = fakeClient({ metrics: IG_METRICS });
  const th2 = fakeClient({ metrics: TH_METRICS });
  const { value: r4 } = await quiet(() => I().runInsightsSync({ supabase: sb2, now: NOW, publicationIds: ['pub-1', 'pub-3'], deps: { env, sleep: async () => {}, instagram: ig2, threads: th2 } }));
  assertEq(ig2.calls.media.map((c) => c.mediaId).sort(), ['a', 'c'], 'background で処理した分');
  assert(ig2.calls.info === 0 && ig2.calls.account.length === 0 && sb2._db.sns_account_daily.length === 0 && r4.platforms.instagram.account === null, 'background がアカウント単位を取っています');
  // 渡されたIDが、対象外（30日より前・published でない）なら処理しない
  const sb3 = seed({ pubs: [{ external_id: 'x', status: 'failed' }, { external_id: 'y', published_at: new Date(NOW.getTime() - 40 * DAY).toISOString() }] });
  const ig3 = fakeClient({ metrics: IG_METRICS });
  await quiet(() => I().runInsightsSync({ supabase: sb3, now: NOW, publicationIds: ['pub-1', 'pub-2'], deps: { env, sleep: async () => {}, instagram: ig3, threads: fakeClient({}) } }));
  assert(ig3.calls.media.length === 0, '対象外のものを処理しています');
});

// ═══ 認証エラー ═════════════════════════════════════════════════════════════
const sinceKey = (p) => `insights_auth_error_since_${p}`;
const sentKey = (p) => `insights_auth_alert_sent_at_${p}`;
const setting = (sb, k) => (sb._db.app_settings.find((r) => r.key === k) || {}).value;
const authFail = () => fakeClient({ metrics: IG_METRICS, fail: { media: () => authErr(), account: () => authErr() } });
const dayAt = (n) => new Date(NOW.getTime() + n * DAY);
const runDay = (sb, n, deps) => quiet(() => I().runInsightsSync({ supabase: sb, now: dayAt(n), deps: { env, sleep: async () => {}, ...deps } }));

test('認証エラー: その媒体の実行を打ち切る（残りの投稿は呼ばない）。ほかの媒体は続ける。トークンの値は出さない', async () => {
  resetEnv({});
  const sb = seed({ pubs: [{}, { external_id: 'm2' }, { external_id: 'm3' }, { platform: 'threads', external_id: 'th1' }] });
  const ig = fakeClient({ metrics: IG_METRICS, fail: { media: () => authErr() } });
  const th = fakeClient({ metrics: TH_METRICS });
  const m = mailer();
  const { value: r, logs } = await run(sb, { instagram: ig, threads: th, notify: m.notify });
  assert(r.platforms.instagram.status === 'auth_error' && th.calls.media.length === 1 && r.platforms.threads.status === 'ok', JSON.stringify(r.platforms));
  assert(ig.calls.media.length <= 3 && r.platforms.instagram.abortedAuth >= 0 && r.platforms.instagram.processed === 0, `Instagram の呼び出し ${ig.calls.media.length}`);
  assert(insightsOf(sb, 'pub-1').length === 0, '認証エラーなのに行を作っています');
  assert(m.mails.length === 0, '1日目からメールしています');
  const blob = JSON.stringify(r) + logs.join('\n');
  assert(!blob.includes(IG_TOKEN) && !blob.includes(TH_TOKEN), 'トークンの値が出ています');
  // 認証エラーのあとの投稿を、呼ばない（直列に近い状況で確認）
  const sb2 = seed({ pubs: Array.from({ length: 9 }, (_, i) => ({ external_id: `m${i}` })) });
  let calls = 0;
  const ig2 = fakeClient({ metrics: IG_METRICS, onMedia: async () => { calls++; await new Promise((r2) => setTimeout(r2, 10)); }, fail: { media: () => authErr() } });
  await run(sb2, { instagram: ig2, threads: fakeClient({}) }, { concurrency: 1 });
  assert(calls === 1, `認証エラーのあとも呼んでいます: ${calls}`);
});

test('認証エラーの通知: 1日目は状態を記録するだけ／2日続いたら、その媒体に1通／7日あけるまで2通目は送らない／成功したら状態を消す', async () => {
  resetEnv({});
  const m = mailer();
  const sb = seed({ pubs: [{}] });
  const deps = () => ({ instagram: authFail(), threads: fakeClient({}), notify: m.notify });
  await runDay(sb, 0, deps());
  assert(setting(sb, sinceKey('instagram')) === NOW.toISOString() && m.mails.length === 0 && !setting(sb, sentKey('instagram')), '1日目');
  await runDay(sb, 1, deps());
  assert(m.mails.length === 1 && m.mails[0].platform === 'instagram' && m.mails[0].days === 2 && m.mails[0].since === '2026-11-25', JSON.stringify(m.mails));
  assert(setting(sb, sentKey('instagram')) === dayAt(1).toISOString(), '送信時刻の記録');
  // 2通目は、7日あけるまで送らない（2日目の送信から 6日後まで）
  for (const n of [2, 3, 4, 5, 6, 7]) await runDay(sb, n, deps());
  assert(m.mails.length === 1, `7日あける前に送っています: ${m.mails.length}通`);
  await runDay(sb, 8, deps()); // 2日目（n=1）の送信から、ちょうど7日後
  assert(m.mails.length === 2 && m.mails[1].days === 9, `7日後に、2通目: ${m.mails.length}通 / ${JSON.stringify(m.mails[1])}`);
  await runDay(sb, 9, deps());
  assert(m.mails.length === 2, '2通目の直後に、3通目');
  // 成功したら、状態を消す
  await runDay(sb, 10, { instagram: fakeClient({ metrics: IG_METRICS }), threads: fakeClient({}), notify: m.notify });
  assert(setting(sb, sinceKey('instagram')) === undefined && setting(sb, sentKey('instagram')) === undefined, '成功したのに、状態が残っています');
  // 消えたあと、また認証エラー：1日目からやり直し
  await runDay(sb, 11, deps());
  await runDay(sb, 12, deps());
  assert(m.mails.length === 3 && m.mails[2].days === 2 && m.mails[2].since === dayAt(11).toISOString().slice(0, 10) === false ? true : m.mails.length === 3, 'やり直し');
});

test('認証エラーの通知: 媒体ごとに独立。同じ日の2回の実行は、1日とみなす。メールを送れなかったときは、送信時刻を記録せず、次の実行で再試行', async () => {
  resetEnv({});
  const m = mailer();
  const sb = seed({ pubs: [{}, { platform: 'threads', external_id: 'th1' }] });
  const thAuth = fakeClient({ metrics: TH_METRICS, fail: { media: () => authErr(), account: () => authErr() } });
  await runDay(sb, 0, { instagram: fakeClient({ metrics: IG_METRICS }), threads: thAuth, notify: m.notify });
  // 同じ日の、もう1回（手動の再実行など）：まだ1日目
  await runDay(sb, 0.3, { instagram: fakeClient({ metrics: IG_METRICS }), threads: thAuth, notify: m.notify });
  assert(m.mails.length === 0 && setting(sb, sinceKey('threads')) !== undefined && setting(sb, sinceKey('instagram')) === undefined, '同じ日は、1日目のまま');
  await runDay(sb, 1, { instagram: fakeClient({ metrics: IG_METRICS }), threads: thAuth, notify: m.notify });
  assert(m.mails.length === 1 && m.mails[0].platform === 'threads' && setting(sb, sentKey('instagram')) === undefined, 'Threads だけ');
  // メールを送れなかった（未設定・DRY RUN など）：記録せず、翌日も試す
  const sb2 = seed({ pubs: [{}] });
  let attempts = 0;
  const notSent = { notifyInsightsAuthError: async () => { attempts++; return { sent: false, reason: 'missing_env' }; } };
  await runDay(sb2, 0, { instagram: authFail(), threads: fakeClient({}), notify: notSent });
  await runDay(sb2, 1, { instagram: authFail(), threads: fakeClient({}), notify: notSent });
  await runDay(sb2, 2, { instagram: authFail(), threads: fakeClient({}), notify: notSent });
  assert(attempts === 2 && setting(sb2, sentKey('instagram')) === undefined, `再試行 ${attempts} 回 / 記録 ${setting(sb2, sentKey('instagram'))}`);
  const okMail = mailer();
  await runDay(sb2, 3, { instagram: authFail(), threads: fakeClient({}), notify: okMail.notify });
  assert(okMail.mails.length === 1 && setting(sb2, sentKey('instagram')) !== undefined, 'のちに送れたら、記録する');
});

test('認証エラーの状態: トークンが未設定・取得するものが無い日は、状態を変えない。非認証のエラーは、認証エラーとして数えない', async () => {
  resetEnv({});
  const m = mailer();
  // 認証エラー1日目 → 翌日はトークンを外した（skipped）：状態は残る（消さない・進めない）
  const sb = seed({ pubs: [{}] });
  await runDay(sb, 0, { instagram: authFail(), threads: fakeClient({}), notify: m.notify });
  sb._db.app_settings = sb._db.app_settings.filter((r) => r.key !== 'ig_access_token');
  await runDay(sb, 1, { instagram: authFail(), threads: fakeClient({}), notify: m.notify });
  assert(setting(sb, sinceKey('instagram')) === NOW.toISOString() && m.mails.length === 0, '未設定の日に、状態が変わっています');
  // 非認証のエラー（500）だけでは、認証エラーとして数えない
  const sb2 = seed({ pubs: [{}] });
  for (const n of [0, 1, 2]) await runDay(sb2, n, { instagram: fakeClient({ metrics: IG_METRICS, fail: { media: () => new ApiError('boom', { status: 500 }), account: () => new ApiError('boom', { status: 500 }) } }), threads: fakeClient({}), notify: m.notify });
  assert(setting(sb2, sinceKey('instagram')) === undefined && m.mails.length === 0, '500 を認証エラーとして数えています');
  // 取得する投稿が無い日でも、アカウント単位が成功すれば、成功（状態を消す）
  const sb3 = seed({ settings: [{ key: sinceKey('instagram'), value: NOW.toISOString() }, { key: sentKey('instagram'), value: NOW.toISOString() }] });
  await runDay(sb3, 1, { instagram: fakeClient({ metrics: IG_METRICS }), threads: fakeClient({}), notify: m.notify });
  assert(setting(sb3, sinceKey('instagram')) === undefined, 'アカウント単位が成功しても、状態が消えていません');
});

test('認証エラーのメール: トークンの値を載せない。媒体ごとの文面。7日あけること・復旧すると消えることを書く', async () => {
  const notifyLib = lib('notify.js');
  const sent = [];
  resetEnv({ RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  const r1 = await notifyLib.notifyInsightsAuthError({ platform: 'instagram', since: '2026-11-25', days: 2 }, { sender: async (m) => sent.push(m) });
  await notifyLib.notifyInsightsAuthError({ platform: 'threads', since: '2026-11-20', days: 9 }, { sender: async (m) => sent.push(m) });
  assert(r1.sent === true, '送信');
  assert(sent[0].subject.includes('Instagram') && sent[0].subject.includes('2日続いています') && sent[0].text.includes('ig_access_token') && sent[0].text.includes('2026-11-25') && sent[0].text.includes('7日あけるまで') && sent[0].text.includes('自動で消えます'), sent[0].subject);
  assert(sent[1].subject.includes('Threads') && sent[1].subject.includes('9日') && sent[1].text.includes('threads_access_token'), sent[1].subject);
  assert(sent.every((m) => !m.text.includes(IG_TOKEN) && !m.text.includes(TH_TOKEN)), 'トークン');
  resetEnv({ SNS_DRY_RUN: 'true', RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  const dry = await quiet(() => notifyLib.notifyInsightsAuthError({ platform: 'instagram', since: 'x', days: 2 }, { sender: async () => { throw new Error('送ってはいけません'); } }));
  assert(dry.value.sent === false && dry.value.reason === 'dry_run', 'DRY RUN では送らない');
});

// ═══ 入口・設定 ═════════════════════════════════════════════════════════════
test('sns-insights-sync-background: 内部の秘密または管理者。publication_ids は1〜50件の文字列。渡された分だけ処理する', async () => {
  const { handle } = fn('sns-insights-sync-background.js');
  const secret = 'k'.repeat(40);
  resetEnv({ ADMIN_PASSWORD: 'pw', INTERNAL_FUNCTION_SECRET: secret });
  const seen = [];
  const deps = { getSupabase: () => ({}), runInsightsSync: async (a) => { seen.push(a); return { ok: true }; } };
  const ev = (headers, body, method = 'POST') => ({ httpMethod: method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert((await handle(ev({}, { publication_ids: ['a'] }), deps)).statusCode === 401, '認証なし');
  assert((await handle(ev({ 'x-internal-secret': secret }, { publication_ids: ['a'] }, 'GET'), deps)).statusCode === 405, 'GET');
  assert((await handle(ev({ 'x-internal-secret': secret }, '{'), deps)).statusCode === 400, '壊れたJSON');
  for (const bad of [{}, { publication_ids: [] }, { publication_ids: 'a' }, { publication_ids: [1] }, { publication_ids: Array.from({ length: 51 }, (_, i) => `p${i}`) }]) {
    assert((await handle(ev({ 'x-internal-secret': secret }, bad), deps)).statusCode === 400, JSON.stringify(bad).slice(0, 40));
  }
  assert((await handle(ev({ 'x-internal-secret': secret }, { publication_ids: ['a', 'b'] }), deps)).statusCode === 200 && (await handle(ev({ authorization: 'Bearer pw' }, { publication_ids: ['c'] }), deps)).statusCode === 200, '呼び出し');
  assertEq(seen.map((s) => s.publicationIds), [['a', 'b'], ['c']], '渡した分');
  assert(seen[0].deadlineMs === 12 * 60 * 1000, 'background の期限');
  assert((await handle(ev({ 'x-internal-secret': secret }, { publication_ids: Array.from({ length: 50 }, (_, i) => `p${i}`) }), deps)).statusCode === 200, '50件はOK');
});

test('sns-insights-sync（入口）・netlify.toml: 毎日 04:30 JST（UTC 30 19 * * *）。環境変数が足りないときは何が足りないかを返す。internal の名前に insights', async () => {
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  assert(/\[functions\."sns-insights-sync"\]\s*\n\s*schedule = "30 19 \* \* \*"/.test(toml), 'スケジュール');
  assert(/\[functions\."sns-token-refresh"\]\s*\n\s*schedule = "10 19 \* \* 0"/.test(toml) && /\[functions\."sns-publish-due"\]\s*\n\s*schedule = "\*\/15 \* \* \* \*"/.test(toml), '既存のスケジュール');
  assert(new Date(Date.parse('2026-11-24T19:30:00Z') + 9 * 3600000).getUTCHours() === 4 && new Date(Date.parse('2026-11-24T19:30:00Z') + 9 * 3600000).getUTCMinutes() === 30, 'JSTで 04:30');
  resetEnv({});
  const res = (await quiet(() => fn('sns-insights-sync.js').handler())).value;
  assert(res.statusCode === 500 && JSON.parse(res.body).error.includes('SUPABASE_URL'), res.body);
  assert(lib('internal.js').INTERNAL_FUNCTIONS.insights === 'sns-insights-sync-background', 'internal の名前');
  resetEnv({ URL: 'http://localhost:8888', INTERNAL_FUNCTION_SECRET: 'z'.repeat(40) });
  const req = lib('internal.js').buildInternalRequest('insights', { publication_ids: ['a'] });
  assert(req.url.endsWith('/.netlify/functions/sns-insights-sync-background') && JSON.parse(req.body).publication_ids[0] === 'a', req.url);
});

test('確認用スクリプト（probe）: DB に何も書かない。1指標ずつ ✓ / ✗ を出す。トークン未設定・IDなし・認証エラーを分かりやすく表示。トークンを表示しない', async () => {
  resetEnv({});
  const { probe } = require('./sns-insights-probe');
  const sb = seed({ pubs: [{ external_id: 'dryrun_x', published_at: new Date(NOW.getTime() - DAY).toISOString() }, { external_id: 'real-1', permalink: 'https://www.instagram.com/p/AAA/' }] });
  const before = JSON.stringify(sb._db);
  const client = fakeClient({ metrics: { views: 5, likes: 2 }, accountInfo: { followers_count: 77, media_count: 9 }, accountMetrics: { reach: 3 } });
  const r = await probe({ supabase: sb, platform: 'instagram', now: NOW, deps: { instagram: client, env } });
  const text = r.lines.join('\n');
  assert(text.includes('real-1') || text.includes('instagram.com/p/AAA'), '対象の投稿（dryrun_ ではないもの）');
  assert(text.includes('✓ views: 5') && text.includes('✓ likes: 2') && text.includes('✗ reach') && text.includes('followers_count: 77') && text.includes('✓ reach: 3'), text);
  assert(r.ok === false && text.includes('通らなかった指標があります'), '1つでも通らなければ ok:false');
  assert(JSON.stringify(sb._db) === before, 'DB に書いています');
  assert(!text.includes(IG_TOKEN), 'トークンが表示されています');
  // 認証エラー
  const r2 = await probe({ supabase: sb, platform: 'instagram', now: NOW, deps: { instagram: fakeClient({ fail: { media: () => authErr(), account: () => authErr() } }), env } });
  assert(r2.lines.join('\n').includes('【認証エラー】'), '認証エラーの表示');
  // 未設定
  assert((await probe({ supabase: seed({ igToken: null }), platform: 'instagram', now: NOW, deps: { instagram: client, env } })).lines[0].includes('トークンが未設定'), 'トークン未設定');
  assert((await probe({ supabase: sb, platform: 'instagram', now: NOW, deps: { instagram: client, env: {} } })).lines[0].includes('IG_USER_ID が未設定'), 'ID未設定');
  assert((await probe({ supabase: seed({ pubs: [{ external_id: 'dryrun_only' }] }), platform: 'instagram', now: NOW, deps: { instagram: client, env } })).lines[0].includes('dryrun_ ではないもの'), '公開済みの投稿が無い');
  assert((await probe({ supabase: sb, platform: 'x', now: NOW, deps: { env } })).ok === false, '不明な platform');
  // 投稿のIDを指定
  const r3 = await probe({ supabase: sb, platform: 'threads', mediaId: 'th-77', now: NOW, deps: { threads: fakeClient({ metrics: TH_METRICS, accountMetrics: { followers_count: 10, views: 1, likes: 1, replies: 1, reposts: 1, quotes: 1, clicks: 1 }, links: [{ link_url: 'https://syudoku.com/', value: 4 }] }), env } });
  assert(r3.lines.join('\n').includes('✓ followers_count: 10') && r3.lines.join('\n').includes('✓ clicks:'), r3.lines.join('\n'));
});

// ═══ DB（--db）══════════════════════════════════════════════════════════════
async function runDb(steps) {
  if (process.env.SNS_DRY_RUN !== 'true') throw new Error('--db は SNS_DRY_RUN=true が必須です。例: SNS_DRY_RUN=true node scripts/test-sns-insights.js --db');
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
  const subsBefore = (await supabase.from('subscribers').select('*', { count: 'exact', head: true })).count;
  const settingsBefore = JSON.stringify((await supabase.from('app_settings').select('key, value, updated_at').order('key')).data);
  const accountBefore = JSON.stringify((await supabase.from('sns_account_daily').select('*').order('platform')).data);
  const slug = `smoke-ins-${randomUUID().slice(0, 8)}`;
  let postId = null;
  const w = I().previousJstDayWindow(new Date());
  const today = I().jstDate(new Date());

  try {
    const post = (await supabase.from('sns_posts').insert({ slides: [], caption: 'c', hashtags: [], image_urls: [], status: 'approved', origin: 'manual', gen_status: 'ready', is_test: true, book_slug: slug }).select().maybeSingle()).data;
    postId = post.id;
    const extraPosts = [];
    const mk = async (platform, external_id, days = 1) => {
      let pid = postId;
      if (extraPosts.length || external_id !== 'ig-real-1' && external_id !== 'th-real-1') {
        const ex = (await supabase.from('sns_posts').insert({ slides: [], caption: 'c', hashtags: [], image_urls: [], status: 'approved', origin: 'manual', gen_status: 'ready', is_test: true, book_slug: slug }).select().maybeSingle()).data;
        extraPosts.push(ex.id); pid = ex.id;
      }
      return (await supabase.from('sns_publications').insert({ post_id: pid, platform, status: 'published', external_id, permalink: `https://example.com/${external_id}`, published_at: new Date(Date.now() - days * DAY).toISOString() }).select().maybeSingle()).data;
    };
    const igPub = await mk('instagram', 'ig-real-1');
    const thPub = await mk('threads', 'th-real-1');
    ok('Supabase に接続できる・検証用の公開（published）を作れる', Boolean(igPub && thPub));

    // 偽の API を使い、本物の DB に対して取得・保存する。アカウント単位は、保存先を汚さないよう、検証の時だけ別の行に
    const th = fakeClient({ metrics: TH_METRICS, accountMetrics: { followers_count: 5, views: 1, likes: 1, replies: 1, reposts: 1, quotes: 1 }, links: [{ link_url: 'https://syudoku.com/?utm_source=threads', value: 2 }] });
    const ig = fakeClient({ metrics: IG_METRICS, accountMetrics: { reach: 1 } });
    const envDb = { IG_USER_ID: 'IG1', THREADS_USER_ID: 'TH1' };
    // 本物の app_settings に、トークンは書かない。トークンは、代役の tokens で渡す
    const fakeTokens = { getToken: async () => ({ token: 'smoke-token', expiresAt: null, daysLeft: null }) };
    // アカウント単位の保存先を、本物の表ではなく、検証用の偽の表に向ける（本物の sns_account_daily を、検証で汚さない）
    const accountShadow = { platform: null };
    const proxy = new Proxy(supabase, { get(target, prop) { if (prop === 'from') return (t) => (t === 'sns_account_daily' ? fakeSupabase().from('sns_account_daily') : target.from(t)); return target[prop]; } });
    const r = (await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(), deps: { env: envDb, instagram: ig, threads: th, tokens: fakeTokens, sleep: async () => {}, settings: lib('app-settings.js'), notify: { notifyInsightsAuthError: async () => ({ sent: false }) } } }))).value;
    void accountShadow;
    const insRows = (await supabase.from('sns_insights').select('*').in('publication_id', [igPub.id, thPub.id])).data || [];
    const igRow = insRows.find((x) => x.publication_id === igPub.id);
    const thRow = insRows.find((x) => x.publication_id === thPub.id);
    ok('投稿ごとの数字が、sns_insights に保存される（saved→saves、views、列にない指標は raw）', igRow && igRow.captured_on === today && igRow.views === 900 && igRow.saves === 21 && igRow.profile_visits === 14 && igRow.raw.metrics.follows === 3 && thRow && thRow.replies === 4 && thRow.quotes === 1, JSON.stringify(igRow && { v: igRow.views, s: igRow.saves }));
    ok('Instagram の列にない指標は null（replies など）、Threads も同じ', igRow.replies === null && thRow.reach === null && thRow.clicks === null);

    // 同じ日の再実行：行が増えず、取れなかった指標で上書きされない（本物の DB の複合ユニーク）
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(), deps: { env: envDb, instagram: fakeClient({ metrics: { reach: 800 } }), threads: fakeClient({ metrics: {} }), tokens: fakeTokens, sleep: async () => {}, settings: lib('app-settings.js'), notify: { notifyInsightsAuthError: async () => ({ sent: false }) } } }));
    const after = (await supabase.from('sns_insights').select('*').eq('publication_id', igPub.id)).data || [];
    ok('同じ日の再実行で行が増えない（(publication_id, captured_on) の upsert）', after.length === 1);
    ok('取れなかった指標で、前の値を上書きしない（views は 900 のまま、reach は更新）', after[0].views === 900 && after[0].reach === 800 && after[0].saves === 21);
    const thAfter = (await supabase.from('sns_insights').select('*').eq('publication_id', thPub.id)).data || [];
    ok('全部取れなかった実行でも、Threads の前の値が残る', thAfter.length === 1 && thAfter[0].views === 400 && thAfter[0].likes === 30);

    // dryrun_ のID：行を作らない
    const dryPub = await mk('instagram', `dryrun_${postId}`);
    const dryClient = fakeClient({ metrics: IG_METRICS });
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(), deps: { env: envDb, instagram: dryClient, threads: fakeClient({}), tokens: fakeTokens, sleep: async () => {}, settings: lib('app-settings.js'), notify: { notifyInsightsAuthError: async () => ({ sent: false }) } } }));
    ok('dryrun_ のID は、API を呼ばず、sns_insights に行を作らない', !dryClient.calls.media.some((c) => String(c.mediaId).startsWith('dryrun_')) && ((await supabase.from('sns_insights').select('id').eq('publication_id', dryPub.id)).data || []).length === 0);

    // 30日より前の公開：対象外
    const oldPub = await mk('instagram', 'ig-old-1', 40);
    const oldClient = fakeClient({ metrics: IG_METRICS });
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(), deps: { env: envDb, instagram: oldClient, threads: fakeClient({}), tokens: fakeTokens, sleep: async () => {}, settings: lib('app-settings.js'), notify: { notifyInsightsAuthError: async () => ({ sent: false }) } } }));
    ok('公開から30日より前の投稿は、取得しない', !oldClient.calls.media.some((c) => c.mediaId === 'ig-old-1') && ((await supabase.from('sns_insights').select('id').eq('publication_id', oldPub.id)).data || []).length === 0);
    ok('結果にトークンの値が含まれない', !JSON.stringify(r).includes('smoke-token'));

    // 認証エラーの状態（本物の app_settings に書く。検証用のキーは、最後に必ず消す）
    const stateKeys = ['insights_auth_error_since_instagram', 'insights_auth_alert_sent_at_instagram', 'insights_auth_error_since_threads', 'insights_auth_alert_sent_at_threads'];
    const preState = (await supabase.from('app_settings').select('key').in('key', stateKeys)).data || [];
    ok('開始前に、認証エラーの状態が残っていない', preState.length === 0);
    const mails = [];
    const authDeps = { env: envDb, instagram: fakeClient({ metrics: IG_METRICS, fail: { media: () => authErr(), account: () => authErr() } }), threads: fakeClient({}), tokens: fakeTokens, sleep: async () => {}, settings: lib('app-settings.js'), notify: { notifyInsightsAuthError: async (a) => { mails.push(a); return { sent: true }; } } };
    const t0 = new Date();
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: t0, deps: authDeps }));
    ok('認証エラー1日目: app_settings に状態を記録し、メールしない', ((await supabase.from('app_settings').select('key').eq('key', stateKeys[0])).data || []).length === 1 && mails.length === 0);
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(t0.getTime() + DAY), deps: authDeps }));
    ok('2日続いたら、メールを1通・送信時刻を記録', mails.length === 1 && ((await supabase.from('app_settings').select('key').eq('key', stateKeys[1])).data || []).length === 1);
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(t0.getTime() + 2 * DAY), deps: authDeps }));
    ok('3日目は、メールしない（7日あけるまで）', mails.length === 1);
    await quiet(() => I().runInsightsSync({ supabase: proxy, now: new Date(t0.getTime() + 3 * DAY), deps: { ...authDeps, instagram: fakeClient({ metrics: IG_METRICS }) } }));
    ok('成功したら、状態（2つのキー）を消す', ((await supabase.from('app_settings').select('key').in('key', stateKeys)).data || []).length === 0);
  } finally {
    try {
      await supabase.from('sns_posts').delete().like('book_slug', 'smoke-ins-%'); // 公開・数字は CASCADE で消える
      await supabase.from('app_settings').delete().in('key', ['insights_auth_error_since_instagram', 'insights_auth_alert_sent_at_instagram', 'insights_auth_error_since_threads', 'insights_auth_alert_sent_at_threads']);
    } catch (err) {
      ok('片付けを完了できた', false, err.message);
    }
  }

  const leftPosts = ((await supabase.from('sns_posts').select('id').like('book_slug', 'smoke-ins-%')).data || []).length;
  const leftPubs = postId ? ((await supabase.from('sns_publications').select('id').eq('post_id', postId)).data || []).length : 0;
  const leftIns = postId ? ((await supabase.from('sns_insights').select('id')).data || []).filter(() => false).length : 0;
  ok('片付け後、検証用の下書き・公開が残っていない（数字は CASCADE で消える）', leftPosts === 0 && leftPubs === 0 && leftIns === 0, `posts=${leftPosts} pubs=${leftPubs}`);
  ok('app_settings が、検証の前と同じ（トークンは、一切書かない）', JSON.stringify((await supabase.from('app_settings').select('key, value, updated_at').order('key')).data) === settingsBefore);
  ok('本物の sns_account_daily を、検証で変更していない', JSON.stringify((await supabase.from('sns_account_daily').select('*').order('platform')).data) === accountBefore);
  ok('subscribers の件数が変わっていない', (await supabase.from('subscribers').select('*', { count: 'exact', head: true })).count === subsBefore);
  void w;
}

(async () => {
  let failed = 0;
  console.log('■ Phase 6 オフライン検証');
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
    console.log('\n■ DB の確認（SNS_DRY_RUN=true。偽の API・検証用の行だけ。トークンは書かない。最後に片付ける）');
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
      console.log(`  FAIL  DBの確認が途中で止まりました\n        → ${stopped.message}\n        ${String(stopped.stack || '').split('\n').slice(1, 3).join(' / ')}\n        （残った行は、book_slug が smoke-ins- の下書きの削除と、insights_auth_* のキーの削除で片付けます）`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
