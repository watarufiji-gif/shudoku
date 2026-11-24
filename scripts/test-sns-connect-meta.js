#!/usr/bin/env node
'use strict';

/**
 * test-sns-connect-meta.js — scripts/sns-connect-meta.js の検証。偽の fetch・偽の DB・偽の Netlify 設定だけ。
 * ネットワーク・本物の DB・Netlify・Meta には一切触らない。
 *   node scripts/test-sns-connect-meta.js
 */

const path = require('path');
const { fakeSupabase } = require('./lib/fake-supabase');
const C = require('./sns-connect-meta');

const tests = [];
const test = (name, f) => tests.push({ name, f });
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const assertEq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };

const NOW = new Date('2026-11-24T03:00:00.000Z');
const DAY = 86400000;
const SECRETS = {
  IG_ACCESS_TOKEN: 'IGSHORT-tokenvalue-0001-AAAAAAAA',
  THREADS_ACCESS_TOKEN: 'THSHORT-tokenvalue-0002-BBBBBBBB',
  THREADS_APP_SECRET: 'th-app-secret-value-0003-CCCC',
  IG_APP_SECRET: 'ig-app-secret-value-0004-DDDD',
};
const LONG = { ig: 'IGLONG-newtoken-0005-EEEEEEEEEEEE', th: 'THLONG-newtoken-0006-FFFFFFFFFFFF' };
const ALL_VALUES = [...Object.values(SECRETS), ...Object.values(LONG)];

const res = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
const apiError = (message, code = 190) => res(400, { error: { message, code } });

/**
 * 偽の Meta。cfg で、各エンドポイントの応答を決める。
 *   threadsMe: { 'graph.threads.com': {id,username}|null, 'graph.threads.net': ... }（null は失敗）
 *   threadsExchange / igExchange: { access_token, expires_in } | 'error:<message>'
 *   threadsRefresh / igRefresh: 同上
 *   igMe: { user_id, id, username } | null
 */
function fakeMeta(cfg = {}) {
  const calls = [];
  const f = async (url) => {
    const u = new URL(url);
    calls.push({ host: u.host, path: u.pathname, params: Object.fromEntries(u.searchParams) });
    const reply = (v, okBody) => (typeof v === 'string' && v.startsWith('error:') ? apiError(v.slice(6)) : v ? res(200, okBody ? okBody(v) : v) : apiError('Invalid OAuth access token.'));
    if (u.host === 'graph.instagram.com') {
      if (u.pathname.endsWith('/me')) return reply(cfg.igMe, (v) => v);
      if (u.pathname === '/access_token') return reply(cfg.igExchange);
      if (u.pathname === '/refresh_access_token') return reply(cfg.igRefresh);
    }
    if (u.host.startsWith('graph.threads.')) {
      if (u.pathname.endsWith('/me')) return reply((cfg.threadsMe || {})[u.host]);
      if (u.pathname === '/access_token') return reply(cfg.threadsExchange);
      if (u.pathname === '/refresh_access_token') return reply(cfg.threadsRefresh);
    }
    return res(404, { error: { message: `想定外の呼び出し ${u.host}${u.pathname}` } });
  };
  f.calls = calls;
  return f;
}

const ENV_TEXT = (extra = '') => `# 週読の環境変数\nSUPABASE_URL=https://example.supabase.co\nSUPABASE_SERVICE_KEY=service-key-value\nSNS_DRY_RUN=true\nIG_ACCESS_TOKEN=${SECRETS.IG_ACCESS_TOKEN}\nTHREADS_ACCESS_TOKEN=${SECRETS.THREADS_ACCESS_TOKEN}\nTHREADS_APP_SECRET="${SECRETS.THREADS_APP_SECRET}"\nIG_APP_SECRET=${SECRETS.IG_APP_SECRET}\nANTHROPIC_API_KEY=sk-ant-keep-me\n\nADMIN_PASSWORD=keep\n${extra}`;

