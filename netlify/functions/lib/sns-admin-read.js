'use strict';

/**
 * 管理画面 /admin-sns が表示のために読む action（sns-admin.js から、sns-admin-actions.js 経由で呼ぶ）。
 * どれも読み取りだけで、DB を書き換えない。トークンの値は、戻り値に含めない。
 *
 *   list_drafts       … 下書きと、その公開（媒体別）。承認前の下書きには、承認で止まる理由（warnings）を付ける
 *   poll_status       … 5秒ごとの取り直し用。list_drafts と同じ形（warnings は付けない）
 *   list_publications … 投稿管理表：公開ごとの最新値と前日からの値、期間の集計
 *   settings_status   … トークンの有無・有効期限・最終更新（値は出さない）
 *   connection_test   … 接続テスト（GET /me 相当でアカウント名を返す）
 *
 * どの戻り値にも alerts（「公開済みの可能性あり」で止まった公開）を入れる。画面の一番上の赤い帯に使う。
 */

const { validatePlan } = require('./sns-validate');
const { MAX_ATTEMPTS } = require('./publish');
const tokens = require('./tokens');
const instagram = require('./instagram');
const threads = require('./threads');
const { scrubMessage } = require('./insights-api');

const DAY_MS = 24 * 60 * 60 * 1000;
const JST_MS = 9 * 60 * 60 * 1000;
const DRAFT_LIMIT = 30;
const PERIODS = ['4w', 'month', 'all'];
const PLATFORMS = ['instagram', 'threads'];

const isStuck = (pub) => pub && pub.status === 'failed' && (pub.attempts || 0) >= MAX_ATTEMPTS && !pub.external_id;

/* http(status, message) は、呼び出し側（sns-admin-actions.js）から渡される HttpError の作り方 */
const jstDateOf = (d) => new Date(d.getTime() + JST_MS).toISOString().slice(0, 10);

/** 期間の始まり（Date）。全期間は null。月は、日本時間の月初 0:00。 */
function periodStart(period, now) {
  if (period === 'all') return null;
  if (period === 'month') {
    const j = new Date(now.getTime() + JST_MS);
    return new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - JST_MS);
  }
  return new Date(now.getTime() - 28 * DAY_MS); // 直近4週
}

async function must(promise, what) {
  const { data, error } = await promise;
  if (error) throw new Error(`${what}を読み込めませんでした: ${error.message}`);
  return data || [];
}

/** 止まった公開（stuck）と、その下書き（postById）から、赤い帯の中身を作る。問い合わせはしない。 */
function alertsFrom(stuck, postById, { includeTest = false } = {}) {
  return stuck
    .filter((p) => includeTest || !(postById.get(p.post_id) || {}).is_test)
    .sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')))
    .map((p) => {
      const post = postById.get(p.post_id) || {};
      return {
        publication_id: p.id,
        post_id: p.post_id,
        platform: p.platform,
        book_title: post.book_title || post.source_title || '',
        error_message: p.error_message || null,
        attempts: p.attempts || 0,
      };
    });
}

/** 「公開済みの可能性あり」で止まった公開の一覧（画面の赤い帯）。テスト用の行は、includeTest のときだけ。 */
async function loadAlerts(supabase, { includeTest = false } = {}) {
  const failed = await must(supabase.from('sns_publications').select('*').eq('status', 'failed'), '止まった公開');
  const stuck = failed.filter(isStuck);
  if (!stuck.length) return [];
  const posts = await must(supabase.from('sns_posts').select('id, book_title, source_title, is_test').in('id', [...new Set(stuck.map((p) => p.post_id))]), '下書き');
  return alertsFrom(stuck, new Map(posts.map((p) => [p.id, p])), { includeTest });
}

/** 画面に渡す公開の項目（container_id などの内部の値は渡さない）。 */
const publicPub = (p) => ({
  id: p.id,
  platform: p.platform,
  status: p.status,
  attempts: p.attempts || 0,
  scheduled_at: p.scheduled_at || null,
  published_at: p.published_at || null,
  permalink: p.permalink || null,
  external_id: p.external_id || null,
  error_message: p.error_message || null,
});

// ── 下書き ──────────────────────────────────────────────────────────────────

