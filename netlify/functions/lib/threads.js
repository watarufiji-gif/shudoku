'use strict';

/**
 * Threads API のクライアント。
 * ベースURLは公式ドキュメント（2026-11-13 時点）の https://graph.threads.com/v1.0 。
 * 指示書 §4.3 は graph.threads.net だったため、環境変数 THREADS_GRAPH_HOST で切り替えられる。
 *
 * カルーセルの流れ（§4.3）:
 *   子コンテナ（IMAGE, is_carousel_item=true）→ 親コンテナ（CAROUSEL, children, text, topic_tag）
 *   → 状態確認（FINISHED まで）→ threads_publish → permalink
 * 画像は最大20枚、本文は500字以内、トピックタグは1つ（1〜50字、「.」と「&」は不可）。
 * SNS_DRY_RUN=true のとき、POST は送らずログに出し、ダミーIDを返す。
 */

const { isDryRun, dryRunId, isDryRunId, dryRunLog } = require('./dry-run');
const { fetchWithFallback } = require('./insights-api');

const GRAPH_HOST = process.env.THREADS_GRAPH_HOST || 'graph.threads.com';
const GRAPH_BASE = `https://${GRAPH_HOST}/v1.0`;

const MAX_TEXT_LENGTH = 500;
const MAX_IMAGES = 20;
const MAX_TOPIC_TAG_LENGTH = 50;
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 3 * 60 * 1000;

