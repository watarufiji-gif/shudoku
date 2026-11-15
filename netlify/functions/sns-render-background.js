'use strict';

/**
 * POST /.netlify/functions/sns-render-background   （Netlify Background Function）
 * body: { post_id }
 * 認証: INTERNAL_FUNCTION_SECRET（X-Internal-Secret）または管理者の Bearer
 *
 * 文言を直したあとの画像の作り直し。本体は lib/sns-render-job.js。ここは認証と引数の確認をして呼ぶだけ。
 */

const { checkAdminOrInternal, unauthorized } = require('./lib/auth');
const { getSupabase } = require('./lib/supabase');
const { MissingEnvError, missingEnvResponse } = require('./lib/env');
const { runRenderJob } = require('./lib/sns-render-job');

async function handle(event, deps = {}) {
  const d = { getSupabase, runRenderJob, ...deps };
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  if (!checkAdminOrInternal(event)) return unauthorized();

  let postId;
  try {
    ({ post_id: postId } = JSON.parse(event.body || '{}'));
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'リクエストが不正です。' }) };
  }
  if (!postId) return { statusCode: 400, body: JSON.stringify({ error: 'post_id は必須です。' }) };

  try {
    const result = await d.runRenderJob({ supabase: d.getSupabase(), postId });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
  } catch (err) {
    if (err instanceof MissingEnvError) return missingEnvResponse(err);
    console.error('[sns-render-background] error:', err.message);
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: err.message }) };
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