async function listDrafts({ supabase, body, deps, withWarnings = true }) {
  const includeTest = body.include_test === true;
  let query = supabase.from('sns_posts').select('*').neq('status', 'archived');
  if (!includeTest) query = query.eq('is_test', false);
  // 赤い帯の問い合わせは、下書きの読み込みと同時に走らせる（Supabase との往復が遅いので、直列にしない）
  const alertsPromise = loadAlerts(supabase, { includeTest });
  const posts = await must(query.order('created_at', { ascending: false }).limit(DRAFT_LIMIT), '下書き');

  // 承認前の下書きの分だけ、microCMS をまとめて1回で取る
  const needsBook = (post) => withWarnings && post.status === 'draft' && post.gen_status === 'ready';
  const booksPromise = posts.some(needsBook) ? deps.booksFor(posts.filter(needsBook)) : Promise.resolve(new Map());
  const pubsPromise = posts.length ? must(supabase.from('sns_publications').select('*').in('post_id', posts.map((p) => p.id)), '公開情報') : Promise.resolve([]);
  const [pubs, bookMap, alerts] = await Promise.all([pubsPromise, booksPromise, alertsPromise]);

  const out = [];
  for (const post of posts) {
    let warnings = [];
    if (needsBook(post)) {
      const book = bookMap.get(post.book_slug || post.id);
      const result = validatePlan(deps.contentOf(post), book);
      warnings = result.errors.map((e) => ({ field: e.field, message: e.message }));
    }
    out.push({
      id: post.id,
      book_title: post.book_title || post.source_title || '',
      book_slug: post.book_slug || null,
      issue_label: post.issue_label || '',
      origin: post.origin,
      is_test: Boolean(post.is_test),
      status: post.status,
      gen_status: post.gen_status,
      gen_error: post.gen_error || null,
      hook: post.hook || '',
      slides: Array.isArray(post.slides) ? post.slides : [],
      image_urls: Array.isArray(post.image_urls) ? post.image_urls : [],
      render_warnings: Array.isArray(post.render_warnings) ? post.render_warnings : [],
      warnings,
      caption: post.caption || '',
      hashtags: post.hashtags || [],
      threads_text: post.threads_text || '',
      threads_topic_tag: post.threads_topic_tag || '',
      updated_at: post.updated_at || null,
      publications: pubs.filter((p) => p.post_id === post.id).map(publicPub),
    });
  }
  return { status: 200, body: { posts: out, alerts } };
}

// ── 投稿管理表 ──────────────────────────────────────────────────────────────

const INSIGHT_KEYS = ['views', 'reach', 'likes', 'comments', 'saves', 'shares', 'replies', 'reposts', 'quotes', 'clicks', 'profile_visits'];
const pickInsight = (row) => (row ? { captured_on: row.captured_on, ...Object.fromEntries(INSIGHT_KEYS.map((k) => [k, row[k] == null ? null : row[k]])) } : null);

async function listPublications({ supabase, body, now, http }) {
  const period = body.period === undefined ? '4w' : body.period;
  if (!PERIODS.includes(period)) throw http(400, `period は ${PERIODS.join(' / ')} のどれかです。`);
  const includeTest = body.include_test === true;
  const start = periodStart(period, now);

  // 1回目（同時）: 公開情報・アカウントの数字・購読者。赤い帯は、公開情報から作る（別に問い合わせない）
  const [all, daily, subs] = await Promise.all([
    must(supabase.from('sns_publications').select('*').in('status', ['published', 'failed']), '公開情報'),
    must(supabase.from('sns_account_daily').select('*').eq('platform', 'threads'), 'アカウントの数字'),
    must(supabase.from('subscribers').select('source_detail, created_at, confirmed'), '購読者'),
  ]);
  const inPeriod = (p) => {
    if (isStuck(p)) return true; // 止まった公開は、期間に関係なく出す
    if (p.status !== 'published') return false;
    return !start || (p.published_at && new Date(p.published_at).getTime() >= start.getTime());
  };
  const pubs = all.filter(inPeriod);
  // 2回目（同時）: 下書き（題名・テスト印）と、数字。テストの行を除く前の全件分を取って、あとで絞る
  const [posts, ins] = pubs.length
    ? await Promise.all([
      must(supabase.from('sns_posts').select('id, book_title, source_title, issue_label, is_test').in('id', [...new Set(pubs.map((p) => p.post_id))]), '下書き'),
      must(supabase.from('sns_insights').select('*').in('publication_id', pubs.map((p) => p.id)), '数字'),
    ])
    : [[], []];
  const postById = new Map(posts.map((p) => [p.id, p]));
  const visible = pubs.filter((p) => includeTest || !(postById.get(p.post_id) || {}).is_test);
  const visibleIds = new Set(visible.map((p) => p.id));
  const byPub = new Map();
  for (const r of ins) {
    if (!visibleIds.has(r.publication_id)) continue;
    if (!byPub.has(r.publication_id)) byPub.set(r.publication_id, []);
    byPub.get(r.publication_id).push(r);
  }
  const rows = visible
    .map((p) => {
      const post = postById.get(p.post_id) || {};
      const list = (byPub.get(p.id) || []).slice().sort((a, b) => String(b.captured_on).localeCompare(String(a.captured_on)));
      return {
        publication_id: p.id,
        post_id: p.post_id,
        book_title: post.book_title || post.source_title || '',
        issue_label: post.issue_label || '',
        is_test: Boolean(post.is_test),
        platform: p.platform,
        status: p.status,
        attempts: p.attempts || 0,
        external_id: p.external_id || null,
        published_at: p.published_at || null,
        permalink: p.permalink || null,
        latest: pickInsight(list[0]),
        previous: pickInsight(list[1]),
      };
    })
    .sort((a, b) => String(b.published_at || '9999').localeCompare(String(a.published_at || '9999')));

  const summary = buildSummary({ daily, subs, rows, start });
  const alerts = alertsFrom(all.filter(isStuck).filter((p) => p.status === 'failed'), postById, { includeTest });
  return { status: 200, body: { period, rows, summary, alerts } };
}

