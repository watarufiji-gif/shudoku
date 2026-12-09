'use strict';

/**
 * 数字（インサイト）の自動取得の本体。sns-insights-sync.js（毎日 04:30 JST）と、
 * sns-insights-sync-background.js（20秒で終わらなかった分）から呼ぶ。
 *
 * 取得するもの:
 *   ・投稿ごとの数字（累計）… 対象は status='published' で、published_at が直近30日以内の公開（dryrun_ のIDは除く）。
 *     sns_insights に (publication_id, captured_on) で upsert。captured_on は「取得した日」（JST）。
 *     同じ日に再実行しても、取れなかった（null の）指標で、前に取れた値を上書きしない（マージ）
 *   ・アカウント単位の数字 … sns_account_daily に (platform, captured_on) で upsert。
 *     「前日の JST 0:00〜24:00」の since / until で取り、captured_on は前日。フォロワー数は取得時点の値
 *     Threads の clicks は link_total_values で返る。syudoku.com を含むURLの合計を raw.syudoku_clicks に別に残す
 *
 * 取れなかった指標は、列を null のまま（0 にしない）にし、raw.errors に、指標名と理由を残す。
 * 非対応の指標が混ざるとリクエスト全体が失敗するため、失敗したら1指標ずつ取り直す（lib/insights-api.js）。
 *
 * 30秒の分け方: まず20秒の期限つきで、直接処理する。終わらなかった分は、10件ずつに分けて background に渡す。
 * トークンが未設定の媒体、IG_USER_ID / THREADS_USER_ID が未設定の媒体は、何もしない（ログだけ）。
 *
 * 認証エラー（トークンの無効化・権限の取り消しなど）:
 *   その媒体は、その実行を打ち切る。2日続いたら、その媒体について、メールを1通。2通目は7日あけるまで送らない。
 *   状態は app_settings の insights_auth_error_since_<platform> / insights_auth_alert_sent_at_<platform> に持ち、
 *   成功したら消す。トークンの値は、ログ・メール・戻り値に出さない。
 */

const instagram = require('./instagram');
const threads = require('./threads');
const tokens = require('./tokens');
const notify = require('./notify');
const appSettings = require('./app-settings');
const { isAuthError, scrubMessage, scrubResponse } = require('./insights-api');
const { isDryRunId } = require('./dry-run');

const PLATFORMS = ['instagram', 'threads'];
const DAY_MS = 24 * 60 * 60 * 1000;
const JST_MS = 9 * 60 * 60 * 1000;
const WINDOW_DAYS = 30; // 公開から、この日数までの投稿だけ取る
const DEADLINE_MS = 20 * 1000; // 直接処理する時間の上限（Scheduled Function は30秒で切れる）
const CONCURRENCY = 3; // API の同時呼び出しの上限
const CHUNK_SIZE = 10; // background に渡す、1回あたりの件数
const AUTH_ALERT_AFTER_DAYS = 2; // 認証エラーが、この日数続いたら、メール
const AUTH_ALERT_INTERVAL_MS = 7 * DAY_MS; // 同じ媒体の2通目は、この間隔をあける
const SYUDOKU_DOMAIN = 'syudoku.com';

// sns_insights の列
const COLUMNS = ['views', 'reach', 'likes', 'comments', 'saves', 'shares', 'replies', 'reposts', 'quotes', 'clicks', 'profile_visits'];

const CONFIG = {
  instagram: {
    userIdEnv: 'IG_USER_ID',
    // 投稿ごと。API の指標名 → sns_insights の列（列にないものは raw にだけ残る）
    mediaMetrics: ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'profile_visits', 'follows'],
    columnMap: { views: 'views', reach: 'reach', likes: 'likes', comments: 'comments', saved: 'saves', shares: 'shares', profile_visits: 'profile_visits' },
    accountMetrics: ['reach', 'views', 'profile_links_taps', 'accounts_engaged', 'total_interactions'],
  },
  threads: {
    userIdEnv: 'THREADS_USER_ID',
    mediaMetrics: ['views', 'likes', 'replies', 'reposts', 'quotes', 'shares'],
    columnMap: { views: 'views', likes: 'likes', replies: 'replies', reposts: 'reposts', quotes: 'quotes', shares: 'shares' },
    accountMetrics: ['views', 'likes', 'replies', 'reposts', 'quotes', 'clicks'],
  },
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 日付 ────────────────────────────────────────────────────────────────────

/** JST の日付（YYYY-MM-DD）。 */
function jstDate(date) {
  return new Date(new Date(date).getTime() + JST_MS).toISOString().slice(0, 10);
}

