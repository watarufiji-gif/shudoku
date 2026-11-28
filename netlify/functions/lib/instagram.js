'use strict';

/**
 * Instagram API（Instagram Login 構成、graph.instagram.com）のクライアント。新規ファイル。
 * 旧 lib/instagram-api.js は、旧 instagram-* 関数と一緒に Phase 7 で消した（指示書 v1.2 #23・#24）。
 *
 * 旧版との違い:
 *   ・コンテナが FINISHED になるまで待ってから公開する（v1.1 #13）
 *   ・パーマリンクは GET /{media_id}?fields=permalink で取る（/p/${mediaId}/ は組み立てない。v1.1 #12）
 *   ・途中のコンテナIDを呼び出し側に渡し、再実行のときに作り直さない
 *   ・SNS_DRY_RUN=true のとき、POST は送らずログに出し、ダミーIDを返す
 * 投稿先は自分（週読）のアカウントのみ。
 */

const { isDryRun, dryRunId, isDryRunId, dryRunLog } = require('./dry-run');
const { fetchWithFallback } = require('./insights-api');

const GRAPH_VERSION = 'v23.0';
const GRAPH_HOST = process.env.IG_GRAPH_HOST || 'graph.instagram.com';
const GRAPH_BASE = `https://${GRAPH_HOST}/${GRAPH_VERSION}`;

// 公式の推奨（1分に1回、最大5分）に寄せて、10秒間隔・最大5分。Threads は5秒間隔・最大3分のまま
const POLL_INTERVAL_MS = 10 * 1000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000;

