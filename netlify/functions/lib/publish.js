'use strict';

/**
 * 媒体共通の「1件公開する」処理（指示書 §6 / Phase 4 の sns-publish-background から呼ぶ）。
 *
 * 方針:
 *   ・二重投稿を防ぐ：status が scheduled / failed のものだけを、条件付き更新で「publishing」に取る。
 *     取れなければ（すでに誰かが処理中・公開済み・取り消し済み）、何もしないで終わる
 *   ・承認していない下書きは、公開しない（サーバー側でも弾く）
 *   ・途中でできたコンテナIDは container_id に保存し、再実行のとき作り直さない
 *   ・公開された直後に external_id を保存する。permalink の取得だけが失敗した場合、
 *     次の再実行では再投稿せず、permalink の取得だけをやり直す
 *   ・失敗したら status='failed' と error_message を保存し、メールで通知する（自動の再試行回数の判定は呼び出し側）
 *   ・トークンの値をログ・エラー・通知に出さない
 */

const instagram = require('./instagram');
const threads = require('./threads');
const tokens = require('./tokens');
const notify = require('./notify');
const { requireEnv } = require('./env');
const { isDryRun } = require('./dry-run');

const CLAIMABLE = ['scheduled', 'failed'];

function nowIso() {
  return new Date().toISOString();
}

/** エラーメッセージを、保存・通知してよい形にする（トークンを伏せ、長さを抑える）。 */
function safeMessage(err) {
  const raw = (err && err.message) || String(err);
  return raw.replace(/(access_token=)[^&\s"]+/g, '$1***').slice(0, 500);
}

function buildInstagramCaption(post) {
  return [post.caption, (post.hashtags || []).map((h) => `#${h}`).join(' ')].filter(Boolean).join('\n\n');
}

/**
 * 公開を1件実行する。
 *   supabase … service role のクライアント
 *   publicationId … sns_publications.id
 *   deps … テスト用に差し替える（instagram / threads / tokens / notify）
 * 戻り値: { skipped: true, reason } | { ok: true, platform, externalId, permalink, dryRun } | { ok: false, error }
 */
async function publishOne({ supabase, publicationId, deps = {} }) {
  const d = { instagram, threads, tokens, notify, ...deps };

  // 1) 取る（条件付き更新）。status と attempts が読んだときのままのときだけ成功する
  const { data: current, error: readErr } = await supabase
    .from('sns_publications')
    .select('*')
    .eq('id', publicationId)
    .maybeSingle();
  if (readErr) throw new Error(`公開情報を読み込めませんでした: ${readErr.message}`);
  if (!current) return { skipped: true, reason: 'not_found' };
  if (!CLAIMABLE.includes(current.status)) return { skipped: true, reason: `status_${current.status}` };

  const { data: claimed, error: claimErr } = await supabase
    .from('sns_publications')
    .update({ status: 'publishing', attempts: (current.attempts || 0) + 1, updated_at: nowIso() })
    .eq('id', publicationId)
    .in('status', CLAIMABLE)
    .eq('attempts', current.attempts || 0)
    .select()
    .maybeSingle();
  if (claimErr) throw new Error(`公開の開始に失敗しました: ${claimErr.message}`);
  if (!claimed) return { skipped: true, reason: 'claimed_by_other' };

  const update = (patch) =>
    supabase.from('sns_publications').update({ ...patch, updated_at: nowIso() }).eq('id', publicationId);

  const fail = async (err, extraPatch) => {
    const message = safeMessage(err);
    await update({ status: 'failed', error_message: message, ...(extraPatch || {}) });
    await d.notify.notifyPublishFailure({
      platform: claimed.platform,
      publicationId,
      postId: claimed.post_id,
      attempts: claimed.attempts,
      error: message,
    });
    return { ok: false, error: message };
  };

  try {
    // 2) 承認済みの下書きだけを公開する
    const { data: post, error: postErr } = await supabase
      .from('sns_posts')
      .select('*')
      .eq('id', claimed.post_id)
      .maybeSingle();
    if (postErr) throw new Error(`下書きを読み込めませんでした: ${postErr.message}`);
    if (!post) throw new Error('下書きが見つかりません。');
    if (post.status !== 'approved') {
      throw new Error(`下書きが承認されていません（状態: ${post.status}）。承認してから公開してください。`);
    }

    // 3) 媒体ごとに公開する
    const platform = claimed.platform;
    const client = platform === 'threads' ? d.threads : d.instagram;
    const env = requireEnv([platform === 'threads' ? 'THREADS_USER_ID' : 'IG_USER_ID']);
    const accessToken = await d.tokens.requireToken(supabase, platform);

    const onContainer = (id) => update({ container_id: id });
    const onPublished = (mediaId) => update({ external_id: mediaId });

    let result;
    if (claimed.external_id) {
      // すでに公開されている（permalink の取得だけが失敗していた）。再投稿はせず、リンクだけ取る
      const permalink = await client.getPermalink({ mediaId: claimed.external_id, accessToken });
      result = { mediaId: claimed.external_id, permalink, containerId: claimed.container_id };
    } else if (platform === 'threads') {
      result = await d.threads.publishCarousel({
        userId: env.THREADS_USER_ID,
        accessToken,
        imageUrls: post.image_urls,
        text: post.threads_text,
        topicTag: post.threads_topic_tag,
        containerId: claimed.container_id || undefined,
        onContainer,
        onPublished,
      });
    } else {
      result = await d.instagram.publishCarousel({
        igUserId: env.IG_USER_ID,
        accessToken,
        imageUrls: post.image_urls,
        caption: buildInstagramCaption(post),
        containerId: claimed.container_id || undefined,
        onContainer,
        onPublished,
      });
    }

    // 4) 結果を保存する
    const { error: saveErr } = await update({
      status: 'published',
      external_id: result.mediaId,
      permalink: result.permalink,
      container_id: result.containerId || claimed.container_id || null,
      published_at: nowIso(),
      error_message: null,
    });
    if (saveErr) {
      // 公開は済んでいる。external_id は保存済みなので、再実行しても再投稿はされない
      console.error(`[publish] 公開後の保存に失敗しました（公開ID ${publicationId}）: ${saveErr.message}`);
      return fail(new Error(`公開は完了しましたが、結果の保存に失敗しました: ${saveErr.message}`));
    }
    return { ok: true, platform, externalId: result.mediaId, permalink: result.permalink, dryRun: isDryRun() };
  } catch (err) {
    // 期限切れ・エラーになったコンテナは、次の再実行で作り直す
    const status = err && err.details && (err.details.status_code || err.details.status);
    const resetContainer = status === 'EXPIRED' || status === 'ERROR' ? { container_id: null } : undefined;
    return fail(err, resetContainer);
  }
}

module.exports = { publishOne, buildInstagramCaption, safeMessage, CLAIMABLE };