/** 前日（JST）の 0:00〜24:00。since / until は Unix 秒。 */
function previousJstDayWindow(now) {
  const jstMs = now.getTime() + JST_MS;
  const todayStartJst = Math.floor(jstMs / DAY_MS) * DAY_MS;
  const startUtc = todayStartJst - DAY_MS - JST_MS;
  return {
    date: jstDate(new Date(startUtc)),
    since: Math.floor(startUtc / 1000),
    until: Math.floor((startUtc + DAY_MS) / 1000),
  };
}

function daysBetweenJst(fromIso, toDate) {
  const a = Date.parse(`${jstDate(fromIso)}T00:00:00Z`);
  const b = Date.parse(`${jstDate(toDate)}T00:00:00Z`);
  return Math.round((b - a) / DAY_MS);
}

// ── マージ ──────────────────────────────────────────────────────────────────

/**
 * 取れた値だけを更新し、取れなかった指標で、前に取れた値を上書きしない。
 * raw.errors には、いま取れていない指標だけを残す。応答（raw.responses）は、直近の実行のものを、そのまま残す。
 */
function mergeInsightRow({ platform, existing, result, now }) {
  const cfg = CONFIG[platform];
  const incoming = {};
  for (const [metric, column] of Object.entries(cfg.columnMap)) {
    if (typeof result.values[metric] === 'number') incoming[column] = result.values[metric];
  }
  const prevRaw = (existing && existing.raw) || {};
  const metrics = { ...(prevRaw.metrics || {}), ...result.values };
  const errors = {};
  for (const [metric, reason] of Object.entries(result.errors || {})) if (!(metric in metrics)) errors[metric] = reason;
  const row = {};
  for (const c of COLUMNS) row[c] = c in incoming ? incoming[c] : existing && existing[c] != null ? existing[c] : null;
  row.raw = { platform, requested: cfg.mediaMetrics, metrics, errors, responses: scrubResponse(result.responses || []), fetched_at: now.toISOString() };
  return row;
}

/** アカウント単位の行のマージ（followers_count と raw）。 */
function mergeAccountRow({ platform, existing, followers, result, extra, now, window }) {
  const prevRaw = (existing && existing.raw) || {};
  const metrics = { ...(prevRaw.metrics || {}), ...(result.values || {}) };
  const errors = {};
  for (const [metric, reason] of Object.entries(result.errors || {})) if (!(metric in metrics)) errors[metric] = reason;
  return {
    followers_count: typeof followers === 'number' ? followers : existing && existing.followers_count != null ? existing.followers_count : null,
    raw: {
      ...scrubResponse(prevRaw),
      platform,
      window,
      metrics,
      errors,
      responses: scrubResponse(result.responses || []),
      followers_as_of: typeof followers === 'number' ? now.toISOString() : prevRaw.followers_as_of || null,
      ...extra,
      fetched_at: now.toISOString(),
    },
  };
}

/** Threads の clicks（link_total_values）のうち、syudoku.com を含むURLの合計。 */
function syudokuClicks(links) {
  return (links || []).filter((l) => String(l.link_url || '').includes(SYUDOKU_DOMAIN)).reduce((sum, l) => sum + (Number(l.value) || 0), 0);
}

// ── 対象の取得 ──────────────────────────────────────────────────────────────

async function loadTargets({ supabase, now, publicationIds }) {
  const cutoff = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();
  let q = supabase.from('sns_publications').select('*').eq('status', 'published').gte('published_at', cutoff);
  if (publicationIds) q = q.in('id', publicationIds);
  const { data, error } = await q;
  if (error) throw new Error(`公開の一覧を読み込めませんでした: ${error.message}`);
  const all = (data || []).filter((p) => PLATFORMS.includes(p.platform));
  const dryrun = all.filter((p) => !p.external_id || isDryRunId(p.external_id));
  const targets = all
    .filter((p) => p.external_id && !isDryRunId(p.external_id))
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
  return { targets, skippedDryrun: dryrun.length };
}

// ── 認証エラーの状態と通知 ───────────────────────────────────────────────────

/**
 * status: 'ok'（1回以上成功し、認証エラーなし）→ 状態を消す／'auth_error' → 続いた日数を数え、メール／'skipped' → 何もしない。
 * メールは、2日続いたとき1通。同じ媒体の2通目は、7日あけるまで送らない。
 * メールを実際に送れなかったとき（未設定・DRY RUN・送信失敗）は、送信時刻を記録しない（次の実行で、もう一度試す）。
 */