function harness({ meta, envText = ENV_TEXT(), failEnvKey = null, yes = true, assumeLongLived = false, only = null } = {}) {
  const sb = fakeSupabase();
  const state = { envText, netlify: [], logs: [], writes: 0 };
  const deps = {
    fetchImpl: meta,
    supabase: sb,
    now: NOW,
    setNetlifyEnv: async (k, v) => { if (k === failEnvKey) throw new Error(`env:set failed for ${v}`); state.netlify.push([k, v]); },
    readEnvFile: () => state.envText,
    writeEnvFile: (t) => { state.writes++; state.envText = t; },
    log: (l) => state.logs.push(l),
  };
  return { sb, state, go: () => C.run({ envValues: C.parseEnv(envText), yes, assumeLongLived, only, deps }) };
}
const noSecretsIn = (label, ...texts) => {
  const blob = texts.join('\n');
  for (const v of ALL_VALUES) assert(!blob.includes(v), `${label} に秘密の値が出ています`);
};
const setting = (sb, k) => (sb._db.app_settings.find((r) => r.key === k) || {}).value;

const THREADS_OK = { 'graph.threads.com': { id: '17841400000009999', username: 'syudoku_official' }, 'graph.threads.net': { id: '17841400000009999', username: 'syudoku_official' } };
const IG_OK = { user_id: '17841400000001234', id: '999', username: 'syudoku_official' };

// ═══════════════════════════════════════════════════════════════════════════
test('確認だけ（--yes なし）: 書き込みを一切しない（DB・Netlify・.env）。交換・更新も呼ばない。ユーザー名・ID末尾・通ったホストだけ報告', async () => {
  const meta = fakeMeta({ threadsMe: THREADS_OK, igMe: IG_OK });
  const h = harness({ meta, yes: false });
  const before = JSON.stringify(h.sb._db);
  const r = await h.go();
  assert(r.ok && r.platforms.instagram.status === 'checked' && r.platforms.threads.status === 'checked', JSON.stringify(r.platforms));
  assert(JSON.stringify(h.sb._db) === before && h.state.netlify.length === 0 && h.state.writes === 0 && h.state.envText === ENV_TEXT(), '書き込んでいます');
  assert(meta.calls.every((c) => c.path.endsWith('/me')), `getMe 以外を呼んでいます: ${meta.calls.map((c) => c.path)}`);
  const text = C.formatReport(r, { yes: false });
  assert(text.includes('@syudoku_official') && text.includes('…1234') && text.includes('…9999') && text.includes('graph.threads.com、graph.threads.net') && text.includes('何も書き込んでいません'), text);
  assert(!text.includes('17841400000001234') && !text.includes('17841400000009999'), 'IDの全体が出ています');
  noSecretsIn('報告', text, ...h.state.logs);
});

test('Threads 短期トークン: 長期に交換 → app_settings に保存（期限は expires_in から計算）→ THREADS_USER_ID を Netlify production に設定 → .env の2行だけ消える', async () => {
  const meta = fakeMeta({ threadsMe: THREADS_OK, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } });
  const h = harness({ meta, only: 'threads' });
  const r = await h.go();
  const t = r.platforms.threads;
  assert(r.ok && t.status === 'connected' && t.how === 'exchanged' && t.expiresOn === '2027-01-23' && t.daysLeft === 60, JSON.stringify(t)); // 11/24 12:00 JST + 60日 = 1/23
  assert(setting(h.sb, 'threads_access_token') === LONG.th && setting(h.sb, 'threads_access_token_expires_at') === '2027-01-23T03:00:00.000Z', '保存の内容');
  assert(setting(h.sb, 'ig_access_token') === undefined, 'Instagram には触らない');
  assertEq(h.state.netlify, [['THREADS_USER_ID', '17841400000009999']], 'Netlify の設定');
  const ex = meta.calls.find((c) => c.path === '/access_token');
  assert(ex.host === 'graph.threads.com' && ex.params.grant_type === 'th_exchange_token' && ex.params.client_secret === SECRETS.THREADS_APP_SECRET && ex.params.access_token === SECRETS.THREADS_ACCESS_TOKEN, '交換の呼び出し');
  // .env: Threads の2行だけ消え、ほかは1文字も変わらない
  const expected = ENV_TEXT().split('\n').filter((l) => !/^THREADS_ACCESS_TOKEN=|^THREADS_APP_SECRET=/.test(l)).join('\n');
  assert(h.state.envText === expected, `.env が想定と違う:\n${h.state.envText}`);
  assertEq(r.wiped.sort(), ['THREADS_ACCESS_TOKEN', 'THREADS_APP_SECRET'], '消した行');
  noSecretsIn('報告', C.formatReport(r, { yes: true }), ...h.state.logs);
});

