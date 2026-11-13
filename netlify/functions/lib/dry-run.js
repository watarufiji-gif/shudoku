'use strict';

/**
 * SNS_DRY_RUN（SNS投稿専用。メール送信用の既存 DRY_RUN とは別）。
 * SNS_DRY_RUN=true のとき：
 *   ・Meta API へのPOST（コンテナ作成・公開）は送らず、送るはずだった内容をログに出す
 *   ・ダミーID dryrun_<uuid> を返す
 *   ・Resend のメール通知も送らない（ログのみ）
 *   ・GET（状態確認・数字の取得）は実行してよい（ただし dryrun_ のIDに対しては行わない）
 * 本番で SNS_DRY_RUN が未設定なら通常動作。
 */

const { randomUUID } = require('node:crypto');

function isDryRun() {
  return process.env.SNS_DRY_RUN === 'true';
}

function dryRunId() {
  return `dryrun_${randomUUID()}`;
}

function isDryRunId(id) {
  return typeof id === 'string' && id.startsWith('dryrun_');
}

// ログに出してはいけない値（トークン・秘密・パスワード）を伏せる
const SECRET_KEY_RE = /token|secret|key|password|authorization|credential/i;

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY_RE.test(k) ? '***' : redact(v);
    return out;
  }
  if (typeof value === 'string') return value.replace(/(access_token=)[^&\s"]+/g, '$1***');
  return value;
}

/** 送るはずだった内容をログに出す（トークンは伏せる）。 */
function dryRunLog(label, payload) {
  console.log(`[SNS_DRY_RUN] ${label}`, JSON.stringify(redact(payload === undefined ? {} : payload)));
}

module.exports = { isDryRun, dryRunId, isDryRunId, dryRunLog, redact };