class ThreadsApiError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ThreadsApiError';
    this.details = details;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphFetch(endpoint, { method = 'GET', params = {}, base = GRAPH_BASE } = {}) {
  const url = new URL(`${base}${endpoint}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString(), { method });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new ThreadsApiError(json?.error?.message || `Threads API error (HTTP ${res.status})`, json);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function post(endpoint, params) {
  if (isDryRun()) {
    const { access_token: _omit, ...rest } = params;
    dryRunLog(`POST ${GRAPH_HOST}${endpoint}`, rest);
    return { id: dryRunId() };
  }
  return graphFetch(endpoint, { method: 'POST', params });
}

/** 本文（500字以内）とトピックタグの検査。問題があれば ThreadsApiError。 */
function validatePost({ text, topicTag }) {
  const length = Array.from(String(text || '')).length;
  if (length === 0) throw new ThreadsApiError('Threadsの本文が空です。');
  if (length > MAX_TEXT_LENGTH) {
    throw new ThreadsApiError(`Threadsの本文は${MAX_TEXT_LENGTH}字以内です（現在${length}字）。`);
  }
  if (topicTag) {
    const tagLength = Array.from(topicTag).length;
    if (tagLength < 1 || tagLength > MAX_TOPIC_TAG_LENGTH) {
      throw new ThreadsApiError(`トピックタグは1〜${MAX_TOPIC_TAG_LENGTH}字にしてください。`);
    }
    if (/[.&]/.test(topicTag)) {
      throw new ThreadsApiError('トピックタグに「.」と「&」は使えません。');
    }
  }
}

async function createItemContainer({ userId, accessToken, imageUrl }) {
  const json = await post(`/${userId}/threads`, {
    media_type: 'IMAGE',
    image_url: imageUrl,
    is_carousel_item: 'true',
    access_token: accessToken,
  });
  return json.id;
}

async function createCarouselContainer({ userId, accessToken, childrenIds, text, topicTag }) {
  const json = await post(`/${userId}/threads`, {
    media_type: 'CAROUSEL',
    children: childrenIds.join(','),
    text,
    topic_tag: topicTag || undefined,
    access_token: accessToken,
  });
  return json.id;
}

/** コンテナの状態（status）が FINISHED になるまで待つ。ERROR / EXPIRED はエラー。 */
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
      params: { fields: 'status,error_message', access_token: accessToken },
    });
    const status = json.status;
    if (status === 'FINISHED' || status === 'PUBLISHED') return status;
    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new ThreadsApiError(
        `Threadsのコンテナが ${status} になりました${json.error_message ? `（${json.error_message}）` : ''}。`,
        json
      );
    }
    if (waited >= timeoutMs) {
      throw new ThreadsApiError(
        `Threadsのコンテナの処理が ${Math.round(timeoutMs / 1000)} 秒以内に終わりませんでした（状態: ${status || '不明'}）。`,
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
    params: { fields: 'status,error_message', access_token: accessToken },
  });
  return json.status || 'UNKNOWN';
}

/**
 * 投稿ごとのインサイト（累計）。まとめて取り、失敗したら1指標ずつ取り直す。dryrun_ のIDには、呼ばない。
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

/**
 * アカウント単位のインサイト（threads_insights）。since〜until（Unix 秒）の値。
 * clicks は、リンクごとの値（link_total_values）で返る。followers_count は、期間を指定しない。
 */
async function getAccountInsights({ userId, accessToken, metrics, since, until, sleep }) {
  return fetchWithFallback({
    metrics,
    sleep,
    request: (list) => graphFetch(`/${userId}/threads_insights`, {
      params: { metric: list.join(','), since, until, access_token: accessToken },
    }),
  });
}

async function publishContainer({ userId, accessToken, creationId }) {
  const json = await post(`/${userId}/threads_publish`, {
    creation_id: creationId,
    access_token: accessToken,
  });
  return json.id;
}

async function getPermalink({ mediaId, accessToken }) {
  if (isDryRunId(mediaId)) return `dryrun://threads/${mediaId}`;
  const json = await graphFetch(`/${mediaId}`, { params: { fields: 'permalink', access_token: accessToken } });
  if (!json.permalink) throw new ThreadsApiError('Threadsの投稿リンク（permalink）を取得できませんでした。', json);
  return json.permalink;
}

/**
 * 画像カルーセル（2枚以上、最大20枚）＋本文を投稿する。
 * containerId / onContainer の使い方は instagram.js の publishCarousel と同じ。
 */
async function publishCarousel({ userId, accessToken, imageUrls, text, topicTag, containerId, onContainer, onPublished, sleep }) {
  validatePost({ text, topicTag });
  let creationId = containerId || null;

  if (!creationId) {
    const urls = Array.isArray(imageUrls) ? imageUrls.slice(0, MAX_IMAGES) : [];
    if (urls.length < 2) {
      throw new ThreadsApiError('Threadsのカルーセルは2枚以上の画像が必要です。', { count: urls.length });
    }
    const childrenIds = [];
    for (const imageUrl of urls) {
      childrenIds.push(await createItemContainer({ userId, accessToken, imageUrl }));
    }
    creationId = await createCarouselContainer({ userId, accessToken, childrenIds, text, topicTag });
    if (onContainer) await onContainer(creationId);
  }

  await waitForContainer({ containerId: creationId, accessToken, sleep });
  const mediaId = await publishContainer({ userId, accessToken, creationId });
  if (onPublished) await onPublished(mediaId); // 公開された直後にIDを保存できるようにする（二重投稿の防止）
  const permalink = await getPermalink({ mediaId, accessToken });
  return { mediaId, permalink, containerId: creationId };
}

/** 長期アクセストークンを更新する（60日有効。発行から24時間以上たったものだけ）。バージョンなしのパス。 */
async function refreshLongLivedToken(currentToken) {
  const json = await graphFetch('/refresh_access_token', {
    base: `https://${GRAPH_HOST}`,
    params: { grant_type: 'th_refresh_token', access_token: currentToken },
  });
  return { accessToken: json.access_token, expiresInSeconds: json.expires_in };
}

/** 接続テスト用：トークンに紐づくアカウント名を返す。 */
async function getMe({ accessToken }) {
  const json = await graphFetch('/me', { params: { fields: 'id,username', access_token: accessToken } });
  return { id: json.id || null, username: json.username || null };
}

module.exports = {
  ThreadsApiError,
  GRAPH_BASE,
  MAX_TEXT_LENGTH,
  MAX_IMAGES,
  validatePost,
  createItemContainer,
  createCarouselContainer,
  waitForContainer,
  getContainerStatus,
  getMediaInsights,
  getAccountInsights,
  publishContainer,
  getPermalink,
  publishCarousel,
  refreshLongLivedToken,
  getMe,
};
