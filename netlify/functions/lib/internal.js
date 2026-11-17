'use strict';

/**
 * 内部呼び出し（スケジュール関数・管理画面 → *-background 関数）。
 *
 *   ・呼べるのは INTERNAL_FUNCTIONS の4つだけ（それ以外の名前は、通信する前に例外）
 *   ・宛先は process.env.URL（Netlify が付ける。netlify dev では localhost）、無ければ SITE_URL ＋ /.netlify/functions/<名前>
 *   ・X-Internal-Secret（INTERNAL_FUNCTION_SECRET、32字以上）を付けて POST。202 なら成功、それ以外はエラー
 *   ・fetch に10秒のタイムアウト。リダイレクトは辿らない（秘密のヘッダーを別の宛先へ送らないため）
 *   ・秘密が未設定・32字未満なら、呼ぶ前に止める。エラーの文言に、秘密を含めない
 *
 * Background Functions は、今のプラン（Free・クレジット方式）で使える（2026-11-17 に API で確認。v1.2 #35）。
 */

const { MissingEnvError } = require('./env');

// 呼び出す background 関数の名前
const INTERNAL_FUNCTIONS = {
  generate: 'sns-generate-background',
  render: 'sns-render-background',
  publish: 'sns-publish-background',
  insights: 'sns-insights-sync-background',
};

const TIMEOUT_MS = 10 * 1000;
const MIN_SECRET_LENGTH = 32;

const isInternalName = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(INTERNAL_FUNCTIONS, name);

/** エラー文などから、秘密の値を伏せる。 */
function scrubSecret(text, secret) {
  let out = String(text == null ? '' : text);
  if (secret) out = out.split(secret).join('***');
  return out;
}

/**
 * 呼び出しの形を組み立てる（通信はしない）。
 *   name … INTERNAL_FUNCTIONS のキー（'generate' | 'render' | 'publish' | 'insights'）
 *   payload … JSONで送る内容（例: { publication_id } ）
 */
function buildInternalRequest(name, payload) {
  if (!isInternalName(name)) throw new Error(`不明な内部関数です: ${String(name).slice(0, 40)}`);
  const base = process.env.URL || process.env.SITE_URL;
  if (!base) throw new MissingEnvError(['URL（または SITE_URL）']);
  const secret = process.env.INTERNAL_FUNCTION_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) throw new MissingEnvError([`INTERNAL_FUNCTION_SECRET（${MIN_SECRET_LENGTH}字以上）`]);
  return {
    url: `${base.replace(/\/+$/, '')}/.netlify/functions/${INTERNAL_FUNCTIONS[name]}`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': secret },
    body: JSON.stringify(payload || {}),
  };
}

/**
 * background 関数を呼ぶ。202 なら { ok: true, status: 202, function } を返し、それ以外は例外。
 * fetchImpl / timeoutMs は、テストで差し替える。
 */
async function callInternal(name, payload, { fetchImpl, timeoutMs = TIMEOUT_MS } = {}) {
  const req = buildInternalRequest(name, payload); // 名前・URL・秘密の確認は、ここで済ませる（通信の前）
  const secret = req.headers['X-Internal-Secret'];
  const fn = INTERNAL_FUNCTIONS[name];
  const doFetch = fetchImpl || fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    let res;
    try {
      res = await doFetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: controller.signal, redirect: 'error' });
    } catch (err) {
      if (timedOut) throw new Error(`内部関数の呼び出しに失敗しました（${fn}: ${Math.round(timeoutMs / 1000)}秒以内に応答がありませんでした）`);
      throw new Error(`内部関数の呼び出しに失敗しました（${fn}: 通信エラー: ${scrubSecret(err && err.message, secret).slice(0, 200)}）`);
    }
    if (res.status === 202) return { ok: true, status: 202, function: fn };
    let detail = '';
    try { detail = scrubSecret(await res.text(), secret).replace(/\s+/g, ' ').trim().slice(0, 200); } catch (_) { /* 本文が読めなくても、状態は伝える */ }
    throw new Error(`内部関数の呼び出しに失敗しました（${fn}: HTTP ${res.status}。202 以外は失敗として扱います）${detail ? `：${detail}` : ''}`);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { INTERNAL_FUNCTIONS, TIMEOUT_MS, MIN_SECRET_LENGTH, isInternalName, buildInternalRequest, callInternal };
