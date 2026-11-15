'use strict';

/**
 * POST /.netlify/functions/sns-generate-background   （Netlify Background Function。最大15分）
 * body: { post_id, skip_research? }
 * 認証: INTERNAL_FUNCTION_SECRET（X-Internal-Secret）または管理者の Bearer
 *
 * 生成の本体は lib/sns-generate-job.js。ここは、認証と引数の確認をして呼ぶだけの薄い入口
 * （Background Functions が使えない場合は、同じ runGenerateJob を別の入口から呼ぶ）。
 * 結果は、DB の sns_posts.gen_status / gen_error に書かれる（呼び出し元は待たない）。
 */

const { checkAdminOrInternal, unauthorized } = require('./lib/auth');
const { getSupabase } = require('./lib/supabase');
const { MissingEnvError, missingEnvResponse } = require('./lib/env');
const { runGenerateJob } = require('./lib/sns-generate-job');

/** 本体。テストでは deps（getSupabase / runGenerateJob）を差し替える。 */
async function handle(event, deps = {}) {
  const d = { getSupabase, runGenerateJob, ...deps };
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  if (!checkAdminOrInternal(event)) return unauthorized();

  let postId;
  let skipResearch;
  try {
    ({ post_id: postId, skip_research: skipResearch } = JSON.parse(event.body || '{}'));
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'リクエストが不正です。' }) };
  }
  if (!postId) return { statusCode: 400, body: JSON.stringify({ error: 'post_id は必須です。' }) };

  try {
    const result = await d.runGenerateJob({ supabase: d.getSupabase(), postId, skipResearch: Boolean(skipResearch) });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
  } catch (err) {
    if (err instanceof MissingEnvError) return missingEnvResponse(err);
    console.error('[sns-generate-background] error:', err.message);
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: err.message }) };
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
