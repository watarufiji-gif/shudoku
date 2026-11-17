#!/usr/bin/env node
'use strict';

/**
 * test-sns-internal.js — callInternal（lib/internal.js）の検証。偽の fetch だけ。ネットワーク・DB・Meta・メールには触らない。
 *   node scripts/test-sns-internal.js
 */

const path = require('path');
const FN = path.join(__dirname, '..', 'netlify', 'functions');
const I = () => require(path.join(FN, 'lib', 'internal.js'));

const tests = [];
const test = (name, f) => tests.push({ name, f });
const ENV_KEYS = ['URL', 'SITE_URL', 'INTERNAL_FUNCTION_SECRET'];
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function env(extra = {}) { for (const k of ENV_KEYS) delete process.env[k]; Object.assign(process.env, extra); }
const assert = (c, m) => { if (!c) throw new Error(m || '期待と違います'); };
const SECRET = 's3cr3t-'.padEnd(40, 'x');
const GOOD = { URL: 'https://example.netlify.app', INTERNAL_FUNCTION_SECRET: SECRET };

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return handler(url, init, calls.length); };
  f.calls = calls;
  return f;
}
const res = (status, text = '') => ({ status, text: async () => text });
async function rejects(f, includes, label) {
  try { await f(); } catch (err) {
    if (includes && !String(err.message).includes(includes)) throw new Error(`${label || ''} 文言に「${includes}」が無い: ${err.message}`);
    return err;
  }
  throw new Error(`${label || ''}失敗するはずが、成功しました`);
}

test('202 なら成功。URL・メソッド・ヘッダー・本文・リダイレクトしない設定・タイムアウト用の signal が、決めたとおり', async () => {
  env(GOOD);
  const f = fakeFetch(() => res(202));
  const r = await I().callInternal('publish', { publication_id: 'p1' }, { fetchImpl: f });
  assert(r.ok === true && r.status === 202 && r.function === 'sns-publish-background', JSON.stringify(r));
  const { url, init } = f.calls[0];
  assert(url === 'https://example.netlify.app/.netlify/functions/sns-publish-background', url);
  assert(init.method === 'POST' && init.headers['X-Internal-Secret'] === SECRET && init.headers['Content-Type'] === 'application/json', 'ヘッダー');
  assert(JSON.parse(init.body).publication_id === 'p1', '本文');
  assert(init.redirect === 'error' && init.signal && typeof init.signal.aborted === 'boolean', 'redirect / signal');
  const r2 = await I().callInternal('insights', undefined, { fetchImpl: fakeFetch(() => res(202)) });
  assert(r2.function === 'sns-insights-sync-background', '本文なしでも呼べる');
});

test('宛先: URL を優先。URL が無ければ SITE_URL。末尾のスラッシュは整える。どちらも無ければ、通信せずに止める', async () => {
  env({ URL: 'http://localhost:8888//', SITE_URL: 'https://syudoku.com', INTERNAL_FUNCTION_SECRET: SECRET });
  let f = fakeFetch(() => res(202));
  await I().callInternal('render', {}, { fetchImpl: f });
  assert(f.calls[0].url === 'http://localhost:8888/.netlify/functions/sns-render-background', f.calls[0].url);
  env({ SITE_URL: 'https://syudoku.com/', INTERNAL_FUNCTION_SECRET: SECRET });
  f = fakeFetch(() => res(202));
  await I().callInternal('render', {}, { fetchImpl: f });
  assert(f.calls[0].url === 'https://syudoku.com/.netlify/functions/sns-render-background', f.calls[0].url);
  env({ INTERNAL_FUNCTION_SECRET: SECRET });
  f = fakeFetch(() => res(202));
  await rejects(() => I().callInternal('render', {}, { fetchImpl: f }), 'URL');
  assert(f.calls.length === 0, '通信しています');
});

test('呼べるのは4つの名前だけ。それ以外（値の名前・プロトタイプの名前・空・型違い）は、通信せずに例外', async () => {
  env(GOOD);
  for (const name of ['generate', 'render', 'publish', 'insights']) {
    const f = fakeFetch(() => res(202));
    await I().callInternal(name, {}, { fetchImpl: f });
    assert(f.calls.length === 1, name);
  }
  for (const bad of ['sns-publish-background', 'send-weekly', 'sns-admin', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '', ' publish', 'Publish', undefined, null, 1, ['publish'], { publish: 1 }]) {
    const f = fakeFetch(() => res(202));
    await rejects(() => I().callInternal(bad, {}, { fetchImpl: f }), '不明な内部関数', `名前 ${JSON.stringify(bad)}`);
    assert(f.calls.length === 0, `通信しています: ${JSON.stringify(bad)}`);
  }
  assert(JSON.stringify(Object.keys(I().INTERNAL_FUNCTIONS)) === JSON.stringify(['generate', 'render', 'publish', 'insights']), '4つ');
});

