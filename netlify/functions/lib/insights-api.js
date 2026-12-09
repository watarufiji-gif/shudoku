'use strict';

/**
 * Instagram / Threads のインサイト（数字）の API を呼ぶときの、共通の部品。
 *   ・応答の読み取り（data[].name と、values[].value / total_value.value / link_total_values）
 *   ・認証エラー（トークンの無効・権限の取り消しなど）の判定
 *   ・1回のリクエストが失敗したら、1指標ずつ取り直す（非対応の指標が1つ混ざると、リクエスト全体が失敗するため）
 */

// 認証・権限のエラー（トークンの無効化、パスワードの変更、アプリの権限の取り消しなど）
const AUTH_ERROR_CODES = new Set([10, 102, 190, 458, 459, 460, 463, 467]);

function isAuthError(err) {
  if (!err) return false;
  if (err.status === 401) return true;
  const code = err.details && err.details.error && err.details.error.code;
  if (typeof code !== 'number') return false;
  return AUTH_ERROR_CODES.has(code) || (code >= 200 && code <= 299);
}

/** エラー文から、トークンを伏せる。 */
function scrubMessage(message) {
  return String(message == null ? '' : message).replace(/(access_token=)[^&\s"']+/gi, '$1***').slice(0, 300);
}

/**
 * インサイトの応答を読む。
 *   values … { 指標名: 数値 }（累計・合計の値）
 *   links  … { 指標名: [{ link_url, value }] }（clicks など、リンクごとの値）
 */
function parseInsights(json) {
  const values = {};
  const links = {};
  for (const item of (json && json.data) || []) {
    if (!item || !item.name) continue;
    if (Array.isArray(item.link_total_values)) {
      links[item.name] = item.link_total_values.map((l) => ({ link_url: l.link_url, value: Number(l.value) || 0 }));
      continue;
    }
    let v;
    if (item.total_value && item.total_value.value !== undefined) v = item.total_value.value;
    else if (Array.isArray(item.values) && item.values.length) {
      // 時系列は、期間の値を合計する（1日の窓なら、1件）
      v = item.values.reduce((sum, x) => sum + (typeof x.value === 'number' ? x.value : 0), 0);
    }
    if (typeof v === 'number') values[item.name] = v;
  }
  return { values, links };
}

// 一時的なエラー（通信の失敗・429・5xx）は、少し待って1回だけやり直す
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RETRY_DELAY_MS = 1000;

function isTransient(err) {
  if (!err) return false;
  if (TRANSIENT_STATUS.has(err.status)) return true;
  return err.name === 'TypeError' && /fetch failed/i.test(err.message || '');
}

async function requestWithRetry(request, list, sleep) {
  try {
    return await request(list);
  } catch (err) {
    if (!isTransient(err)) throw err;
    await sleep(RETRY_DELAY_MS);
    return request(list);
  }
}

/**
 * request(metrics: string[]) → 応答の JSON を返す関数。まとめて取り、失敗したら1指標ずつ取り直す。
 * 認証エラーは、その場で投げる（取り直しても無駄なため）。一時的なエラーは、1回だけやり直す。
 * 戻り値: { values, links, errors: { 指標名: 理由 }, responses: [応答の JSON…] }（応答は、そのまま raw に残す）
 */
/**
 * 応答を raw に残す前に、秘密を取り除く。API の応答の paging.next / previous には、アクセストークン入りの URL が入っている
 * （そのまま DB に保存すると、トークンが漏れる）。paging は丸ごと捨て、文字列に access_token=… があれば伏せる。
 * 元の応答は変えず、複製を返す。
 */
function scrubResponse(value) {
  if (Array.isArray(value)) return value.map(scrubResponse);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'paging' || k === 'access_token') continue;
      out[k] = scrubResponse(v);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(/(access_token=)[^&\s"]+/g, '$1***');
  return value;
}

async function fetchWithFallback({ request: rawRequest, metrics, sleep = defaultSleep }) {
  const request = (list) => requestWithRetry(rawRequest, list, sleep);
  const values = {};
  const links = {};
  const errors = {};
  const responses = [];
  const absorb = (json) => {
    responses.push(scrubResponse(json));
    const p = parseInsights(json);
    Object.assign(values, p.values);
    Object.assign(links, p.links);
  };
  try {
    absorb(await request(metrics));
    for (const m of metrics) if (!(m in values) && !(m in links)) errors[m] = '応答に、この指標が含まれていませんでした。';
  } catch (err) {
    if (isAuthError(err)) throw err;
    for (const m of metrics) {
      try {
        absorb(await request([m]));
        if (!(m in values) && !(m in links)) errors[m] = '応答に、この指標が含まれていませんでした。';
      } catch (err2) {
        if (isAuthError(err2)) throw err2;
        errors[m] = scrubMessage(err2.message);
      }
    }
  }
  return { values, links, errors, responses };
}

module.exports = { AUTH_ERROR_CODES, RETRY_DELAY_MS, isTransient, isAuthError, scrubMessage, parseInsights, scrubResponse, fetchWithFallback };
