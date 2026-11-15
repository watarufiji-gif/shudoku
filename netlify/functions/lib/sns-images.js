'use strict';

/**
 * カルーセル画像のレンダリングと Storage へのアップロード（生成と、Phase 4 の再レンダリングで共通に使う）。
 *   ・保存先：{postId}/slide_NN.jpg。SNS_DRY_RUN=true のときは dryrun/{postId}/…（片付けスクリプトの対象）
 *   ・最小サイズでも収まらなかったスライドは、止めずに描画し、warnings に残す（Phase 7 で管理画面に出す）
 */

const { renderCarousel } = require('./render-carousel');
const { BUCKET } = require('./supabase');
const { isDryRun } = require('./dry-run');

const DRYRUN_PREFIX = 'dryrun';

function storagePath(postId, index, { dryRun }) {
  const file = `${postId}/slide_${String(index).padStart(2, '0')}.jpg`;
  return dryRun ? `${DRYRUN_PREFIX}/${file}` : file;
}

/**
 * slides: [{ index, role, headline, subtext }]
 * 戻り値: { imageUrls（表示順）, warnings: [{ slide, parts }] }
 */
async function renderAndUpload({ supabase, postId, slides, dryRun = isDryRun(), render = renderCarousel }) {
  const rendered = await render(slides);
  const imageUrls = [];
  for (const { index, buffer } of rendered) {
    const path = storagePath(postId, index, { dryRun });
    const { error } = await supabase.storage.from(BUCKET).upload(path, buffer, { contentType: 'image/jpeg', upsert: true });
    if (error) throw new Error(`画像のアップロードに失敗しました (${path}): ${error.message}`);
    const { data } = supabase.storage.from(BUCKET).getPublicUrl(path);
    imageUrls.push({ index, url: data.publicUrl });
  }
  imageUrls.sort((a, b) => a.index - b.index);
  const warnings = rendered.filter((r) => r.overflow).map((r) => ({ slide: r.index, parts: r.overflowParts }));
  return { imageUrls: imageUrls.map((i) => i.url), warnings };
}

module.exports = { renderAndUpload, storagePath, DRYRUN_PREFIX };