async function updateAuthState({ supabase, platform, status, now, d }) {
  const sinceKey = `insights_auth_error_since_${platform}`;
  const sentKey = `insights_auth_alert_sent_at_${platform}`;
  if (status === 'ok') {
    for (const key of [sinceKey, sentKey]) await d.settings.deleteSetting(supabase, key);
    return { alerted: false };
  }
  if (status !== 'auth_error') return { alerted: false };

  let since = await d.settings.getSetting(supabase, sinceKey);
  if (!since) {
    since = now.toISOString();
    await d.settings.setSetting(supabase, sinceKey, since);
  }
  const days = daysBetweenJst(since, now) + 1;
  if (days < AUTH_ALERT_AFTER_DAYS) return { alerted: false, days };

  const sent = await d.settings.getSetting(supabase, sentKey);
  if (sent && now.getTime() - new Date(sent).getTime() < AUTH_ALERT_INTERVAL_MS) return { alerted: false, days };

  const mail = await d.notify.notifyInsightsAuthError({ platform, since: jstDate(since), days });
  if (mail && mail.sent === true) {
    await d.settings.setSetting(supabase, sentKey, now.toISOString());
    return { alerted: true, days };
  }
  return { alerted: false, days, notSent: true };
}

// ── 本体 ────────────────────────────────────────────────────────────────────

/**
 * 数字を取得して保存する。
 *   publicationIds … 渡したときは background の実行（その公開だけ処理し、アカウント単位の取得・認証エラーの状態の更新はしない）
 *   deps … テスト用に差し替える（instagram / threads / tokens / notify / settings / callInternal / sleep / clock）
 * 戻り値に、トークンの値は含めない。
 */