class InstagramApiError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'InstagramApiError';
    this.details = details;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphFetch(endpoint, { method = 'GET', params = {} } = {}) {
  const url = new URL(`${GRAPH_BASE}${endpoint}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString(), { method });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new InstagramApiError(json?.error?.message || `Instagram API error (HTTP ${res.status})`, json);
    err.status = res.status;
    throw err;
  }
  return json;
}

/**
 * POST（コンテナ作成・公開）。SNS_DRY_RUN=true のときは送らず、内容をログに出してダミーIDを返す。
 * access_token はログに出さない。
 */
async function post(endpoint, params) {
  if (isDryRun()) {
    const { access_token: _omit, ...rest } = params;
    dryRunLog(`POST ${GRAPH_HOST}${endpoint}`, rest);
    return { id: dryRunId() };
  }
  return graphFetch(endpoint, { method: 'POST', params });
}

/** カルーセルの各画像コンテナを作る。imageUrl は公開されているJPEG画像のURL。 */
async function createItemContainer({ igUserId, accessToken, imageUrl }) {
  const json = await post(`/${igUserId}/media`, {
    image_url: imageUrl,
    is_carousel_item: 'true',
    access_token: accessToken,
  });
  return json.id;
}

/** 子コンテナをまとめて、カルーセルコンテナを作る。 */
async function createCarouselContainer({ igUserId, accessToken, childrenIds, caption }) {
  const json = await post(`/${igUserId}/media`, {
    media_type: 'CAROUSEL',
    children: childrenIds.join(','),
    caption,
    access_token: accessToken,
  });
  return json.id;
}

/**
 * コンテナの状態（status_code）を確認し、FINISHED になるまで待つ。
 * ERROR / EXPIRED は、その場でエラー。時間内に終わらなければタイムアウトのエラー。
 * dryrun_ のIDは存在しないため、確認せずに FINISHED とみなす。
 */
async function waitForContainer({
  containerId,
  accessToken,
  intervalMs = POLL_INTERVAL_MS,
  timeoutMs = POLL_TIMEOUT_MS,
  sleep = defaultSleep,
}) {
  if (isDryRunId(containerId)) return 'FINISHED';
  let waited = 0;
  for (;;) {
    const json = await graphFetch(`/${containerId}`, {
      params: { fields: 'status_code', access_token: accessToken },
    });
    const status = json.status_code;
    if (status === 'FINISHED' || status === 'PUBLISHED') return status;
    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new InstagramApiError(`Instagramのコンテナが ${status} になりました。`, json);
    }
    if (waited >= timeoutMs) {
      throw new InstagramApiError(
        `Instagramのコンテナの処理が ${Math.round(timeoutMs / 1000)} 秒以内に終わりませんでした（状態: ${status || '不明'}）。`,
        json
      );
    }
    await sleep(intervalMs);
    waited += intervalMs;
  }
}

/**
 * コンテナの状態を、1回だけ読む（待たない）。値は IN_PROGRESS / FINISHED / ERROR / EXPIRED / PUBLISHED。
 * 止まったままの公開を、再投稿せずに救済できるか調べるために使う。dryrun_ のIDは読まず、FINISHED とみなす。
 */
async function getContainerStatus({ containerId, accessToken }) {
  if (isDryRunId(containerId)) return 'FINISHED';
  const json = await graphFetch(`/${containerId}`, {
    params: { fields: 'status_code', access_token: accessToken },
  });
  return json.status_code || 'UNKNOWN';
}

/**
 * 投稿ごとのインサイト（累計）。まとめて取り、失敗したら1指標ずつ取り直す（非対応の指標が混ざると全体が失敗するため）。
 * dryrun_ のIDには、呼ばない（空の結果を返す）。認証エラーは、そのまま投げる。
 * 戻り値: { values, links, errors, responses }
 */
async function getMediaInsights({ mediaId, accessToken, metrics, sleep }) {
  if (isDryRunId(mediaId)) return { values: {}, links: {}, errors: {}, responses: [] };
  return fetchWithFallback({
    metrics,
    sleep,
    request: (list) => graphFetch(`/${mediaId}/insights`, { params: { metric: list.join(','), access_token: accessToken } }),
  });
}

/** アカウントの基本情報（フォロワー数・投稿数）。 */
async function getAccountInfo({ igUserId, accessToken }) {
  return graphFetch(`/${igUserId}`, { params: { fields: 'followers_count,media_count', access_token: accessToken } });
}

/** アカウント単位のインサイト（since〜until の合計。period=day、metric_type=total_value）。since/until は Unix 秒。 */
async function getAccountInsights({ igUserId, accessToken, metrics, since, until, sleep }) {
  return fetchWithFallback({
    metrics,
    sleep,
    request: (list) => graphFetch(`/${igUserId}/insights`, {
      params: { metric: list.join(','), period: 'day', metric_type: 'total_value', since, until, access_token: accessToken },
    }),
  });
}

/** カルーセルコンテナを公開する。公開されたメディアIDを返す。 */
async function publishContainer({ igUserId, accessToken, creationId }) {
  const json = await post(`/${igUserId}/media_publish`, {
    creation_id: creationId,
    access_token: accessToken,
  });
  return json.id;
}

/** 公開後のメディアIDから、永続リンクを取る。dryrun_ のIDにはダミーを返す。 */
async function getPermalink({ mediaId, accessToken }) {
  if (isDryRunId(mediaId)) return `dryrun://instagram/${mediaId}`;
  const json = await graphFetch(`/${mediaId}`, { params: { fields: 'permalink', access_token: accessToken } });
  if (!json.permalink) throw new InstagramApiError('Instagramの投稿リンク（permalink）を取得できませんでした。', json);
  return json.permalink;
}

/**
 * カルーセル投稿一式：子コンテナ → カルーセルコンテナ → 状態確認 → 公開 → permalink。
 *   containerId … 以前に作ったカルーセルコンテナがあれば渡す（再実行のとき、子とカルーセルを作り直さない）
 *   onContainer(id) … カルーセルコンテナを作った直後に呼ばれる（呼び出し側が container_id を保存する）
 *   onPublished(mediaId) … 公開された直後に呼ばれる（呼び出し側が external_id を保存する）
 * imageUrls は表示順。2〜10枚。
 */
async function publishCarousel({ igUserId, accessToken, imageUrls, caption, containerId, onContainer, onPublished, sleep }) {
  let creationId = containerId || null;

  if (!creationId) {
    if (!Array.isArray(imageUrls) || imageUrls.length < 2 || imageUrls.length > 10) {
      throw new InstagramApiError('カルーセルは2〜10枚の画像が必要です。', { count: imageUrls ? imageUrls.length : 0 });
    }
    const childrenIds = [];
    for (const imageUrl of imageUrls) {
      // Instagram側の処理を安定させるため、直列で作る
      childrenIds.push(await createItemContainer({ igUserId, accessToken, imageUrl }));
    }
    // 子コンテナの処理が終わる前に親を作ると失敗するので、先に FINISHED まで待つ（Threads と同じ）
    for (const id of childrenIds) await waitForContainer({ containerId: id, accessToken, sleep });
    creationId = await createCarouselContainer({ igUserId, accessToken, childrenIds, caption });
    if (onContainer) await onContainer(creationId);
  }

  await waitForContainer({ containerId: creationId, accessToken, sleep });
  const mediaId = await publishContainer({ igUserId, accessToken, creationId });
  if (onPublished) await onPublished(mediaId); // 公開された直後にIDを保存できるようにする（二重投稿の防止）
  const permalink = await getPermalink({ mediaId, accessToken });
  return { mediaId, permalink, containerId: creationId };
}

/** 長期アクセストークンを更新する（60日有効。発行から24時間以上たったものだけ更新できる）。 */
async function refreshLongLivedToken(currentToken) {
  const json = await graphFetch('/refresh_access_token', {
    params: { grant_type: 'ig_refresh_token', access_token: currentToken },
  });
  return { accessToken: json.access_token, expiresInSeconds: json.expires_in };
}

/** 接続テスト用：トークンに紐づくアカウント名を返す。 */
async function getMe({ accessToken }) {
  const json = await graphFetch('/me', { params: { fields: 'user_id,username', access_token: accessToken } });
  return { id: json.user_id || json.id || null, username: json.username || null };
}

module.exports = {
  InstagramApiError,
  GRAPH_BASE,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
  createItemContainer,
  createCarouselContainer,
  waitForContainer,
  getContainerStatus,
  getMediaInsights,
  getAccountInfo,
  getAccountInsights,
  publishContainer,
  getPermalink,
  publishCarousel,
  refreshLongLivedToken,
  getMe,
};
