'use strict';

/**
 * Instagram と Threads の長期アクセストークンを更新する（60日有効。毎週月曜に実行し、期限を延ばし続ける）。
 * sns-token-refresh.js（Scheduled Function）から呼ぶ。旧 instagram-token-refresh.js は、Phase 7 で消すまで、触らない。
 *
 * 方針:
 *   ・トークンが未設定 … 何もしない（ログだけ。メールしない）
 *   ・発行から24時間たっていない（Threads の制約。両方に適用）… エラーにせず、スキップ
 *   ・更新できたら、新しいトークンと期限（*_access_token_expires_at）を保存する
 *   ・更新に失敗しても、現行のトークンが有効なら、そのまま使える。ただし、残り14日以下（期限が不明な場合も）なら、メールで知らせる
 *   ・SNS_DRY_RUN=true のときは、API も保存もしない（本物のトークンを、誤って更新しないため）
 *   ・トークンの値を、ログ・メール・戻り値に出さない（エラー文に含まれていた場合も伏せる）
 * 媒体ごとに独立して処理する（片方が失敗しても、もう片方は続ける）。
 */

const instagram = require('./instagram');
const threads = require('./threads');
const tokens = require('./tokens');
const notify = require('./notify');
const { isDryRun, dryRunLog } = require('./dry-run');

const PLATFORMS = ['instagram', 'threads'];
const MIN_AGE_MS = 24 * 60 * 60 * 1000; // 発行から24時間
const NEW_TOKEN_LIFETIME_MS = 60 * 24 * 60 * 60 * 1000; // 長期トークンの有効期間（60日）
const WARN_DAYS = 14; // 残りがこの日数以下で更新に失敗したら、メール

/** 発行からの経過時間の目安（期限から逆算したものと、保存時刻のうち、短いほう）。分からなければ Infinity。 */
function tokenAgeMs(record, now) {
  const ages = [];
  if (record.expiresAt) {
    const exp = new Date(record.expiresAt).getTime();
    if (!Number.isNaN(exp)) ages.push(now.getTime() - (exp - NEW_TOKEN_LIFETIME_MS));
  }
  if (record.storedAt) {
    const stored = new Date(record.storedAt).getTime();
    if (!Number.isNaN(stored)) ages.push(now.getTime() - stored);
  }
  return ages.length ? Math.min(...ages) : Infinity;
}

/** メッセージから、トークンの値と access_token=… を伏せる。 */
function scrub(message, secrets = []) {
  let out = String(message == null ? '' : message).replace(/(access_token=)[^&\s"']+/gi, '$1***');
  for (const s of secrets) if (s && String(s).length >= 8) out = out.split(String(s)).join('***');
  return out.slice(0, 300);
}

/** 1つの媒体を更新する。戻り値にトークンの値は含めない。 */
async function refreshPlatform({ supabase, platform, now = new Date(), deps = {} }) {
  const d = { instagram, threads, tokens, notify, ...deps };
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  const client = platform === 'threads' ? d.threads : d.instagram;

  let record;
  try {
    record = await d.tokens.getTokenRecord(supabase, platform, now);
  } catch (err) {
    console.error(`[token-refresh] ${label}: トークンの情報を読み込めませんでした: ${scrub(err.message)}`);
    return { platform, outcome: 'failed', reason: 'トークンの情報を読み込めませんでした', notified: false };
  }

  if (!record.token) {
    console.log(`[token-refresh] ${label}: トークンが未設定です。何もしません。`);
    return { platform, outcome: 'no_token', notified: false };
  }

  const base = { platform, daysLeft: record.daysLeft, expiresAt: record.expiresAt };

  if (isDryRun()) {
    dryRunLog(`${label} のトークン更新（実行しない）`, { daysLeft: record.daysLeft });
    return { ...base, outcome: 'dry_run', notified: false };
  }

  const ageMs = tokenAgeMs(record, now);
  if (ageMs < MIN_AGE_MS) {
    console.log(`[token-refresh] ${label}: 発行から24時間たっていないため、更新しません（経過 約${Math.floor(ageMs / 3600000)}時間）。`);
    return { ...base, outcome: 'too_new', notified: false };
  }

  const fail = async (reason) => {
    const message = scrub(reason, [record.token]);
    console.error(`[token-refresh] ${label}: 更新に失敗しました: ${message}`);
    // 期限が近い（残り14日以下・期限切れ）、または期限が不明のときだけ、メールで知らせる
    const urgent = record.daysLeft === null || record.daysLeft <= WARN_DAYS;
    if (urgent) {
      await d.notify.notifyTokenRefreshFailure({ platform, daysLeft: record.daysLeft, expiresAt: record.expiresAt, reason: message });
    }
    return { ...base, outcome: 'failed', reason: message, notified: urgent };
  };

  let refreshed;
  try {
    refreshed = await client.refreshLongLivedToken(record.token);
  } catch (err) {
    return fail(err.message);
  }
  if (!refreshed || !refreshed.accessToken || !refreshed.expiresInSeconds) {
    return fail('更新のレスポンスに、新しいトークンまたは有効期間がありませんでした。');
  }

  const expiresAt = new Date(now.getTime() + refreshed.expiresInSeconds * 1000);
  try {
    await d.tokens.saveToken(supabase, platform, refreshed.accessToken, expiresAt);
  } catch (err) {
    // 新しいトークンを保存できなかった。現行のトークンは、そのまま残る
    return fail(`更新したトークンを保存できませんでした: ${err.message}`);
  }
  console.log(`[token-refresh] ${label}: 更新しました。次回の失効予定: ${expiresAt.toISOString()}`);
  return { platform, outcome: 'refreshed', daysLeft: Math.floor(refreshed.expiresInSeconds / 86400), expiresAt: expiresAt.toISOString(), notified: false };
}

/** Instagram と Threads の両方を、独立に更新する。 */
async function refreshAll({ supabase, now = new Date(), deps = {} }) {
  const results = [];
  for (const platform of PLATFORMS) {
    try {
      results.push(await refreshPlatform({ supabase, platform, now, deps }));
    } catch (err) {
      console.error(`[token-refresh] ${platform}: 想定外のエラー: ${scrub(err.message)}`);
      results.push({ platform, outcome: 'failed', reason: scrub(err.message), notified: false });
    }
  }
  return results;
}

module.exports = { PLATFORMS, MIN_AGE_MS, WARN_DAYS, tokenAgeMs, scrub, refreshPlatform, refreshAll };
