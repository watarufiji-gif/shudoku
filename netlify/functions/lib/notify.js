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

/** 公開の失敗を通知する。 */
function notifyPublishFailure({ platform, publicationId, postId, attempts, error }, opts) {
  const label = platform === 'threads' ? 'Threads' : 'Instagram';
  return sendNotification(
    {
      subject: `【週読】${label}への投稿に失敗しました`,
      text: [
        `${label}への投稿に失敗しました。`,
        '',
        `エラー: ${error}`,
        `試行回数: ${attempts}`,
        `公開ID: ${publicationId}`,
        `下書きID: ${postId}`,
        '',
        '管理画面で状態を確認してください。',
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

module.exports = { sendNotification, notifyPublishFailure, notifyDraftReady, notifyGenerateFailure, adminUrl };