test('Instagram 短期トークン（IG_APP_SECRET あり）: 長期に交換して保存。IG_USER_ID は getMe の user_id（id ではない）を、Netlify に設定', async () => {
  const meta = fakeMeta({ igMe: IG_OK, igExchange: { access_token: LONG.ig, expires_in: 5183944 } });
  const h = harness({ meta, only: 'instagram' });
  const r = await h.go();
  const i = r.platforms.instagram;
  assert(r.ok && i.status === 'connected' && i.how === 'exchanged' && i.expiresOn === '2027-01-23', JSON.stringify(i));
  assert(setting(h.sb, 'ig_access_token') === LONG.ig && setting(h.sb, 'ig_access_token_expires_at') === new Date(NOW.getTime() + 5183944 * 1000).toISOString(), '保存');
  assertEq(h.state.netlify, [['IG_USER_ID', '17841400000001234']], 'user_id を設定');
  const ex = meta.calls.find((c) => c.path === '/access_token');
  assert(ex.host === 'graph.instagram.com' && ex.params.grant_type === 'ig_exchange_token' && ex.params.client_secret === SECRETS.IG_APP_SECRET, '交換の呼び出し');
  assert(!/^IG_ACCESS_TOKEN=|^IG_APP_SECRET=/m.test(h.state.envText) && /^THREADS_ACCESS_TOKEN=/m.test(h.state.envText) && /^THREADS_APP_SECRET=/m.test(h.state.envText), 'Instagram の行だけ消える');
});

test('Threads のホスト: 両方通れば .com を使う。.net だけ通れば .net で交換し、THREADS_GRAPH_HOST も Netlify に設定。どちらも通らなければ失敗（保存しない）', async () => {
  let h = harness({ meta: fakeMeta({ threadsMe: THREADS_OK, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } }), only: 'threads' });
  let r = await h.go();
  assert(r.platforms.threads.host === 'graph.threads.com' && !h.state.netlify.some(([k]) => k === 'THREADS_GRAPH_HOST'), '.com 優先');
  // .net だけ
  const meta = fakeMeta({ threadsMe: { 'graph.threads.com': null, 'graph.threads.net': THREADS_OK['graph.threads.net'] }, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } });
  h = harness({ meta, only: 'threads' });
  r = await h.go();
  assert(r.platforms.threads.host === 'graph.threads.net' && JSON.stringify(r.platforms.threads.hostsPassed) === '["graph.threads.net"]', JSON.stringify(r.platforms.threads));
  assert(meta.calls.find((c) => c.path === '/access_token').host === 'graph.threads.net', '.net で交換');
  assertEq(h.state.netlify, [['THREADS_USER_ID', '17841400000009999'], ['THREADS_GRAPH_HOST', 'graph.threads.net']], 'Netlify の設定');
  // どちらも通らない
  h = harness({ meta: fakeMeta({ threadsMe: { 'graph.threads.com': null, 'graph.threads.net': null } }), only: 'threads' });
  r = await h.go();
  assert(!r.ok && r.platforms.threads.status === 'failed' && r.platforms.threads.error.includes('どちらのホストでも') && h.sb._db.app_settings.length === 0 && h.state.netlify.length === 0, JSON.stringify(r.platforms.threads));
  assert(/^THREADS_ACCESS_TOKEN=/m.test(h.state.envText), '失敗したので、.env の行は残す');
});

test('すでに長期のトークン: 交換に失敗 → 更新（refresh）で返ってきた期限を使う。更新できなければ、判定できないとして止まる（保存しない）', async () => {
  // 更新できる（発行から24時間以上）
  let meta = fakeMeta({ threadsMe: THREADS_OK, threadsExchange: 'error:Cannot exchange a long-lived token', threadsRefresh: { access_token: LONG.th, expires_in: 5000000 } });
  let h = harness({ meta, only: 'threads' });
  let r = await h.go();
  assert(r.platforms.threads.how === 'refreshed' && setting(h.sb, 'threads_access_token') === LONG.th && setting(h.sb, 'threads_access_token_expires_at') === new Date(NOW.getTime() + 5000000 * 1000).toISOString(), JSON.stringify(r.platforms.threads));
  // 更新できない（発行から24時間未満など）→ 判定できない
  meta = fakeMeta({ threadsMe: THREADS_OK, threadsExchange: 'error:Cannot exchange a long-lived token', threadsRefresh: 'error:Token must be at least 24 hours old' });
  h = harness({ meta, only: 'threads' });
  r = await h.go();
  assert(!r.ok && r.platforms.threads.error.includes('--assume-long-lived') && h.sb._db.app_settings.length === 0 && h.state.netlify.length === 0 && h.state.writes === 0, JSON.stringify(r.platforms.threads));
  // --assume-long-lived：発行したばかりの長期と見なし、期限は59日後（推定）。元のトークンをそのまま保存
  h = harness({ meta, only: 'threads', assumeLongLived: true });
  r = await h.go();
  const t = r.platforms.threads;
  assert(t.status === 'connected' && t.how === 'assumed' && t.expiresAssumed && t.expiresOn === '2027-01-22' && setting(h.sb, 'threads_access_token') === SECRETS.THREADS_ACCESS_TOKEN && setting(h.sb, 'threads_access_token_expires_at') === new Date(NOW.getTime() + 59 * DAY).toISOString(), JSON.stringify(t));
  assert(C.formatReport(r, { yes: true }).includes('推定'), '推定と明記する');
});

