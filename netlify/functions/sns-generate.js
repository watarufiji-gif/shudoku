'use strict';

/**
 * 画面からの入口（管理者認証）。生成そのものは background 関数が行い、ここは行を作って起動するだけ。
 * ★ これは Anthropic API で文章を作る手動生成（API 課金あり）。通常の下書きは Cowork の Claude が書く（docs/sns-draft-contract.md）。
 *
 *   POST /.netlify/functions/sns-generate   body: { url, skipResearch? }
 *     → sns_posts に gen_status='generating' の行を作り、sns-generate-background を起動して { postId } を返す
 *   GET  /.netlify/functions/sns-generate?postId=...
 *     → 生成の状態 { postId, gen_status, gen_error, images, render_warnings, origin }（画面がポーリングする）
 */

const { checkAuth, unauthorized } = require('./lib/auth');
const { getSupabase } = require('./lib/supabase');
const { MissingEnvError, missingEnvResponse } = require('./lib/env');
const { isDryRun } = require('./lib/dry-run');
const { callInternal } = require('./lib/internal');
const { siteUrl } = require('./lib/books');

const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** 週読の自分のページ（https://syudoku.com/xxx.html または /xxx）なら、slug を取り出す。 */
function slugFromOwnUrl(url) {
  try {
    const u = new URL(url);
    if (u.origin !== new URL(siteUrl()).origin) return null;
    const m = u.pathname.match(/^\/([^/]+?)(?:\.html)?$/);
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}

/** 本体。テストでは deps（getSupabase / callInternal）を差し替える。 */
async function handle(event, deps = {}) {
  const d = { getSupabase, callInternal, ...deps };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, body: '' };
  if (!checkAuth(event)) return unauthorized();

  try {
    const supabase = d.getSupabase();

    if (event.httpMethod === 'GET') {
      const postId = event.queryStringParameters && event.queryStringParameters.postId;
      if (!postId) return json(400, { error: 'postId は必須です。' });
      const { data, error } = await supabase
        .from('sns_posts')
        .select('id, gen_status, gen_error, image_urls, render_warnings, origin, is_test')
        .eq('id', postId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) return json(404, { error: '下書きが見つかりません。' });
      return json(200, {
        postId: data.id,
        gen_status: data.gen_status,
        gen_error: data.gen_error,
        images: (data.image_urls || []).length,
        render_warnings: data.render_warnings || [],
        origin: data.origin,
      });
    }

    if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

    let url;
    let skipResearch;
    try {
      ({ url, skipResearch } = JSON.parse(event.body || '{}'));
    } catch {
      return json(400, { error: 'リクエストが不正です。' });
    }
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return json(400, { error: 'url は必須です（http(s):// から始まるURL）。' });

    const { data: row, error: insertErr } = await supabase
      .from('sns_posts')
      .insert({
        source_url: url,
        slides: [],
        caption: '',
        hashtags: [],
        image_urls: [],
        status: 'draft',
        origin: 'manual',
        gen_status: 'generating',
        book_slug: slugFromOwnUrl(url),
        is_test: isDryRun(),
      })
      .select()
      .maybeSingle();
    if (insertErr) throw new Error(`下書きを作れませんでした: ${insertErr.message}`);

    try {
      await d.callInternal('generate', { post_id: row.id, skip_research: Boolean(skipResearch) });
    } catch (err) {
      // 起動できなかったときは、「生成中」のまま残さず、失敗にする
      await supabase.from('sns_posts').update({ gen_status: 'failed', gen_error: `生成を開始できませんでした: ${err.message}`, updated_at: new Date().toISOString() }).eq('id', row.id);
      return json(503, { error: `生成を開始できませんでした: ${err.message}`, postId: row.id });
    }
    return json(202, { postId: row.id });
  } catch (err) {
    if (err instanceof MissingEnvError) return missingEnvResponse(err);
    console.error('[sns-generate] error:', err.message);
    return json(500, { error: err.message });
  }
}

exports.handler = (event) => handle(event);
exports.handle = handle;
exports._internal = { slugFromOwnUrl };
