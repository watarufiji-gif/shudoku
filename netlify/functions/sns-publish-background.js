'use strict';

/**
 * POST /.netlify/functions/sns-publish-background   （Netlify Background Function。最大15分）
 * body: { publication_id, force? }
 * 認証: INTERNAL_FUNCTION_SECRET（X-Internal-Secret）または管理者の Bearer
 *
 * 公開の本体は lib/sns-publish-job.js（lib/publish.js の publishOne）。ここは認証と引数の確認をして呼ぶだけ。
 * force（再試行の上限を超えた failed も取る）は、**内部の秘密つきの呼び出しのときだけ**受け付ける。
 * 管理者が直接 force を指定しても通らない（force は、sns-admin の force_republish が確認の文言を検証したあとにだけ渡る）。
 * 結果は、DB の sns_publications に書かれる（呼び出し元は待たない）。
 */

const { checkAdminOrInternal, checkInternal, unauthorized } = require('./lib/auth');
const { getSupabase } = require('./lib/supabase');
const { MissingEnvError, missingEnvResponse } = require('./lib/env');
const { runPublishJob } = require('./lib/sns-publish-job');

async function handle(event, deps = {}) {
  const d = { getSupabase, runPublishJob, ...deps };
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  if (!checkAdminOrInternal(event)) return unauthorized();

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'リクエストが不正です。' }) };
  }
  if (!body.publication_id) return { statusCode: 400, body: JSON.stringify({ error: 'publication_id は必須です。' }) };
  const force = body.force === true && checkInternal(event);

  try {
    const result = await d.runPublishJob({ supabase: d.getSupabase(), publicationId: body.publication_id, force });
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
  } catch (err) {
    if (err instanceof MissingEnvError) return missingEnvResponse(err);
    console.error('[sns-publish-background] error:', err.message);
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: err.message }) };
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
