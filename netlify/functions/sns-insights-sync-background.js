'use strict';

/**
 * POST /.netlify/functions/sns-insights-sync-background   （Netlify Background Function）
 * body: { publication_ids: [...] }   （最大50件。20秒で終わらなかった分を、sns-insights-sync が渡す）
 * 認証: INTERNAL_FUNCTION_SECRET（X-Internal-Secret）または管理者の Bearer
 *
 * 本体は lib/sns-insights.js の runInsightsSync。ここは認証と引数の確認をして呼ぶだけの薄い入口
 * （Background Functions が使えない場合は、同じ runInsightsSync を GitHub Actions の毎日の実行から、直接呼べる）。
 * 渡された公開の分だけを処理する（アカウント単位の取得・認証エラーの状態の更新は、メインの実行だけが行う）。
 */

const { checkAdminOrInternal, unauthorized } = require('./lib/auth');
const { getSupabase } = require('./lib/supabase');
const { MissingEnvError, missingEnvResponse } = require('./lib/env');
const { runInsightsSync } = require('./lib/sns-insights');

const MAX_IDS = 50;
const BACKGROUND_DEADLINE_MS = 12 * 60 * 1000;

async function handle(event, deps = {}) {
  const d = { getSupabase, runInsightsSync, ...deps };
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  if (!checkAdminOrInternal(event)) return unauthorized();

  let ids;
  try {
    ({ publication_ids: ids } = JSON.parse(event.body || '{}'));
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'リクエストが不正です。' }) };
  }
  if (!Array.isArray(ids) || !ids.length || ids.some((x) => typeof x !== 'string')) {
    return { statusCode: 400, body: JSON.stringify({ error: 'publication_ids（1件以上の文字列の配列）は必須です。' }) };
  }
  if (ids.length > MAX_IDS) return { statusCode: 400, body: JSON.stringify({ error: `publication_ids は最大${MAX_IDS}件です。` }) };

  try {
    const result = await d.runInsightsSync({ supabase: d.getSupabase(), publicationIds: ids, deadlineMs: BACKGROUND_DEADLINE_MS });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
  } catch (err) {
    if (err instanceof MissingEnvError) return missingEnvResponse(err);
    console.error('[sns-insights-sync-background] error:', err.message);
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: err.message }) };
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
