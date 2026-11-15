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

/** 作り直すたびに保存先の階層を分ける（同じパスに上書きすると、CDN の古い画像が Instagram に渡るおそれがあるため）。 */
function newVersion() {
  return String(Date.now());
}

function storagePath(postId, index, { dryRun, version }) {
  const dir = version ? `${postId}/${version}` : postId;
  const file = `${dir}/slide_${String(index).padStart(2, '0')}.jpg`;
  return dryRun ? `${DRYRUN_PREFIX}/${file}` : file;
}

/**
 * slides: [{ index, role, headline, subtext }]
 * 戻り値: { imageUrls（表示順）, warnings: [{ slide, parts }], version }
 */
async function renderAndUpload({ supabase, postId, slides, dryRun = isDryRun(), render = renderCarousel, version = newVersion() }) {
  const rendered = await render(slides);
  const imageUrls = [];
  for (const { index, buffer } of rendered) {
    const path = storagePath(postId, index, { dryRun, version });
    const { error } = await supabase.storage.from(BUCKET).upload(path, buffer, { contentType: 'image/jpeg', upsert: true });
    if (error) throw new Error(`画像のアップロードに失敗しました (${path}): ${error.message}`);
    const { data } = supabase.storage.from(BUCKET).getPublicUrl(path);
    imageUrls.push({ index, url: data.publicUrl });
  }
  imageUrls.sort((a, b) => a.index - b.index);
  const warnings = rendered.filter((r) => r.overflow).map((r) => ({ slide: r.index, parts: r.overflowParts }));
  return { imageUrls: imageUrls.map((i) => i.url), warnings, version };
}

/**
 * その下書きの、古い階層（以前の作り直し・Phase 3 の階層なしの画像）を消す。keepVersion のものは残す。
 * 呼び出し側が、「その下書きに scheduled / publishing の公開が無いとき」だけ呼ぶこと
 * （予約済みの公開が、消した画像を参照してしまうのを防ぐ）。戻り値は、消したファイル数。
 */
async function removeOldVersions({ supabase, postId, keepVersion, dryRun = isDryRun() }) {
  const base = dryRun ? `${DRYRUN_PREFIX}/${postId}` : postId;
  const { data, error } = await supabase.storage.from(BUCKET).list(base, { limit: 1000 });
  if (error) throw new Error(`画像の一覧を取得できませんでした (${base}): ${error.message}`);
  const toRemove = [];
  for (const entry of data || []) {
    if (entry.id) { // 階層のないファイル（Phase 3 の保存先）
      toRemove.push(`${base}/${entry.name}`);
    } else if (entry.name !== String(keepVersion)) { // 古いバージョンのフォルダ
      const sub = await supabase.storage.from(BUCKET).list(`${base}/${entry.name}`, { limit: 1000 });
      for (const f of (sub.data || [])) if (f.id) toRemove.push(`${base}/${entry.name}/${f.name}`);
    }
  }
  if (toRemove.length) {
    const { error: rmErr } = await supabase.storage.from(BUCKET).remove(toRemove);
    if (rmErr) throw new Error(`古い画像を消せませんでした: ${rmErr.message}`);
  }
  return toRemove.length;
}

module.exports = { renderAndUpload, removeOldVersions, storagePath, newVersion, DRYRUN_PREFIX };