test('アプリシークレットが無い: 更新が通れば長期として進む。通らなければ、シークレットを足すか --assume-long-lived を案内して止まる。シークレットが違うときは、長期と見なして進めず止まる', async () => {
  const noSecret = ENV_TEXT().replace(/^THREADS_APP_SECRET=.*\n/m, '');
  let meta = fakeMeta({ threadsMe: THREADS_OK, threadsRefresh: { access_token: LONG.th, expires_in: 5184000 } });
  let h = harness({ meta, envText: noSecret, only: 'threads' });
  let r = await h.go();
  assert(r.platforms.threads.how === 'refreshed' && !meta.calls.some((c) => c.path === '/access_token'), '交換は呼ばない');
  meta = fakeMeta({ threadsMe: THREADS_OK, threadsRefresh: 'error:Token must be at least 24 hours old' });
  h = harness({ meta, envText: noSecret, only: 'threads' });
  r = await h.go();
  assert(!r.ok && r.platforms.threads.error.includes('THREADS_APP_SECRET') && r.platforms.threads.error.includes('--assume-long-lived') && h.sb._db.app_settings.length === 0, r.platforms.threads.error);
  // シークレットが違う
  meta = fakeMeta({ threadsMe: THREADS_OK, threadsExchange: 'error:Error validating client secret.', threadsRefresh: 'error:Token must be at least 24 hours old' });
  h = harness({ meta, only: 'threads', assumeLongLived: true });
  r = await h.go();
  assert(!r.ok && r.platforms.threads.error.includes('シークレット') && h.sb._db.app_settings.length === 0 && /^THREADS_APP_SECRET=/m.test(h.state.envText), `--assume-long-lived でも、シークレットの誤りは止める: ${JSON.stringify(r.platforms.threads)}`);
});

test('トークンが .env に無い媒体はスキップ（ほかの媒体は進む）。両方無ければ、失敗として終わる', async () => {
  const onlyThreads = ENV_TEXT().replace(/^IG_ACCESS_TOKEN=.*\n/m, '');
  const h = harness({ meta: fakeMeta({ threadsMe: THREADS_OK, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } }), envText: onlyThreads });
  const r = await h.go();
  assert(r.ok && r.platforms.instagram.status === 'skipped' && r.platforms.threads.status === 'connected' && setting(h.sb, 'ig_access_token') === undefined, JSON.stringify(r.platforms));
  const none = harness({ meta: fakeMeta({}), envText: 'SNS_DRY_RUN=true\n' });
  const r2 = await none.go();
  assert(!r2.ok && Object.values(r2.platforms).every((p) => p.status === 'skipped') && none.state.writes === 0, JSON.stringify(r2.platforms));
});

test('途中の失敗: getMe が失敗＝保存しない。Netlify の設定が失敗＝その媒体は失敗（.env の行は残す）。片方の失敗は、もう片方を止めない', async () => {
  // Instagram の getMe が失敗、Threads は成功
  let meta = fakeMeta({ igMe: null, threadsMe: THREADS_OK, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } });
  let h = harness({ meta });
  let r = await h.go();
  assert(!r.ok && r.platforms.instagram.status === 'failed' && r.platforms.threads.status === 'connected', JSON.stringify(r.platforms));
  assert(setting(h.sb, 'ig_access_token') === undefined && setting(h.sb, 'threads_access_token') === LONG.th, '保存の有無');
  assert(/^IG_ACCESS_TOKEN=/m.test(h.state.envText) && /^IG_APP_SECRET=/m.test(h.state.envText) && !/^THREADS_ACCESS_TOKEN=/m.test(h.state.envText), '失敗した媒体の行だけ残る');
  assert(C.formatReport(r, { yes: true }).includes('やり直しのために .env に残しています'), '残したことを伝える');
  // Netlify の設定が失敗（エラー文に値が混ざっても出さない）
  meta = fakeMeta({ igMe: IG_OK, igExchange: { access_token: LONG.ig, expires_in: 5184000 } });
  h = harness({ meta, only: 'instagram', failEnvKey: 'IG_USER_ID' });
  r = await h.go();
  assert(!r.ok && r.platforms.instagram.status === 'failed' && r.platforms.instagram.error.includes('IG_USER_ID') && /^IG_ACCESS_TOKEN=/m.test(h.state.envText), JSON.stringify(r.platforms.instagram));
  noSecretsIn('失敗の報告', C.formatReport(r, { yes: true }), ...h.state.logs);
});

