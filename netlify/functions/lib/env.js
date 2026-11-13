'use strict';

/**
 * 環境変数の共通チェック。足りない変数があるときは、「どの変数がないか」を示して止める。
 * 文言は既存の「ANTHROPIC_API_KEY が未設定です（Netlify環境変数を確認してください）。」と同じ形式。
 */

class MissingEnvError extends Error {
  constructor(names) {
    super(`${names.join('、')} が未設定です（Netlify環境変数を確認してください）。`);
    this.name = 'MissingEnvError';
    this.missing = names;
  }
}

/** 必要な環境変数がそろっていれば { 名前: 値 } を返す。足りなければ MissingEnvError を投げる。 */
function requireEnv(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new MissingEnvError(missing);
  return Object.fromEntries(names.map((n) => [n, process.env[n]]));
}

/** 関数の戻り値（HTTPレスポンス）にする。どの変数が足りないかを error と missing に入れる。 */
function missingEnvResponse(err) {
  return {
    statusCode: 500,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: err.message, missing: err.missing }),
  };
}

module.exports = { MissingEnvError, requireEnv, missingEnvResponse };
