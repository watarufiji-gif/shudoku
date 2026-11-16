'use strict';

/**
 * 管理画面用の操作 API（管理者の Bearer が必要。内部の秘密では呼べない）。
 *
 *   POST /.netlify/functions/sns-admin   body: { action, ... }
 *     update_draft / approve / unapprove / schedule / publish_now / cancel_schedule /
 *     force_republish / resolve_as_published
 *     （表示用の読み取り）list_drafts / poll_status / list_publications / settings_status / connection_test
 *
 * ルール（承認していない下書きは必ず拒否、確認の文言など）は lib/sns-admin-actions.js。
 * 結果は { ok: true, ... } か { error, ... }（400 入力の不備 / 404 / 409 状態が合わない / 503 起動できない）。
 */

const { checkAuth, unauthorized } = require('./lib/auth');
const { getSupabase } = require('./lib/supabase');
const { MissingEnvError, missingEnvResponse } = require('./lib/env');
const { runAction, HttpError } = require('./lib/sns-admin-actions');

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function handle(event, deps = {}) {
  const d = { getSupabase, now: new Date(), actionDeps: {}, ...deps };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  if (!checkAuth(event)) return unauthorized();

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return json(400, { error: 'リクエストが不正です。' });
  }
  if (!body || typeof body.action !== 'string') return json(400, { error: 'action は必須です。' });

  try {
    const { status, body: out } = await runAction(d.getSupabase(), body.action, body, { now: d.now, deps: d.actionDeps });
    return json(status, out);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message, ...err.extra });
    if (err instanceof MissingEnvError) return missingEnvResponse(err);
    console.error('[sns-admin] error:', err.message);
    return json(500, { error: err.message });
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
