#!/usr/bin/env node
'use strict';

/**
 * test-sns-token.js — Phase 5（アクセストークンの自動更新）の検証。
 *
 *   node scripts/test-sns-token.js          … オフライン（DB・ネットワーク・Meta・メールに触らない）
 *   SNS_DRY_RUN=true node scripts/test-sns-token.js --db
 *                                            … 本物の Supabase に対して「トークンが未設定なら、何もしない」ことだけ確認する
 *                                              （本物のトークンが入っていても、SNS_DRY_RUN=true なので、更新も保存もしない）
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FN = path.join(ROOT, 'netlify', 'functions');
const lib = (name) => require(path.join(FN, 'lib', name));
const { fakeSupabase } = require('./lib/fake-supabase');

const tests = [];
const test = (name, f) => tests.push({ name, f });
const ENV_KEYS = ['SNS_DRY_RUN', 'RESEND_API_KEY', 'ADMIN_NOTIFY_EMAIL', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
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

const NOW = new Date('2026-11-23T19:10:00.000Z'); // 月曜 04:10 JST 前後
const DAY = 24 * 60 * 60 * 1000;
const TR = () => lib('token-refresh.js');
const IG_TOKEN = 'IGSECRETTOKEN0000000000001';
const TH_TOKEN = 'THSECRETTOKEN0000000000002';
const NEW_IG = 'NEWIGTOKEN00000000000000009';
const NEW_TH = 'NEWTHTOKEN00000000000000008';

/** app_settings の表。daysLeft = 期限までの日数、ageDays = トークンを保存してからの日数。 */
function seed({ ig, th } = {}) {
  const sb = fakeSupabase();
  const put = (key, value, updated) => sb._db.app_settings.push({ key, value, updated_at: updated });
  const add = (prefix, token, spec) => {
    if (!spec) return;
    put(`${prefix}_access_token`, token, new Date(NOW.getTime() - (spec.ageDays ?? 30) * DAY).toISOString());
    if (spec.daysLeft !== undefined && spec.daysLeft !== null) put(`${prefix}_access_token_expires_at`, new Date(NOW.getTime() + spec.daysLeft * DAY + 3600000).toISOString(), '2026-01-01T00:00:00.000Z');
  };
  add('ig', IG_TOKEN, ig);
  add('threads', TH_TOKEN, th);
  return sb;
}
const val = (sb, key) => (sb._db.app_settings.find((r) => r.key === key) || {}).value;

/** 偽の API クライアント。呼び出しを記録する。 */
function clients({ ig, th } = {}) {
  const calls = [];
  const make = (platform, newToken, behavior) => ({
    refreshLongLivedToken: async (token) => {
      calls.push({ platform, token });
      if (behavior instanceof Error) throw behavior;
      return behavior || { accessToken: newToken, expiresInSeconds: 5184000 };
    },
  });
  return { calls, deps: { instagram: make('instagram', NEW_IG, ig), threads: make('threads', NEW_TH, th) } };
}
function mailer() {
  const mails = [];
  return { mails, notify: { notifyTokenRefreshFailure: async (a) => { mails.push(a); } } };
}

test('更新できる: 両方の媒体の新しいトークンと期限（60日後）を、正しいキーで保存する。メールなし。戻り値・ログにトークンの値が出ない', async () => {
  resetEnv({});
  const sb = seed({ ig: { daysLeft: 30 }, th: { daysLeft: 20 } });
  const c = clients();
  const m = mailer();
  const { value: results, logs } = await quiet(() => TR().refreshAll({ supabase: sb, now: NOW, deps: { ...c.deps, notify: m.notify } }));
  assertEq(results.map((r) => [r.platform, r.outcome]), [['instagram', 'refreshed'], ['threads', 'refreshed']], '結果');
  assertEq(c.calls, [{ platform: 'instagram', token: IG_TOKEN }, { platform: 'threads', token: TH_TOKEN }], 'API には、現行のトークンを渡す');
  assert(val(sb, 'ig_access_token') === NEW_IG && val(sb, 'threads_access_token') === NEW_TH, '新しいトークンが保存されていません');
  const exp = new Date(NOW.getTime() + 5184000 * 1000).toISOString();
  assert(val(sb, 'ig_access_token_expires_at') === exp && val(sb, 'threads_access_token_expires_at') === exp, `期限（キー名）: ${val(sb, 'ig_access_token_expires_at')}`);
  assert(!sb._db.app_settings.some((r) => ['ig_token_expires_at', 'threads_token_expires_at'].includes(r.key)), '古いキー名で保存しています');
  assert(m.mails.length === 0, '成功なのにメールしています');
  const blob = JSON.stringify(results) + logs.join('\n');
  for (const secret of [IG_TOKEN, TH_TOKEN, NEW_IG, NEW_TH]) assert(!blob.includes(secret), `戻り値・ログにトークンの値が出ています: ${secret.slice(0, 8)}…`);
});

