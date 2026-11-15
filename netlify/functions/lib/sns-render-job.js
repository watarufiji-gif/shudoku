'use strict';

/**
 * 文言を直したあとの、画像の作り直し（保存済みの slides から10枚を作り直す）。
 * Background Function（sns-render-background.js）は、これを呼ぶだけの薄い入口。
 *
 * 流れ（sns_posts.gen_status: generating → ready / failed。sns-admin の update_draft が generating にして起動する）:
 *   1) 行を読み、updated_at の条件付き更新で「取る」（同時に2回呼ばれても、作り直しは1回）
 *   2) 画像をレンダリングして、新しいバージョンの階層に保存する（古い画像は、まだ消さない）
 *   3) 保存して gen_status='ready'
 *   4) その下書きに scheduled / publishing の公開が無いときだけ、古い階層を消す
 * 失敗したら gen_status='failed' と gen_error を保存する（直前の画像は、そのまま残る）。
 */

const { isDryRun } = require('./dry-run');
const images = require('./sns-images');

const nowIso = () => new Date().toISOString();

async function runRenderJob({ supabase, postId, deps = {} }) {
  const d = { images, ...deps };

  const { data: post, error: readErr } = await supabase.from('sns_posts').select('*').eq('id', postId).maybeSingle();
  if (readErr) throw new Error(`下書きを読み込めませんでした: ${readErr.message}`);
  if (!post) return { skipped: true, reason: 'not_found' };
  if (post.gen_status !== 'generating') return { skipped: true, reason: `gen_status_${post.gen_status}` };

  const { data: claimed, error: claimErr } = await supabase
    .from('sns_posts')
    .update({ updated_at: nowIso(), gen_error: null })
    .eq('id', postId)
    .eq('gen_status', 'generating')
    .eq('updated_at', post.updated_at)
    .select()
    .maybeSingle();
  if (claimErr) throw new Error(`作り直しの開始に失敗しました: ${claimErr.message}`);
  if (!claimed) return { skipped: true, reason: 'claimed_by_other' };

  const dryRun = Boolean(post.is_test) || isDryRun();
  const fail = async (err) => {
    const message = String((err && err.message) || err).slice(0, 500);
    const { error } = await supabase.from('sns_posts').update({ gen_status: 'failed', gen_error: `画像の作り直しに失敗しました: ${message}`, updated_at: nowIso() }).eq('id', postId);
    if (error) console.error(`[sns-render-job] 失敗の保存に失敗しました（${postId}）: ${error.message}`);
    return { ok: false, error: message };
  };

  try {
    if (!Array.isArray(post.slides) || post.slides.length < 2) throw new Error('スライドがありません。');
    const { imageUrls, warnings, version } = await d.images.renderAndUpload({ supabase, postId, slides: post.slides, dryRun });
    const { error: saveErr } = await supabase
      .from('sns_posts')
      .update({ image_urls: imageUrls, render_warnings: warnings, gen_status: 'ready', gen_error: null, updated_at: nowIso() })
      .eq('id', postId);
    if (saveErr) throw new Error(`画像の保存に失敗しました: ${saveErr.message}`);

    // 予約済み・公開中の公開が、古い画像を参照していないときだけ、古い階層を消す
    let removed = 0;
    try {
      const { data: active, error: pubErr } = await supabase.from('sns_publications').select('id').eq('post_id', postId).in('status', ['scheduled', 'publishing']);
      if (pubErr) throw new Error(pubErr.message);
      if (!active || active.length === 0) removed = await d.images.removeOldVersions({ supabase, postId, keepVersion: version, dryRun });
    } catch (err) {
      console.warn(`[sns-render-job] 古い画像を消せませんでした（${postId}）: ${err.message}`);
    }
    return { ok: true, warnings, removed };
  } catch (err) {
    return fail(err);
  }
}

module.exports = { runRenderJob };
