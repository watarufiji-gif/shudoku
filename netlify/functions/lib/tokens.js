'use strict';

/**
 * Instagram / Threads の長期アクセストークンと有効期限（app_settings テーブル）。
 * キー名は既存コードに合わせる（v1.1 #2）:
 *   ig_access_token / ig_access_token_expires_at
 *   threads_access_token / threads_access_token_expires_at
 * トークンの値そのものを、ログ・エラーメッセージ・戻り値の説明文に出さない。
 */

const { getSetting, setSetting } = require('./app-settings');

const KEYS = {
  instagram: { token: 'ig_access_token', expiresAt: 'ig_access_token_expires_at', label: 'Instagram' },
  threads: { token: 'threads_access_token', expiresAt: 'threads_access_token_expires_at', label: 'Threads' },
};

class TokenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TokenError';
  }
}

function keysFor(platform) {
  const k = KEYS[platform];
  if (!k) throw new Error(`不明なプラットフォームです: ${platform}`);
  return k;
}

/** 期限までの日数（切り捨て。期限切れなら 0 以下）。期限が不明なら null。 */
function daysUntil(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  const t = new Date(expiresAt).getTime();
  if (Number.isNaN(t)) return null;
  return Math.floor((t - now.getTime()) / (24 * 60 * 60 * 1000));
}

/** { token, expiresAt, daysLeft }。未設定なら token は null。 */
async function getToken(supabase, platform, now = new Date()) {
  const k = keysFor(platform);
  const token = await getSetting(supabase, k.token);
  const expiresAt = await getSetting(supabase, k.expiresAt);
  return { token: token || null, expiresAt: expiresAt || null, daysLeft: daysUntil(expiresAt, now) };
}

/**
 * { token, expiresAt, daysLeft, storedAt }。storedAt は、トークンの行の updated_at（保存・更新した時刻）。
 * トークンの発行からの経過時間（Threads は発行から24時間以上たったものだけ更新できる）の目安に使う。
 */
async function getTokenRecord(supabase, platform, now = new Date()) {
  const k = keysFor(platform);
  const { data, error } = await supabase.from('app_settings').select('value, updated_at').eq('key', k.token).maybeSingle();
  if (error) throw error;
  const expiresAt = await getSetting(supabase, k.expiresAt);
  return {
    token: data && data.value ? data.value : null,
    expiresAt: expiresAt || null,
    daysLeft: daysUntil(expiresAt, now),
    storedAt: data && data.updated_at ? data.updated_at : null,
  };
}

/** 投稿に使うトークンを返す。未設定・期限切れなら TokenError。 */
async function requireToken(supabase, platform, now = new Date()) {
  const k = keysFor(platform);
  const { token, expiresAt, daysLeft } = await getToken(supabase, platform, now);
  if (!token) {
    throw new TokenError(
      `${k.label}のアクセストークンが未設定です。app_settings テーブルに ${k.token} を登録してください。`
    );
  }
  if (expiresAt && daysLeft !== null && daysLeft < 0) {
    throw new TokenError(
      `${k.label}のアクセストークンの有効期限が切れています（${expiresAt}）。トークンを再発行して ${k.token} を更新してください。`
    );
  }
  return token;
}

/** 更新後のトークンと有効期限を保存する。 */
async function saveToken(supabase, platform, token, expiresAt) {
  const k = keysFor(platform);
  await setSetting(supabase, k.token, token);
  if (expiresAt) await setSetting(supabase, k.expiresAt, new Date(expiresAt).toISOString());
}

module.exports = { KEYS, TokenError, daysUntil, getToken, getTokenRecord, requireToken, saveToken };
