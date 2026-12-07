'use strict';

/**
 * 失敗などの通知メール（Resend。宛先 ADMIN_NOTIFY_EMAIL）。
 * ・SNS_DRY_RUN=true のときは送らず、ログだけにする（v1.1 #5）
 * ・環境変数が足りないときは、投稿処理を巻き込まないよう、投げずに { sent: false, reason } を返す
 * ・件名・本文にトークンなどの秘密を入れないこと（呼び出し側の責任。ログは伏せ字にする）
 */

const { isDryRun, dryRunLog } = require('./dry-run');

const FROM_ADDRESS = process.env.MAIL_FROM || '週読 <contact@syudoku.com>';

/** Resend で1通送る。テストでは sender を差し替える。 */
async function defaultSender({ from, to, subject, text }) {
  const { Resend } = require('resend');
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { error } = await resend.emails.send({ from, to, subject, text });
  if (error) throw new Error(error.message || 'Resend error');
}

async function sendNotification({ subject, text }, { sender = defaultSender } = {}) {
  if (isDryRun()) {
    dryRunLog('通知メール（送信しない）', { subject, text });
    return { sent: false, reason: 'dry_run' };
  }
  const missing = ['RESEND_API_KEY', 'ADMIN_NOTIFY_EMAIL'].filter((n) => !process.env[n]);
  if (missing.length) {
    console.warn(`[notify] ${missing.join('、')} が未設定のため、通知メールを送れません: ${subject}`);
    return { sent: false, reason: 'missing_env', missing };
  }
  try {
    await sender({ from: FROM_ADDRESS, to: process.env.ADMIN_NOTIFY_EMAIL, subject, text });
    return { sent: true };
  } catch (err) {
    console.warn('[notify] 通知メールの送信に失敗しました:', err.message);
    return { sent: false, reason: 'send_failed' };
  }
}

/**
 * 公開の失敗を通知する。
 *   willRetry … true のとき「自動で再試行します」、false のとき「再試行しません」と書く
 *   possiblyPublished … true のとき「公開済みの可能性あり。手動で確認」と書く
 */
function notifyPublishFailure({ platform, publicationId, postId, attempts, error, willRetry, possiblyPublished }, opts) {
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  const next = possiblyPublished
    ? '公開済みの可能性があります。InstagramまたはThreadsで、実際に公開されているかを確認してください。自動では再試行しません。'
    : willRetry
      ? '15分ごとに、自動で再試行します（最大3回）。'
      : '自動の再試行は終わりました（再試行しません）。管理画面で確認してください。';
  return sendNotification(
    {
      subject: `【週読】${label}への投稿に失敗しました${possiblyPublished ? '（公開済みの可能性あり）' : willRetry ? '（再試行します）' : '（再試行しません）'}`,
      text: [
        `${label}への投稿に失敗しました。`,
        '',
        `エラー: ${error}`,
        `試行回数: ${attempts}`,
        `公開ID: ${publicationId}`,
        `下書きID: ${postId}`,
        '',
        next,
      ].join('\n'),
    },
    opts
  );
}

/** Threads の本体は公開できたが、リンクの返信が失敗したことを知らせる（本体は published のまま。返信は自動では再試行しない）。 */
function notifyReplyFailure({ publicationId, postId, permalink, error }, opts) {
  return sendNotification(
    {
      subject: '【週読】Threads の投稿は公開されましたが、リンクの返信に失敗しました',
      text: [
        'Threads の本体は公開されています（再投稿は不要です）。ただし、自分の投稿への返信（サイトのリンク）が付きませんでした。',
        '',
        `エラー: ${error}`,
        permalink ? `投稿: ${permalink}` : null,
        `公開ID: ${publicationId}`,
        `下書きID: ${postId}`,
        '',
        '返信は自動では再試行しません。必要なら、Threads で手動で返信してください。',
      ].filter((l) => l !== null).join('\n'),
    },
    opts
  );
}

/** 止まったままの公開が、実際には公開済みだった（または、確認できない）ことを通知する。 */
function notifyPublishedUnknown({ platform, publicationId, postId, state, detail }, opts) {
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  return sendNotification(
    {
      subject: `【週読】${label}の公開を確認してください（${state === 'PUBLISHED' ? '公開済み' : '公開済みの可能性あり'}）`,
      text: [
        state === 'PUBLISHED'
          ? `${label}の公開の途中で処理が止まりましたが、コンテナを確認したところ、すでに公開されていました。再投稿はしていません。`
          : `${label}の公開の途中で処理が止まり、公開されたかどうかを確認できませんでした。再投稿はしていません。`,
        detail ? `詳細: ${detail}` : null,
        '',
        state === 'PUBLISHED'
          ? '管理画面で「公開済みとして閉じる」（resolve_as_published）を実行してください。投稿のURLが必要です。'
          : 'InstagramまたはThreadsで、実際に公開されているかを確認し、管理画面で「公開済みとして閉じる」か「再実行」を選んでください。',
        '',
        `公開ID: ${publicationId}`,
        `下書きID: ${postId}`,
      ].filter((l) => l !== null).join('\n'),
    },
    opts
  );
}