test('秘密が未設定・空・31字なら、呼ぶ前に止める（通信しない）。32字なら通る', async () => {
  for (const secret of [undefined, '', 'short', 'x'.repeat(31)]) {
    env({ URL: GOOD.URL, ...(secret === undefined ? {} : { INTERNAL_FUNCTION_SECRET: secret }) });
    const f = fakeFetch(() => res(202));
    const err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: f }), 'INTERNAL_FUNCTION_SECRET', `秘密 ${JSON.stringify(secret)}`);
    assert(f.calls.length === 0, '通信しています');
    assert(!secret || !err.message.includes(secret), '秘密が文言に入っています');
  }
  env({ URL: GOOD.URL, INTERNAL_FUNCTION_SECRET: 'x'.repeat(32) });
  const f = fakeFetch(() => res(202));
  await I().callInternal('publish', {}, { fetchImpl: f });
  assert(f.calls.length === 1, '32字は通る');
  assert(I().MIN_SECRET_LENGTH === 32, '最小の長さ');
});

test('202 以外は、すべてエラー（200・201・204・3xx・4xx・5xx）。状態と関数名を文言に入れる', async () => {
  env(GOOD);
  for (const status of [200, 201, 204, 301, 302, 400, 401, 403, 404, 409, 429, 500, 502, 503]) {
    const err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: fakeFetch(() => res(status)) }), `HTTP ${status}`, `status ${status}`);
    assert(err.message.includes('sns-publish-background'), err.message);
  }
});

test('失敗の文言に、秘密を含めない（応答の本文・通信エラーの文に秘密が入っていても伏せる）。本文は短く切る', async () => {
  env(GOOD);
  let err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: fakeFetch(() => res(401, `Unauthorized: got header ${SECRET} (${SECRET})`)) }), 'HTTP 401');
  assert(!err.message.includes(SECRET) && err.message.includes('***'), err.message);
  err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: async () => { throw new Error(`connect ECONNREFUSED while sending ${SECRET}`); } }), '通信エラー');
  assert(!err.message.includes(SECRET) && err.message.includes('ECONNREFUSED'), err.message);
  err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: fakeFetch(() => res(500, 'x'.repeat(5000))) }), 'HTTP 500');
  assert(err.message.length < 400, `文言が長い: ${err.message.length}`);
  err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: fakeFetch(() => ({ status: 500, text: async () => { throw new Error('read failed'); } })) }), 'HTTP 500');
  assert(!err.message.includes('read failed'), '本文が読めなくても、状態は伝える');
  // 宛先のURLに秘密が混ざる設定でも、文言から伏せる
  env({ URL: `https://example.com/${SECRET}`, INTERNAL_FUNCTION_SECRET: SECRET });
  err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: async (u) => { throw new Error(`failed ${u}`); } }), '通信エラー');
  assert(!err.message.includes(SECRET), err.message);
});

test('タイムアウト: 既定は10秒。応答が無ければ中断して例外（signal が abort される）。時間内なら、タイマーは残らない', async () => {
  env(GOOD);
  assert(I().TIMEOUT_MS === 10000, `既定 ${I().TIMEOUT_MS}`);
  let aborted = false;
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })); }));
  const t0 = Date.now();
  const err = await rejects(() => I().callInternal('publish', {}, { fetchImpl: hang, timeoutMs: 80 }), '応答がありませんでした');
  assert(aborted && Date.now() - t0 < 1500 && err.message.includes('sns-publish-background'), `abort=${aborted} ${Date.now() - t0}ms`);
  // 本物の fetch の既定値でも、10秒のタイマーが設定される（偽の setTimeout で確認）
  const realSet = global.setTimeout; const realClear = global.clearTimeout;
  const seen = []; let cleared = 0;
  global.setTimeout = (fn, ms) => { seen.push(ms); return realSet(fn, ms); };
  global.clearTimeout = (t) => { cleared++; return realClear(t); };
  try { await I().callInternal('publish', {}, { fetchImpl: fakeFetch(() => res(202)) }); } finally { global.setTimeout = realSet; global.clearTimeout = realClear; }
  assert(seen.includes(10000) && cleared >= 1, `タイマー ${JSON.stringify(seen)} / 解除 ${cleared}`);
  // 失敗したときも、タイマーを解除する
  global.clearTimeout = (t) => { cleared++; return realClear(t); };
  cleared = 0;
  try { await rejects(() => I().callInternal('publish', {}, { fetchImpl: fakeFetch(() => res(500)) }), 'HTTP 500'); } finally { global.clearTimeout = realClear; }
  assert(cleared >= 1, '失敗のときも解除する');
});

(async () => {
  let failed = 0;
  console.log('■ callInternal の検証');
  for (const t of tests) {
    try { await t.f(); console.log(`  PASS  ${t.name}`); } catch (err) { failed++; console.log(`  FAIL  ${t.name}\n        → ${err.message}`); } finally { env(Object.fromEntries(Object.entries(ORIGINAL).filter(([, v]) => v !== undefined))); }
  }
  console.log(`\n  ${tests.length - failed}/${tests.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);
  process.exit(failed ? 1 : 0);
})();
