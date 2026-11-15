'use strict';

/**
 * 内部呼び出し（スケジュール関数 → *-background 関数）のインターフェース。
 *
 * ★ Background Functions が使えるか（Netlifyのプラン）の確認がとれるまで、中身は作り込まない。
 *    ここで決めてあるのは、関数の名前と、呼び出しの形（URL・ヘッダー・本文）だけ。
 *    callInternal は、確認がとれるまでは未実装のまま（呼ぶとエラー）にしてある。
 *
 * URL は process.env.URL（Netlify が付ける。netlify dev では localhost）を使い、SITE_URL は使わない。
 * URL が無ければエラーで止める（v1.1 #3）。認証は X-Internal-Secret（INTERNAL_FUNCTION_SECRET、32字以上）。
 */

const { MissingEnvError, requireEnv } = require('./env');

// 呼び出す background 関数の名前（Phase 3〜4 で作る）
const INTERNAL_FUNCTIONS = {
  generate: 'sns-generate-background',
  render: 'sns-render-background',
  publish: 'sns-publish-background',
  insights: 'sns-insights-sync-background',
};

/**
 * 呼び出しの形を組み立てる（通信はしない）。
 *   name … INTERNAL_FUNCTIONS のキー（'generate' | 'render' | 'publish'）
 *   payload … JSONで送る内容（例: { publication_id } ）
 */
function buildInternalRequest(name, payload) {
  const fn = INTERNAL_FUNCTIONS[name];
  if (!fn) throw new Error(`不明な内部関数です: ${name}`);
  const env = requireEnv(['URL', 'INTERNAL_FUNCTION_SECRET']);
  if (env.INTERNAL_FUNCTION_SECRET.length < 32) {
    throw new MissingEnvError(['INTERNAL_FUNCTION_SECRET（32字以上）']);
  }
  return {
    url: `${env.URL.replace(/\/$/, '')}/.netlify/functions/${fn}`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': env.INTERNAL_FUNCTION_SECRET },
    body: JSON.stringify(payload || {}),
  };
}

/** background 関数を呼ぶ（成功すると 202 が返る）。★未実装：Background Functions の確認待ち。 */
async function callInternal() {
  throw new Error('callInternal は未実装です（Background Functions の利用可否の確認待ち。v1.1 #8）。');
}

module.exports = { INTERNAL_FUNCTIONS, buildInternalRequest, callInternal };