/** 「公開済みの可能性あり」の公開を、人が確認したうえで再実行したことを通知する（記録用）。 */
function notifyForceRepublish({ platform, publicationId, postId }, opts) {
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  return sendNotification(
    {
      subject: `【週読】${label}の「公開済みの可能性あり」の公開を、手動で再実行しました`,
      text: [`管理画面から、確認のうえで再実行しました（${label}）。`, '', `公開ID: ${publicationId}`, `下書きID: ${postId}`].join('\n'),
    },
    opts
  );
}

/**
 * アクセストークンの自動更新に失敗したことを通知する（期限が近いとき）。トークンの値は、載せない。
 *   daysLeft … 期限までの日数（不明なら null）
 */
function notifyTokenRefreshFailure({ platform, daysLeft, expiresAt, reason }, opts) {
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  const key = platform === 'threads' ? 'threads_access_token' : 'ig_access_token';
  const left = daysLeft === null || daysLeft === undefined ? '期限は不明です' : daysLeft < 0 ? '期限が切れています' : `期限まで、あと${daysLeft}日です`;
  return sendNotification(
    {
      subject: `【週読】${label}のアクセストークンの更新に失敗しました（${daysLeft === null || daysLeft === undefined ? '期限不明' : daysLeft < 0 ? '期限切れ' : `残り${daysLeft}日`}）`,
      text: [
        `${label}のアクセストークンを自動で更新できませんでした。${left}。`,
        expiresAt ? `有効期限: ${expiresAt}` : null,
        '',
        `理由: ${reason}`,
        '',
        '期限が切れると、投稿・数字の取得が止まります。切れる前に、トークンを再発行して、',
        `Supabase の app_settings の ${key} を更新してください（手順は INSTAGRAM_SETUP.md）。`,
        '毎週月曜に、もう一度、自動で更新を試します。',
      ].filter((l) => l !== null).join('\n'),
    },
    opts
  );
}

/**
 * 数字（インサイト）の取得が、認証エラーで続けて失敗していることを通知する。
 * トークンの期限は残っているので、期限のメール（Phase 5）は出ない。パスワードの変更・アプリの権限の取り消しなどが疑われる。
 */
function notifyInsightsAuthError({ platform, since, days }, opts) {
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  const key = platform === 'threads' ? 'threads_access_token' : 'ig_access_token';
  return sendNotification(
    {
      subject: `【週読】${label}の数字を取得できません（認証エラーが${days}日続いています）`,
      text: [
        `${label}の数字（閲覧・リーチ・フォロワー数など）を、認証エラーで取得できない状態が、${days}日続いています（${since} から）。`,
        '',
        'アクセストークンの期限は残っていますが、パスワードの変更や、アプリの権限の取り消しなどで、トークンが無効になった可能性があります。',
        `トークンを再発行して、Supabase の app_settings の ${key} を更新してください（手順は INSTAGRAM_SETUP.md）。`,
        '',
        '数字が取れていない間も、公開（投稿）は、できる場合があります。復旧すると、このメールの状態は自動で消えます。',
        '同じ媒体のメールは、7日あけるまで、もう送りません。',
      ].join('\n'),
    },
    opts
  );
}

/** 管理画面のURL（メールに載せる）。公開サイトのURL（SITE_URL）に /admin-sns を付ける。 */
function adminUrl() {
  return `${(process.env.SITE_URL || 'https://syudoku.com').replace(/\/$/, '')}/admin-sns`;
}

/** 毎週の下書きができたことを知らせる。 */
function notifyDraftReady({ bookTitle, issueLabel, postId, warnings }, opts) {
  const warn = warnings && warnings.length
    ? ['', `画像に収まらなかったスライドがあります: スライド${warnings.map((w) => w.slide).join('、')}（管理画面で文言を短くしてください）`]
    : [];
  return sendNotification(
    {
      subject: `【週読】今週の下書きができました${issueLabel ? `（${issueLabel}）` : ''}`,
      text: [
        `「${bookTitle || '今週の本'}」の、Instagram と Threads の下書きができました。`,
        '承認するまで、公開はされません。内容を確認してください。',
        ...warn,
        '',
        `管理画面: ${adminUrl()}`,
        `下書きID: ${postId}`,
      ].join('\n'),
    },
    opts
  );
}

/** 下書きの生成に失敗したことを知らせる。 */
function notifyGenerateFailure({ bookTitle, postId, origin, error }, opts) {
  return sendNotification(
    {
      subject: '【週読】下書きの生成に失敗しました',
      text: [
        `「${bookTitle || '(題名なし)'}」の下書きを、生成できませんでした${origin === 'weekly_auto' ? '（毎週の自動生成）' : ''}。`,
        '',
        `理由: ${error}`,
        `下書きID: ${postId}`,
        '',
        `管理画面から、手動で生成し直せます: ${adminUrl()}`,
      ].join('\n'),
    },
    opts
  );
}

module.exports = { sendNotification, notifyInsightsAuthError, notifyTokenRefreshFailure, notifyPublishFailure, notifyPublishedUnknown, notifyReplyFailure, notifyForceRepublish, notifyDraftReady, notifyGenerateFailure, adminUrl };