async function runInsightsSync({ supabase, now = new Date(), deps = {}, publicationIds = null, deadlineMs = DEADLINE_MS, concurrency = CONCURRENCY, chunkSize = CHUNK_SIZE }) {
  const d = { instagram, threads, tokens, notify, settings: appSettings, callInternal: null, sleep: defaultSleep, clock: Date.now, env: process.env, ...deps };
  const isMain = !publicationIds;
  const startedAt = d.clock();

  const { targets, skippedDryrun } = await loadTargets({ supabase, now, publicationIds });
  const summary = { platforms: {}, skippedDryrun, deferred: 0, deferredChunks: 0, deferredChunksFailed: 0 };
  const deferredIds = [];

  for (const platform of PLATFORMS) {
    const cfg = CONFIG[platform];
    const client = d[platform];
    const pubs = targets.filter((p) => p.platform === platform);
    const info = { status: 'skipped', reason: null, processed: 0, failed: 0, deferred: 0, abortedAuth: 0, maxConcurrent: 0, account: null };
    summary.platforms[platform] = info;

    // 環境変数・トークンが無い媒体は、何もしない（ログだけ）
    if (!d.env[cfg.userIdEnv]) {
      info.reason = 'env';
      console.log(`[sns-insights] ${platform}: ${cfg.userIdEnv} が未設定です。何もしません。`);
      continue;
    }
    const record = await d.tokens.getToken(supabase, platform, now);
    if (!record.token) {
      info.reason = 'no_token';
      console.log(`[sns-insights] ${platform}: トークンが未設定です。何もしません。`);
      continue;
    }
    const token = record.token;
    const userId = d.env[cfg.userIdEnv];

    let authError = false;
    let anyOk = false;

    // アカウント単位（前日 JST の値）。メインの実行だけ
    if (isMain) {
      try {
        info.account = await syncAccount({ supabase, platform, cfg, client, token, userId, now, d });
        anyOk = true;
      } catch (err) {
        if (isAuthError(err)) {
          authError = true;
          info.account = 'auth_error';
        } else {
          info.account = 'failed';
          console.error(`[sns-insights] ${platform}: アカウントの数字を取得できませんでした: ${scrubMessage(err.message)}`);
        }
      }
    }

    // 投稿ごと：同時に3つまで。20秒の期限までに終わらなかった分は、あとで background に渡す
    const queue = authError ? [] : pubs.slice();
    info.abortedAuth = authError ? pubs.length : 0;
    let inflight = 0;
    const worker = async () => {
      while (queue.length) {
        if (authError) { info.abortedAuth += queue.splice(0).length; break; }
        if (d.clock() - startedAt >= deadlineMs) {
          const rest = queue.splice(0);
          info.deferred += rest.length;
          deferredIds.push(...rest.map((p) => p.id));
          break;
        }
        const pub = queue.shift();
        inflight++;
        info.maxConcurrent = Math.max(info.maxConcurrent, inflight);
        try {
          await processPublication({ supabase, pub, platform, cfg, client, token, now, d });
          info.processed++;
          anyOk = true;
        } catch (err) {
          if (isAuthError(err)) authError = true;
          else {
            info.failed++;
            console.error(`[sns-insights] ${platform}: 公開 ${pub.id} の数字を取得できませんでした: ${scrubMessage(err.message)}`);
          }
        } finally {
          inflight--;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));

    info.status = authError ? 'auth_error' : anyOk ? 'ok' : 'skipped';
    if (authError) console.error(`[sns-insights] ${platform}: 認証エラーのため、この実行を打ち切りました。`);

    if (isMain) {
      try {
        const st = await updateAuthState({ supabase, platform, status: info.status, now, d });
        info.authDays = st.days || 0;
        info.alerted = Boolean(st.alerted);
      } catch (err) {
        console.error(`[sns-insights] ${platform}: 認証エラーの状態を更新できませんでした: ${scrubMessage(err.message)}`);
      }
    }
  }

  // 20秒で終わらなかった分を、10件ずつ background に渡す
  summary.deferred = deferredIds.length;
  if (deferredIds.length && isMain && d.callInternal) {
    for (let i = 0; i < deferredIds.length; i += chunkSize) {
      try {
        await d.callInternal('insights', { publication_ids: deferredIds.slice(i, i + chunkSize) });
        summary.deferredChunks++;
      } catch (err) {
        summary.deferredChunksFailed++;
        console.error(`[sns-insights] background への引き渡しに失敗しました: ${scrubMessage(err.message)}`);
      }
    }
  }
  return summary;
}

async function processPublication({ supabase, pub, platform, cfg, client, token, now, d }) {
  const result = await client.getMediaInsights({ mediaId: pub.external_id, accessToken: token, metrics: cfg.mediaMetrics, sleep: d.sleep });
  const capturedOn = jstDate(now);
  const { data: existing, error: readErr } = await supabase
    .from('sns_insights')
    .select('*')
    .eq('publication_id', pub.id)
    .eq('captured_on', capturedOn)
    .maybeSingle();
  if (readErr) throw new Error(`既存の数字を読み込めませんでした: ${readErr.message}`);
  const row = mergeInsightRow({ platform, existing, result, now });
  const { error } = await supabase
    .from('sns_insights')
    .upsert({ publication_id: pub.id, captured_on: capturedOn, ...row }, { onConflict: 'publication_id,captured_on' });
  if (error) throw new Error(`数字を保存できませんでした: ${error.message}`);
}

async function syncAccount({ supabase, platform, cfg, client, token, userId, now, d }) {
  const window = previousJstDayWindow(now);
  let followers = null;
  let result;
  let extra = {};

  if (platform === 'instagram') {
    const info = await client.getAccountInfo({ igUserId: userId, accessToken: token });
    followers = typeof info.followers_count === 'number' ? info.followers_count : null;
    extra = { media_count: typeof info.media_count === 'number' ? info.media_count : null };
    result = await client.getAccountInsights({ igUserId: userId, accessToken: token, metrics: cfg.accountMetrics, since: window.since, until: window.until, sleep: d.sleep });
  } else {
    // フォロワー数は、期間を指定しない。ほかの数字は、前日（JST）の since / until
    const f = await client.getAccountInsights({ userId, accessToken: token, metrics: ['followers_count'], sleep: d.sleep });
    followers = typeof f.values.followers_count === 'number' ? f.values.followers_count : null;
    result = await client.getAccountInsights({ userId, accessToken: token, metrics: cfg.accountMetrics, since: window.since, until: window.until, sleep: d.sleep });
    if (!followers && f.errors.followers_count) result.errors = { ...result.errors, followers_count: f.errors.followers_count };
    const links = result.links.clicks || [];
    extra = { clicks_links: links, syudoku_clicks: syudokuClicks(links) };
    result.responses = [...f.responses, ...result.responses];
  }

  const { data: existing, error: readErr } = await supabase
    .from('sns_account_daily')
    .select('*')
    .eq('platform', platform)
    .eq('captured_on', window.date)
    .maybeSingle();
  if (readErr) throw new Error(`既存のアカウントの数字を読み込めませんでした: ${readErr.message}`);
  const row = mergeAccountRow({ platform, existing, followers, result, extra, now, window });
  const { error } = await supabase
    .from('sns_account_daily')
    .upsert({ platform, captured_on: window.date, ...row }, { onConflict: 'platform,captured_on' });
  if (error) throw new Error(`アカウントの数字を保存できませんでした: ${error.message}`);
  return 'ok';
}

module.exports = {
  PLATFORMS,
  CONFIG,
  COLUMNS,
  WINDOW_DAYS,
  DEADLINE_MS,
  CONCURRENCY,
  CHUNK_SIZE,
  AUTH_ALERT_AFTER_DAYS,
  AUTH_ALERT_INTERVAL_MS,
  jstDate,
  previousJstDayWindow,
  mergeInsightRow,
  mergeAccountRow,
  syudokuClicks,
  loadTargets,
  updateAuthState,
  runInsightsSync,
};