test('秘密の値は、報告・ログ・エラー文のどこにも出ない（API のエラー文にトークンやシークレットが混ざっていても伏せる）', async () => {
  const leaky = (msg) => `error:${msg}`;
  const meta = fakeMeta({
    threadsMe: THREADS_OK,
    threadsExchange: leaky(`Invalid token ${SECRETS.THREADS_ACCESS_TOKEN} with client_secret=${SECRETS.THREADS_APP_SECRET} & access_token=${SECRETS.THREADS_ACCESS_TOKEN}`),
    threadsRefresh: leaky(`refresh failed for ${SECRETS.THREADS_ACCESS_TOKEN}`),
  });
  const h = harness({ meta, only: 'threads' });
  const r = await h.go();
  assert(!r.ok, '失敗するはず');
  noSecretsIn('報告', C.formatReport(r, { yes: true }), JSON.stringify(r), ...h.state.logs);
  // getMe の失敗の文にも
  const meta2 = fakeMeta({ threadsMe: { 'graph.threads.com': null, 'graph.threads.net': null } });
  const orig = meta2;
  const leakyFetch = async (url) => { const r2 = await orig(url); return { ...r2, json: async () => ({ error: { message: `bad ${SECRETS.THREADS_ACCESS_TOKEN}` } }) }; };
  const h2 = harness({ meta: leakyFetch, only: 'threads' });
  const r2 = await h2.go();
  noSecretsIn('getMe の失敗の報告', C.formatReport(r2, { yes: true }), JSON.stringify(r2), ...h2.state.logs);
  const sc = C.makeScrubber(['abcdef-secret']);
  assert(sc('x abcdef-secret y access_token=zzz&client_secret=qqq') === 'x *** y access_token=***&client_secret=***', sc('x abcdef-secret y access_token=zzz&client_secret=qqq'));
});

test('.env の掃除: 消すのは4つの名前の行だけ（IG_ACCESS_TOKEN・THREADS_ACCESS_TOKEN・THREADS_APP_SECRET・IG_APP_SECRET）。似た名前・コメント・空行・改行コード・末尾の改行は、そのまま', async () => {
  assertEq(C.WIPE_VARS.slice().sort(), ['IG_ACCESS_TOKEN', 'IG_APP_SECRET', 'THREADS_ACCESS_TOKEN', 'THREADS_APP_SECRET'], '対象');
  const text = '# コメント IG_ACCESS_TOKEN=この行は残る\nIG_ACCESS_TOKEN=abc\nIG_ACCESS_TOKEN_OLD=keep1\nMY_IG_ACCESS_TOKEN=keep2\n  THREADS_APP_SECRET = "x y"\nexport IG_APP_SECRET=zzz\n\nTHREADS_ACCESS_TOKEN=\nIG_USER_ID=keep3\nSNS_DRY_RUN=true\n';
  const out = C.removeEnvLines(text, C.WIPE_VARS);
  assert(out === '# コメント IG_ACCESS_TOKEN=この行は残る\nIG_ACCESS_TOKEN_OLD=keep1\nMY_IG_ACCESS_TOKEN=keep2\n\nIG_USER_ID=keep3\nSNS_DRY_RUN=true\n', JSON.stringify(out));
  const crlf = 'A=1\r\nIG_ACCESS_TOKEN=abc\r\nB=2\r\n';
  assert(C.removeEnvLines(crlf, C.WIPE_VARS) === 'A=1\r\nB=2\r\n', 'CRLF');
  assert(C.removeEnvLines('A=1\nIG_ACCESS_TOKEN=abc', C.WIPE_VARS) === 'A=1\n', '末尾に改行がない');
  assert(C.removeEnvLines('A=1\nB=2', C.WIPE_VARS) === 'A=1\nB=2', '対象がなければ、そのまま');
  // parseEnv：引用符・空白
  assertEq(C.parseEnv('A="x y"\nB = z \n#C=1\nexport D=4\n'), { A: 'x y', B: 'z', D: '4' }, 'parseEnv');
});