function buildSummary({ daily, subs, rows, start }) {
  const published = rows.filter((r) => r.status === 'published');
  const reach = published.reduce((n, r) => n + ((r.latest && r.latest.reach) || 0), 0);
  const rates = published
    .filter((r) => r.latest && r.latest.reach > 0 && r.latest.saves != null)
    .map((r) => r.latest.saves / r.latest.reach);
  const saveRate = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;

  // Threads → syudoku.com のクリック：アカウント単位の1日ごとの値（raw.syudoku_clicks）を、期間で合計する
  const fromDate = start ? jstDateOf(start) : null;
  const clicks = daily
    .filter((d) => !fromDate || d.captured_on >= fromDate)
    .reduce((n, d) => n + (Number(d.raw && d.raw.syudoku_clicks) || 0), 0);
  const hasClicks = daily.some((d) => d.raw && d.raw.syudoku_clicks != null);

  // 期間内の購読数（source_detail が instagram / threads。まだ誰にも入っていなければ null = 未集計）
  const tracked = subs.some((s) => s.source_detail);
  const countFor = (platform) => subs.filter((s) => s.source_detail === platform && s.confirmed !== false && (!start || new Date(s.created_at).getTime() >= start.getTime())).length;

  return {
    posts: published.length,
    reach,
    save_rate: saveRate,
    syudoku_clicks: hasClicks ? clicks : null,
    subscribers: tracked ? { instagram: countFor('instagram'), threads: countFor('threads') } : { instagram: null, threads: null },
  };
}

// ── 設定・接続テスト ────────────────────────────────────────────────────────

const INSTAGRAM_NOT_CONNECTED = 'Instagram はまだ接続されていません。設定タブで接続してから予約してください。';

/**
 * 予約・今すぐ投稿に使えるか。Instagram は「ig_access_token が app_settings にある」かつ「IG_USER_ID がある」ときだけ使える
 * （SNS_DRY_RUN のときも同じ）。Threads の動きは変えない（常に true）。
 * 戻り値: { ready, message }。トークンの値は返さない。
 */
function platformReady(platform, rec, env = process.env) {
  if (platform !== 'instagram') return { ready: true, message: null };
  const ready = Boolean(rec && rec.token) && Boolean(String(env.IG_USER_ID || '').trim());
  return { ready, message: ready ? null : INSTAGRAM_NOT_CONNECTED };
}

async function settingsStatus({ supabase, now }) {
  // app_settings は4キーを1回で読み、赤い帯用の問い合わせと同時に走らせる
  const [recs, alerts] = await Promise.all([tokens.getTokenRecords(supabase, PLATFORMS, now), loadAlerts(supabase, { includeTest: true })]);
  const out = {};
  for (const platform of PLATFORMS) {
    const rec = recs[platform];
    const r = platformReady(platform, rec);
    out[platform] = {
      set: Boolean(rec.token),
      ready: r.ready,
      not_ready_message: r.message,
      expires_at: rec.expiresAt,
      days_left: rec.daysLeft,
      updated_at: rec.storedAt,
    };
  }
  return { status: 200, body: { tokens: out, alerts } };
}

async function connectionTest({ supabase, body, now, deps, http }) {
  if (!PLATFORMS.includes(body.platform)) throw http(400, `platform は ${PLATFORMS.join(' / ')} のどちらかです。`);
  let accessToken;
  try {
    accessToken = await tokens.requireToken(supabase, body.platform, now);
  } catch (err) {
    throw http(409, err.message);
  }
  const client = body.platform === 'threads' ? deps.threads : deps.instagram;
  try {
    const me = await client.getMe({ accessToken });
    return { status: 200, body: { ok: true, platform: body.platform, id: me.id, username: me.username } };
  } catch (err) {
    // トークンの値が、エラー文に含まれていても出さない
    throw http(502, scrubMessage(String(err.message || err)).split(accessToken).join('***'));
  }
}

const readActions = {
  list_drafts: (ctx) => listDrafts({ ...ctx, withWarnings: true }),
  poll_status: (ctx) => listDrafts({ ...ctx, withWarnings: false }),
  list_publications: listPublications,
  settings_status: settingsStatus,
  connection_test: connectionTest,
};

module.exports = { platformReady, INSTAGRAM_NOT_CONNECTED, readActions, READ_ACTIONS: Object.keys(readActions), isStuck, periodStart, loadAlerts, instagram, threads };
