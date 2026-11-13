'use strict';

const { timingSafeEqual } = require('node:crypto');

// admin.js / admin-stats.js と同じ認証方式（ADMIN_PASSWORD をBearerトークンとして使う）。
function checkAuth(event) {
  const password = process.env.ADMIN_PASSWORD || '';
  if (!password) return false;
  const provided = (event.headers['authorization'] || event.headers['Authorization'] || '').replace(
    /^Bearer\s+/,
    ''
  );
  if (!provided) return false;
  try {
    return timingSafeEqual(Buffer.from(provided), Buffer.from(password));
  } catch {
    return false;
  }
}

function unauthorized() {
  return {
    statusCode: 401,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: 'Unauthorized' }),
  };
}

// ── 内部呼び出し（スケジュール関数 → background関数） ──────────────────────
// INTERNAL_FUNCTION_SECRET（32字以上）を X-Internal-Secret ヘッダーで送る。
// 短すぎる・未設定のときは、常に拒否する（弱い秘密で内部呼び出しを許してしまわないため）。
const MIN_INTERNAL_SECRET_LENGTH = 32;

function getHeader(event, name) {
  const headers = (event && event.headers) || {};
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key] || '';
  }
  return '';
}

function checkInternal(event) {
  const secret = process.env.INTERNAL_FUNCTION_SECRET || '';
  if (secret.length < MIN_INTERNAL_SECRET_LENGTH) return false;
  const provided = getHeader(event, 'x-internal-secret');
  if (!provided) return false;
  try {
    return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
  } catch {
    return false;
  }
}

/** 管理者の Bearer、または内部呼び出しの秘密のどちらか。 */
function checkAdminOrInternal(event) {
  return checkAuth(event) || checkInternal(event);
}

module.exports = { checkAuth, unauthorized, checkInternal, checkAdminOrInternal };