test('SNS_DRY_RUN は変えない。Netlify に設定するのは IG_USER_ID / THREADS_USER_ID（と、.net のときの THREADS_GRAPH_HOST）だけ。production のみ（CLI の引数）', async () => {
  const meta = fakeMeta({ igMe: IG_OK, igExchange: { access_token: LONG.ig, expires_in: 5184000 }, threadsMe: { 'graph.threads.com': null, 'graph.threads.net': THREADS_OK['graph.threads.net'] }, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } });
  const h = harness({ meta });
  const r = await h.go();
  assert(r.ok, JSON.stringify(r.platforms));
  const keys = h.state.netlify.map(([k]) => k).sort();
  assertEq(keys, ['IG_USER_ID', 'THREADS_GRAPH_HOST', 'THREADS_USER_ID'], '設定したキー');
  assert(!/SNS_DRY_RUN/.test(JSON.stringify(h.state.netlify)) && /^SNS_DRY_RUN=true$/m.test(h.state.envText), 'SNS_DRY_RUN');
  // CLI の呼び出しの形（引数に --context production。secret にはしない）
  const src = require('fs').readFileSync(path.join(__dirname, 'sns-connect-meta.js'), 'utf8');
  assert(/'env:set', key, value, '--context', 'production'/.test(src) && !/--secret/.test(src.replace(/\/\*[\s\S]*?\*\//, '')), 'env:set の引数');
  assert(!/SNS_DRY_RUN/.test(src.replace(/\/\*[\s\S]*?\*\//, '').replace(/\/\/.*$/gm, '')) , 'スクリプトは SNS_DRY_RUN を扱わない');
  assert(/stdio: 'pipe'/.test(src), 'CLI の出力を画面に流さない（stdio: pipe）');
});

test('保存先: app_settings の4つのキー（ig_access_token / ig_access_token_expires_at / threads_access_token / threads_access_token_expires_at）。有効期限は ISO。読み戻して確認する', async () => {
  const meta = fakeMeta({ igMe: IG_OK, igExchange: { access_token: LONG.ig, expires_in: 5184000 }, threadsMe: THREADS_OK, threadsExchange: { access_token: LONG.th, expires_in: 5184000 } });
  const h = harness({ meta });
  await h.go();
  assertEq(h.sb._db.app_settings.map((r) => r.key).sort(), ['ig_access_token', 'ig_access_token_expires_at', 'threads_access_token', 'threads_access_token_expires_at'], 'キー');
  assert(/^\d{4}-\d{2}-\d{2}T/.test(setting(h.sb, 'ig_access_token_expires_at')), 'ISO');
  // 保存を読み戻せないとき（書き込みが反映されない DB）は失敗にする
  const h2 = harness({ meta: fakeMeta({ igMe: IG_OK, igExchange: { access_token: LONG.ig, expires_in: 5184000 } }), only: 'instagram' });
  const realFrom = h2.sb.from.bind(h2.sb);
  h2.sb.from = (t) => { const q = realFrom(t); return { ...q, upsert: async () => ({ error: null }), insert: async () => ({ error: null }), update: () => ({ eq: async () => ({ error: null }) }) }; };
  const r2 = await h2.go();
  assert(!r2.ok && r2.platforms.instagram.error.includes('読み戻して'), JSON.stringify(r2.platforms.instagram));
  assert(h2.state.netlify.length === 0 && /^IG_ACCESS_TOKEN=/m.test(h2.state.envText), '読み戻せなければ、Netlify も .env も触らない');
});

(async () => {
  let failed = 0;
  console.log('■ sns-connect-meta.js の検証（偽の fetch・偽の DB・偽の Netlify）');
  for (const t of tests) {
    try { await t.f(); console.log(`  PASS  ${t.name}`); } catch (err) { failed++; console.log(`  FAIL  ${t.name}\n        → ${err.message}`); }
  }
  console.log(`\n  ${tests.length - failed}/${tests.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);
  process.exit(failed ? 1 : 0);
})();
