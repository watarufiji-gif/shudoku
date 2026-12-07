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
const { THREADS_LINK } = require('./sns-validate');

const CLAIMABLE = ['scheduled', 'failed'];
// 自動の再試行の上限（attempts がこの値以上の failed は、自動では再試行しない）
const MAX_ATTEMPTS = 3;

/** 公開は済んだが、その直後の external_id の保存に失敗したときのエラー（再投稿を避けるため、別扱いにする）。 */
class PublishedButUnsavedError extends Error {
  constructor(detail) {
    super(`公開済みの可能性あり。手動で確認してください（公開直後のIDの保存に失敗しました: ${detail}）`);
    this.name = 'PublishedButUnsavedError';
  }
}

function nowIso() {
  return new Date().toISOString();
}

/** エラーメッセージを、保存・通知してよい形にする（トークンを伏せ、長さを抑える）。 */
function safeMessage(err) {
  const raw = (err && err.message) || String(err);
  return raw.replace(/(access_token=)[^&\s"]+/g, '$1***').slice(0, 500);
}

/** ハッシュタグを整える：先頭の「#」「＃」を取り、空白を除き、空のものは捨てる（「##読書」にならないように）。 */
function normalizeHashtags(hashtags) {
  return (hashtags || [])
    .map((h) => String(h == null ? '' : h).replace(/\s+/g, '').replace(/^[#＃]+/, ''))
    .filter(Boolean);
}

function buildInstagramCaption(post) {
  const tags = normalizeHashtags(post.hashtags).map((h) => `#${h}`).join(' ');
  return [post.caption, tags].filter(Boolean).join('\n\n');
}

/**
 * Threads の公開が成功したあとの返信（THREADS_LINK）。失敗しても、本体は published のまま扱う：
 * エラーを error_message に保存し、メールで知らせる。返信は自動では再試行しない（二重の返信を避けるため）。
 */
async function postThreadsReply({ d, update, claimed, env, accessToken, mediaId, permalink, publicationId }) {
  try {
    const replyId = await d.threads.publishReply({ userId: env.THREADS_USER_ID, accessToken, replyToId: mediaId, text: THREADS_LINK });
    return { ok: true, replyId };
  } catch (err) {
    const message = `返信（リンク）の投稿に失敗しました。本体は公開済みです: ${safeMessage(err)}`.slice(0, 500);
    try {
      const { error } = await update({ error_message: message });
      if (error) console.error(`[publish] 返信の失敗の保存に失敗しました（公開ID ${publicationId}）: ${error.message}`);
    } catch (saveErr) {
      console.error(`[publish] 返信の失敗の保存に失敗しました（公開ID ${publicationId}）: ${saveErr.message}`);
    }
    try {
      await d.notify.notifyReplyFailure({ publicationId, postId: claimed.post_id, permalink, error: message });
    } catch (notifyErr) {
      console.error(`[publish] 返信の失敗のメールを送れませんでした（公開ID ${publicationId}）: ${notifyErr.message}`);
    }
    return { ok: false, error: message };
  }
}

/**
 * 公開を1件実行する。
 *   supabase … service role のクライアント
 *   publicationId … sns_publications.id
 *   deps … テスト用に差し替える（instagram / threads / tokens / notify）
 *   force … true のときだけ、再試行の上限（MAX_ATTEMPTS）を超えた failed も取る（管理画面で人が確認したうえでの再投稿用）
 * 戻り値: { skipped: true, reason } | { ok: true, platform, externalId, permalink, dryRun } | { ok: false, error }
 */
async function publishOne({ supabase, publicationId, deps = {}, force = false }) {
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
  // 再試行の上限を超えた failed は、自動では取らない（二重投稿の疑いがあるものを含む）
  if (current.status === 'failed' && (current.attempts || 0) >= MAX_ATTEMPTS && !force) {
    return { skipped: true, reason: 'max_attempts' };
  }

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

  // supabase-js は、失敗しても例外を投げず { error } を返す。保存の失敗を握りつぶさないよう、ここで例外にする
  const updateOrThrow = async (patch, what) => {
    const { error } = await update(patch);
    if (error) throw new Error(`${what}の保存に失敗しました: ${error.message}`);
  };

  const fail = async (err, extraPatch) => {
    const message = safeMessage(err);
    const { error: saveFailErr } = await update({ status: 'failed', error_message: message, ...(extraPatch || {}) });
    if (saveFailErr) console.error(`[publish] 失敗の保存に失敗しました（公開ID ${publicationId}）: ${saveFailErr.message}`);
    // メールは、1回目の失敗・最後の失敗（再試行しない）・「公開済みの可能性あり」・人が再実行したときだけ
    const attempts = (extraPatch && extraPatch.attempts) || claimed.attempts;
    const possiblyPublished = err instanceof PublishedButUnsavedError;
    const willRetry = !possiblyPublished && attempts < MAX_ATTEMPTS;
    if (possiblyPublished || force || attempts === 1 || !willRetry) {
      await d.notify.notifyPublishFailure({
        platform: claimed.platform,
        publicationId,
        postId: claimed.post_id,
        attempts,
        error: message,
        willRetry,
        possiblyPublished,
      });
    }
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
    let accessToken;
    try {
      accessToken = await d.tokens.requireToken(supabase, platform);
    } catch (err) {
      // DRY RUN は Meta に何も送らないため、本物のトークンが無い環境（ローカル）でも、公開の流れを確かめられるようにする
      if (isDryRun() && err && err.name === 'TokenError') {
        console.warn(`[publish] DRY RUN: ${platform} のトークンが無いため、ダミーで進めます（Meta には何も送りません）。`);
        accessToken = 'dryrun-token';
      } else {
        throw err;
      }
    }

    // コンテナIDの保存に失敗したら止める（公開前なので、次の再実行で作り直せばよい）
    const onContainer = (id) => updateOrThrow({ container_id: id }, 'コンテナID');
    // 公開直後のIDの保存に失敗したら、再投稿を避けるため、特別に扱う（下の catch）
    const onPublished = async (mediaId) => {
      const { error } = await update({ external_id: mediaId });
      if (error) throw new PublishedButUnsavedError(error.message);
    };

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
    // 5) Threads は、本文にリンクを入れない代わりに、公開のあと、自分の投稿への返信としてリンクを付ける
    let reply;
    if (platform === 'threads') {
      reply = await postThreadsReply({ d, update, claimed, env, accessToken, mediaId: result.mediaId, permalink: result.permalink, publicationId });
    }
    return { ok: true, platform, externalId: result.mediaId, permalink: result.permalink, dryRun: isDryRun(), ...(reply ? { reply } : {}) };
  } catch (err) {
    // 公開は済んだが、external_id を保存できなかった：自動では再試行しない（再投稿＝二重投稿を避ける）。
    // 再試行の対象から外すため attempts を上限にし、メールで「手動で確認」を知らせる
    if (err instanceof PublishedButUnsavedError) return fail(err, { attempts: MAX_ATTEMPTS });
    // 期限切れ・エラーになったコンテナは、次の再実行で作り直す
    const status = err && err.details && (err.details.status_code || err.details.status);
    const resetContainer = status === 'EXPIRED' || status === 'ERROR' ? { container_id: null } : undefined;
    return fail(err, resetContainer);
  }
}

module.exports = { publishOne, buildInstagramCaption, normalizeHashtags, safeMessage, CLAIMABLE, MAX_ATTEMPTS, PublishedButUnsavedError };