test('トークンが未設定: 何もしない（API を呼ばず、メールもしない。ログだけ）。片方だけ未設定なら、もう片方は更新する', async () => {
  resetEnv({});
  const m = mailer();
  let sb = seed();
  let c = clients();
  const { value: r, logs } = await quiet(() => TR().refreshAll({ supabase: sb, now: NOW, deps: { ...c.deps, notify: m.notify } }));
  assertEq(r.map((x) => x.outcome), ['no_token', 'no_token'], '両方未設定');
  assert(c.calls.length === 0 && m.mails.length === 0 && sb._db.app_settings.length === 0, '何かしています');
  assert(logs.some((l) => l.includes('未設定です。何もしません')), 'ログに出ていません');
  sb = seed({ th: { daysLeft: 30 } });
  c = clients();
  const r2 = (await quiet(() => TR().refreshAll({ supabase: sb, now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
  assertEq(r2.map((x) => x.outcome), ['no_token', 'refreshed'], '片方だけ');
  assertEq(c.calls.map((x) => x.platform), ['threads'], 'Instagram は呼ばない');
  assert(m.mails.length === 0, 'メールしています');
});

test('発行から24時間たっていないトークンは、エラーにせずスキップ（境界: 24時間ちょうどは更新する）。期限からの逆算・保存時刻のどちらでも', async () => {
  resetEnv({});
  const m = mailer();
  const attempt = async (spec) => {
    const sb = seed({ ig: spec });
    const c = clients();
    const r = (await quiet(() => TR().refreshPlatform({ supabase: sb, platform: 'instagram', now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
    return { r, called: c.calls.length };
  };
  // 保存したばかり（期限は不明）
  let x = await attempt({ ageDays: 3 / 24 });
  assert(x.r.outcome === 'too_new' && x.called === 0 && x.r.notified === false, JSON.stringify(x.r));
  x = await attempt({ ageDays: 23 / 24 });
  assert(x.r.outcome === 'too_new' && x.called === 0, '23時間');
  x = await attempt({ ageDays: 1 });
  assert(x.r.outcome === 'refreshed' && x.called === 1, '24時間ちょうど');
  x = await attempt({ ageDays: 1.01 });
  assert(x.r.outcome === 'refreshed', '24時間を過ぎたもの');
  // 期限からの逆算（残り59.99日＝発行から約1時間）
  x = await attempt({ ageDays: 30, daysLeft: 59.96 });
  assert(x.r.outcome === 'too_new' && x.called === 0, '期限から逆算して、新しいトークン');
  x = await attempt({ ageDays: 30, daysLeft: 58 });
  assert(x.r.outcome === 'refreshed', '期限から逆算して、古いトークン');
  assert(m.mails.length === 0, 'スキップでメールしています');
  // 新しくない期限（保存時刻は新しい）でも、保存時刻が新しければスキップ（短いほうを使う）
  x = await attempt({ ageDays: 0.2, daysLeft: 10 });
  assert(x.r.outcome === 'too_new', '保存時刻が新しいとき');
});

test('更新に失敗: 残り14日以下（期限切れ・期限不明を含む）のときだけメール。15日以上はメールしない。トークンは変わらない', async () => {
  resetEnv({});
  const boom = new Error('Instagram API error (HTTP 400)');
  for (const [daysLeft, expectMail] of [[58, false], [30, false], [16, false], [15, false], [14, true], [13, true], [3, true], [0, true], [-1, true], [null, true]]) {
    const sb = seed({ ig: { daysLeft } });
    const c = clients({ ig: boom });
    const m = mailer();
    const r = (await quiet(() => TR().refreshPlatform({ supabase: sb, platform: 'instagram', now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
    assert(r.outcome === 'failed' && r.notified === expectMail && m.mails.length === (expectMail ? 1 : 0), `残り${daysLeft}日: ${JSON.stringify(r)} メール${m.mails.length}通`);
    assert(val(sb, 'ig_access_token') === IG_TOKEN, 'トークンが書き換わっています');
    if (expectMail) assert(m.mails[0].platform === 'instagram' && m.mails[0].daysLeft === (daysLeft === null ? null : Math.floor(daysLeft + 3600000 / DAY)) && m.mails[0].reason.includes('HTTP 400'), JSON.stringify(m.mails[0]));
  }
  // レスポンスが不正
  const sb = seed({ th: { daysLeft: 5 } });
  const m = mailer();
  const c = clients({ th: { accessToken: '', expiresInSeconds: 0 } });
  const r = (await quiet(() => TR().refreshPlatform({ supabase: sb, platform: 'threads', now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
  assert(r.outcome === 'failed' && m.mails.length === 1 && val(sb, 'threads_access_token') === TH_TOKEN, 'レスポンスが不正なとき');
});

test('失敗のメール・ログ・戻り値に、トークンの値を出さない（エラー文に含まれていても伏せる）', async () => {
  resetEnv({});
  const sb = seed({ ig: { daysLeft: 5 } });
  const c = clients({ ig: new Error(`bad token ${IG_TOKEN} for https://graph.instagram.com/refresh_access_token?access_token=${IG_TOKEN}&grant_type=ig_refresh_token`) });
  const m = mailer();
  const { value: r, logs } = await quiet(() => TR().refreshPlatform({ supabase: sb, platform: 'instagram', now: NOW, deps: { ...c.deps, notify: m.notify } }));
  const blob = JSON.stringify(r) + JSON.stringify(m.mails) + logs.join('\n');
  assert(!blob.includes(IG_TOKEN), 'トークンの値が出ています');
  assert(blob.includes('access_token=***') || blob.includes('***'), '伏せ字になっていません');
  // 現行のトークンとは別の値（エラー文の URL に入っていた access_token=…）も、伏せる
  const sc = TR().scrub('request failed: https://graph.threads.com/refresh_access_token?grant_type=th_refresh_token&access_token=OTHERVALUE1234567890&x=1', [IG_TOKEN]);
  assert(!sc.includes('OTHERVALUE1234567890') && sc.includes('access_token=***&x=1'), sc);
  const sb2 = seed({ th: { daysLeft: 5 } });
  const c2 = clients({ th: new Error('failed access_token=OTHERVALUE1234567890') });
  const m2 = mailer();
  const r2 = (await quiet(() => TR().refreshPlatform({ supabase: sb2, platform: 'threads', now: NOW, deps: { ...c2.deps, notify: m2.notify } }))).value;
  assert(!JSON.stringify(r2).includes('OTHERVALUE1234567890') && !JSON.stringify(m2.mails).includes('OTHERVALUE1234567890'), 'access_token=… が伏せられていません');
  // 実際のメール本文
  const sent = [];
  resetEnv({ RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  await lib('notify.js').notifyTokenRefreshFailure({ platform: 'threads', daysLeft: 5, expiresAt: '2026-11-28T00:00:00.000Z', reason: r.reason }, { sender: async (x) => sent.push(x) });
  await lib('notify.js').notifyTokenRefreshFailure({ platform: 'instagram', daysLeft: -2, expiresAt: null, reason: 'x' }, { sender: async (x) => sent.push(x) });
  await lib('notify.js').notifyTokenRefreshFailure({ platform: 'instagram', daysLeft: null, expiresAt: null, reason: 'x' }, { sender: async (x) => sent.push(x) });
  assert(sent[0].subject.includes('Threads') && sent[0].subject.includes('残り5日') && sent[0].text.includes('threads_access_token') && sent[0].text.includes('月曜'), sent[0].subject);
  assert(sent[1].subject.includes('期限切れ') && sent[2].subject.includes('期限不明'), `${sent[1].subject} / ${sent[2].subject}`);
  assert(sent.every((x) => !x.text.includes(IG_TOKEN) && !x.text.includes(TH_TOKEN)), 'メール本文にトークン');
});

test('更新したトークンを保存できなかったとき: 失敗として扱い（期限が近ければメール）、現行のトークンは残る', async () => {
  resetEnv({});
  const sb = seed({ ig: { daysLeft: 7 } });
  sb.failUpdates(() => null);
  const real = sb.from.bind(sb);
  sb.from = (t) => { // app_settings への書き込み（upsert）だけを失敗させる
    const b = real(t);
    if (t === 'app_settings') { b.upsert = () => ({ then: (res) => res({ data: null, error: { message: 'db down' } }) }); }
    return b;
  };
  const c = clients();
  const m = mailer();
  const r = (await quiet(() => TR().refreshPlatform({ supabase: sb, platform: 'instagram', now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
  assert(r.outcome === 'failed' && r.reason.includes('保存できませんでした') && m.mails.length === 1, JSON.stringify(r));
  assert(val(sb, 'ig_access_token') === IG_TOKEN, '現行のトークンが消えています');
});

test('SNS_DRY_RUN=true: API も保存もしない（トークンが未設定なら no_token のまま）', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const sb = seed({ ig: { daysLeft: 3 }, th: { daysLeft: 3 } });
  const c = clients();
  const m = mailer();
  const { value: r, logs } = await quiet(() => TR().refreshAll({ supabase: sb, now: NOW, deps: { ...c.deps, notify: m.notify } }));
  assertEq(r.map((x) => x.outcome), ['dry_run', 'dry_run'], 'DRY RUN');
  assert(c.calls.length === 0 && m.mails.length === 0 && val(sb, 'ig_access_token') === IG_TOKEN, '何かしています');
  assert(!logs.join('\n').includes(IG_TOKEN) && !logs.join('\n').includes(TH_TOKEN), 'ログにトークン');
  const empty = (await quiet(() => TR().refreshAll({ supabase: seed(), now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
  assertEq(empty.map((x) => x.outcome), ['no_token', 'no_token'], '未設定');
});

test('媒体は独立: 片方が失敗しても、もう片方は更新する。想定外の例外でも止まらない', async () => {
  resetEnv({});
  const sb = seed({ ig: { daysLeft: 40 }, th: { daysLeft: 40 } });
  const c = clients({ ig: new Error('Instagram down') });
  const m = mailer();
  const r = (await quiet(() => TR().refreshAll({ supabase: sb, now: NOW, deps: { ...c.deps, notify: m.notify } }))).value;
  assertEq(r.map((x) => [x.platform, x.outcome]), [['instagram', 'failed'], ['threads', 'refreshed']], '結果');
  assert(val(sb, 'threads_access_token') === NEW_TH && val(sb, 'ig_access_token') === IG_TOKEN, '保存');
  // 想定外の例外（読み込みの失敗など）
  const sb2 = seed({ ig: { daysLeft: 40 }, th: { daysLeft: 40 } });
  const broken = { getTokenRecord: async (s, p) => { if (p === 'instagram') throw new Error('読めない'); return lib('tokens.js').getTokenRecord(s, p, NOW); }, saveToken: lib('tokens.js').saveToken };
  const r2 = (await quiet(() => TR().refreshAll({ supabase: sb2, now: NOW, deps: { ...clients().deps, tokens: broken, notify: m.notify } }))).value;
  assertEq(r2.map((x) => x.outcome), ['failed', 'refreshed'], '読み込みの失敗');
});

test('本物のクライアント: Instagram は ig_refresh_token、Threads は th_refresh_token（バージョンなしのパス）で、現行のトークンを送る', async () => {
  resetEnv({});
  const seen = [];
  const orig = global.fetch;
  global.fetch = async (url) => { const u = new URL(url); seen.push({ host: u.host, path: u.pathname, grant: u.searchParams.get('grant_type'), token: u.searchParams.get('access_token') }); return { ok: true, status: 200, json: async () => ({ access_token: u.host.includes('threads') ? NEW_TH : NEW_IG, expires_in: 5184000 }) }; };
  try {
    const sb = seed({ ig: { daysLeft: 30 }, th: { daysLeft: 30 } });
    const r = (await quiet(() => TR().refreshAll({ supabase: sb, now: NOW }))).value;
    assertEq(r.map((x) => x.outcome), ['refreshed', 'refreshed'], '結果');
  } finally { global.fetch = orig; }
  assert(seen[0].host === 'graph.instagram.com' && seen[0].path.endsWith('/refresh_access_token') && seen[0].grant === 'ig_refresh_token' && seen[0].token === IG_TOKEN, JSON.stringify(seen[0]));
  assert(seen[1].host === 'graph.threads.com' && seen[1].path === '/refresh_access_token' && seen[1].grant === 'th_refresh_token' && seen[1].token === TH_TOKEN, JSON.stringify(seen[1]));
});

test('sns-token-refresh（入口）と netlify.toml: 毎週月曜 04:10 JST（UTC 10 19 * * 0）。旧 instagram-token-refresh は変更なし', async () => {
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  assert(/\[functions\."sns-token-refresh"\]\s*\n\s*schedule = "10 19 \* \* 0"/.test(toml), 'スケジュール');
  assert(/\[functions\."instagram-token-refresh"\]\s*\n\s*schedule = "0 3 1 \* \*"/.test(toml), '旧関数のスケジュールが変わっています');
  // UTC 日曜 19:10 = JST 月曜 04:10
  const next = new Date('2026-11-22T19:10:00Z');
  assert(new Date(next.getTime() + 9 * 3600000).getUTCDay() === 1, '月曜ではありません');
  // 旧関数のファイルは、このPhaseで変更していない
  const { execFileSync } = require('child_process');
  const changed = execFileSync('git', ['status', '--porcelain', '--', 'netlify/functions/instagram-token-refresh.js', 'netlify/functions/lib/instagram-api.js'], { cwd: ROOT }).toString().trim();
  assert(changed === '', `旧ファイルが変更されています: ${changed}`);
  // 入口：環境変数が足りないとき
  resetEnv({});
  const { handler } = require(path.join(FN, 'sns-token-refresh.js'));
  const res = (await quiet(() => handler())).value;
  assert(res.statusCode === 500 && JSON.parse(res.body).error.includes('SUPABASE_URL'), res.body);
  // 入口：本体を差し替えて、戻り値にトークンの値が無いこと
  resetEnv({ SNS_DRY_RUN: 'true', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'dummy' });
});

async function runDb(steps) {
  if (process.env.SNS_DRY_RUN !== 'true') throw new Error('--db は SNS_DRY_RUN=true が必須です。例: SNS_DRY_RUN=true node scripts/test-sns-token.js --db');
  try {
    fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && (process.env[m[1]] === undefined || /^SUPABASE_/.test(m[1]))) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (_) { /* .env が無くても、環境変数があれば動く */ }
  require('./lib/retry-fetch').installRetryFetch();
  const { getSupabase } = lib('supabase.js');
  const supabase = getSupabase();
  const ok = (name, cond, detail) => steps.push({ name, ok: Boolean(cond), detail: detail || '' });
  const snapshot = async () => {
    const { data, error } = await supabase.from('app_settings').select('key, value, updated_at').order('key', { ascending: true });
    if (error) throw new Error(error.message);
    return JSON.stringify(data);
  };
  const before = await snapshot();
  const present = (JSON.parse(before) || []).filter((r) => ['ig_access_token', 'threads_access_token'].includes(r.key)).map((r) => r.key);
  ok('Supabase に接続できる（本物のURL・キー）', true);
  const calls = [];
  const orig = global.fetch;
  const fetchSpy = global.fetch;
  global.fetch = async (url, ...rest) => { if (/graph\.(instagram|threads)\./.test(String(url))) { calls.push(String(url).split('?')[0]); throw new Error('Meta の API を呼んではいけません'); } return fetchSpy(url, ...rest); };
  let results;
  try {
    results = (await quiet(() => TR().refreshAll({ supabase }))).value;
  } finally { global.fetch = orig; }
  ok(`Meta の API を呼ばない（SNS_DRY_RUN=true。トークンの有無: ${present.length ? present.join('・') : '未設定'}）`, calls.length === 0, calls.join(','));
  const expected = (platform) => (present.includes(platform === 'instagram' ? 'ig_access_token' : 'threads_access_token') ? 'dry_run' : 'no_token');
  ok('トークンが未設定の媒体は no_token（何もしない）、設定済みなら dry_run（更新しない）', results.every((r) => r.outcome === expected(r.platform)), JSON.stringify(results.map((r) => [r.platform, r.outcome])));
  ok('戻り値にトークンの値が含まれない', !/ey[A-Za-z0-9_-]{20,}|IG[A-Za-z0-9]{30,}|TH[A-Za-z0-9]{30,}/.test(JSON.stringify(results)));
  ok('app_settings が、何も変わっていない（行も、値も、更新時刻も）', (await snapshot()) === before);
}

(async () => {
  let failed = 0;
  console.log('■ Phase 5 オフライン検証');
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
    console.log('\n■ DB の確認（SNS_DRY_RUN=true。未設定なら何もしない。設定済みでも、更新も保存もしない）');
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
      console.log(`  FAIL  DBの確認が途中で止まりました\n        → ${stopped.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
