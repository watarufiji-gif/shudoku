'use strict';

/**
 * 管理画面用の操作（sns-admin.js から action ごとに呼ぶ）。ルールは、すべてサーバー側で確かめる。
 *
 *   update_draft / approve / unapprove / schedule / publish_now / cancel_schedule
 *   bulk_plan / bulk_approve_schedule（まとめて承認して、Threads を次の空いている日の20:00に予約する）
 *   force_republish / resolve_as_published（「公開済みの可能性あり」を、人が確認して解決する）
 * 画面が表示のために読む action（読み取りだけ。lib/sns-admin-read.js）:
 *   list_drafts / poll_status / list_publications / settings_status / connection_test
 *
 * 承認していない下書きは、予約も今すぐ投稿もできない（ここで必ず拒否する。最後は publishOne も確かめる）。
 * 結果は { status, body }。ルール違反は HttpError（400 入力の不備 / 404 / 409 状態が合わない / 503 起動できない）。
 */

const { validatePlan, validateForSave, normalizeHashtagList, THREADS_LINK } = require('./sns-validate');
const { MAX_ATTEMPTS } = require('./publish');
const { isDryRun } = require('./dry-run');
const books = require('./books');
const notify = require('./notify');
const internal = require('./internal');
const adminRead = require('./sns-admin-read');
const tokens = require('./tokens');
const instagramClient = require('./instagram');
const threadsClient = require('./threads');

// 確認のための文言（リクエストに、完全一致で入れさせる）
const CONFIRM_FORCE = '公開されていないことを、InstagramまたはThreadsで確認しました';
const CONFIRM_RESOLVE = '公開されていることを確認しました';

const PLATFORMS = ['instagram', 'threads'];
const EDITABLE_KEYS = ['slides', 'hook', 'caption', 'hashtags', 'threads_text', 'threads_topic_tag'];
const DAY_MS = 24 * 60 * 60 * 1000;
const JST_MS = 9 * 60 * 60 * 1000;

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.extra = extra || {};
  }
}

const nowIso = (d = new Date()) => d.toISOString();
const bad = (message, extra) => new HttpError(400, message, extra);
const conflict = (message, extra) => new HttpError(409, message, extra);

// ── 予約時刻 ────────────────────────────────────────────────────────────────

/**
 * 予約時刻の初期値（JST）：
 *   12:00 より前 → 当日 12:00 ／ 12:00〜21:00 → 次の15分の枠（14:07 → 14:15）／ 21:00 以降 → 翌日 12:00
 */
function defaultScheduledAt(now = new Date()) {
  const jstMs = now.getTime() + JST_MS;
  const dayStartJst = Math.floor(jstMs / DAY_MS) * DAY_MS;
  const minutes = (jstMs - dayStartJst) / 60000;
  let target;
  if (minutes < 12 * 60) target = dayStartJst + 12 * 60 * 60000;
  else if (minutes < 21 * 60) target = dayStartJst + (Math.floor(minutes / 15) + 1) * 15 * 60000;
  else target = dayStartJst + DAY_MS + 12 * 60 * 60000;
  return new Date(target - JST_MS);
}

/** +09:00 つきの ISO（画面への返却用）。 */
function toJstIso(date) {
  const j = new Date(date.getTime() + JST_MS);
  return `${j.toISOString().slice(0, 19)}+09:00`;
}

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** 時刻のオフセット（+09:00 など）が付いた ISO だけを受け付ける。過去は、allowPast のときだけ許す。 */
function parseScheduledAt(input, now, { allowPast = false } = {}) {
  if (typeof input !== 'string' || !ISO_WITH_OFFSET.test(input)) {
    throw bad('scheduled_at は、+09:00 などのオフセットつきの ISO 形式で指定してください（例: 2026-11-21T12:00:00+09:00）。');
  }
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) throw bad('scheduled_at が正しい日時ではありません。');
  if (!allowPast && date.getTime() < now.getTime()) throw bad('過去の時刻は指定できません。今すぐ公開するときは publish_now を使ってください。');
  return date;
}

// ── 読み込み・内容 ───────────────────────────────────────────────────────────

async function loadPost(supabase, postId) {
  if (!postId || typeof postId !== 'string') throw bad('post_id は必須です。');
  const { data, error } = await supabase.from('sns_posts').select('*').eq('id', postId).maybeSingle();
  if (error) throw new Error(`下書きを読み込めませんでした: ${error.message}`);
  if (!data) throw new HttpError(404, '下書きが見つかりません。');
  return data;
}

async function loadPublication(supabase, publicationId) {
  if (!publicationId || typeof publicationId !== 'string') throw bad('publication_id は必須です。');
  const { data, error } = await supabase.from('sns_publications').select('*').eq('id', publicationId).maybeSingle();
  if (error) throw new Error(`公開情報を読み込めませんでした: ${error.message}`);
  if (!data) throw new HttpError(404, '公開情報が見つかりません。');
  return data;
}

async function publicationsOf(supabase, postId) {
  const { data, error } = await supabase.from('sns_publications').select('*').eq('post_id', postId);
  if (error) throw new Error(`公開情報を読み込めませんでした: ${error.message}`);
  return data || [];
}

/**
 * 下書きの一覧用：本のデータを、microCMS へ1回の問い合わせでまとめて取る（Map: book_slug||post.id → 本）。
 * 取れない・見つからない下書きは、題名だけの代わりのデータにする（bookFor と同じ）。
 */
async function booksFor(posts, deps) {
  const fallback = (post) => ({ title: post.book_title || post.source_title || '', author: '', quote: '' });
  const slugs = [...new Set(posts.map((p) => p.book_slug).filter(Boolean))];
  let found = new Map();
  if (slugs.length) {
    try {
      if (typeof deps.books.fetchBooksBySlugs === 'function') {
        found = new Map((await deps.books.fetchBooksBySlugs(slugs)).map((b) => [b.slug, b]));
      } else {
        // 一括取得が無い差し替え（テスト）では、slug ごとに並行で取る
        const list = await Promise.all(slugs.map((s) => deps.books.fetchBookBySlug(s).then((b) => [s, b]).catch(() => [s, null])));
        found = new Map(list.filter(([, b]) => b));
      }
    } catch (err) {
      console.warn(`[sns-admin] 本のデータを取得できませんでした（題名だけで判定します）: ${err.message}`);
    }
  }
  return new Map(posts.map((p) => [p.book_slug || p.id, found.get(p.book_slug) || fallback(p)]));
}

/** 禁止語の判定などに使う本のデータ。microCMS から取れなければ、題名だけで判定する。 */
async function bookFor(post, deps) {
  try {
    if (post.book_slug) {
      const b = await deps.books.fetchBookBySlug(post.book_slug);
      if (b) return b;
    }
  } catch (err) {
    console.warn(`[sns-admin] 本のデータを取得できませんでした（題名だけで判定します）: ${err.message}`);
  }
  return { title: post.book_title || post.source_title || '', author: '', quote: '' };
}

function contentOf(post) {
  const slides = Array.isArray(post.slides) ? post.slides : [];
  return {
    slides,
    hook: post.hook || (slides[0] && slides[0].headline) || '',
    caption: post.caption || '',
    hashtags: post.hashtags || [],
    threads_text: post.threads_text || '',
    threads_topic_tag: post.threads_topic_tag || '',
  };
}

const slideKey = (slides) => JSON.stringify((slides || []).map((s) => [s.headline || '', s.subtext || '']));

function assertPlatform(platform) {
  if (!PLATFORMS.includes(platform)) throw bad(`platform は ${PLATFORMS.join(' / ')} のどちらかです。`);
}

function assertReadyFor(post, platform) {
  if (post.status !== 'approved') {
    throw conflict('承認していない下書きは、予約も今すぐ投稿もできません。先に承認してください。');
  }
  if (post.gen_status !== 'ready') throw conflict(`下書きの画像を作成中、または作成に失敗しています（状態: ${post.gen_status}）。`);
  if (!Array.isArray(post.image_urls) || post.image_urls.length < 2) throw conflict('画像がありません。');
  if (platform === 'instagram' && !String(post.caption || '').trim()) throw conflict('Instagram のキャプションが空です。');
  if (platform === 'threads' && !String(post.threads_text || '').trim()) throw conflict('Threads の本文が空です。');
}

/** 予約済みの公開を取り消す（取り消し対象は scheduled だけ。published はそのまま）。 */
async function cancelScheduled(supabase, postId) {
  const { data, error } = await supabase
    .from('sns_publications')
    .update({ status: 'canceled', updated_at: nowIso() })
    .eq('post_id', postId)
    .eq('status', 'scheduled')
    .select();
  if (error) throw new Error(`予約を取り消せませんでした: ${error.message}`);
  return (data || []).length;
}


// ── まとめて承認して予約 ─────────────────────────────────────────────────────

const BULK_MAX = 10;
const BULK_HOUR_JST = 20;
const BULK_PLATFORM = 'threads';
// 枠が埋まっているとみなす公開（取り消したものは、空いているとみなす）
const OCCUPYING = ['scheduled', 'publishing', 'published', 'failed'];

/** JST の日付（YYYY-MM-DD）。 */
const jstDateKey = (date) => new Date(date.getTime() + JST_MS).toISOString().slice(0, 10);

/**
 * Threads の「次の空いている日の 20:00（JST）」を、count 個、順に返す。
 *   ・土曜（JST）は除く
 *   ・すでに Threads の予約・公開がある日は除く（取り消したものは数えない）
 *   ・今より後の 20:00 だけ（今日の 20:00 を過ぎていれば、明日から）
 * 戻り値: Date[]（昇順）
 */
async function nextFreeSlots({ supabase, now, count }) {
  const { data, error } = await supabase.from('sns_publications').select('status, scheduled_at, published_at').eq('platform', BULK_PLATFORM);
  if (error) throw new Error(`Threads の予約を読み込めませんでした: ${error.message}`);
  const taken = new Set();
  for (const p of data || []) {
    if (!OCCUPYING.includes(p.status)) continue;
    const at = p.scheduled_at || p.published_at;
    if (at) taken.add(jstDateKey(new Date(at)));
  }
  const slots = [];
  const todayStartJst = Math.floor((now.getTime() + JST_MS) / DAY_MS) * DAY_MS;
  for (let i = 0; slots.length < count && i < 800; i++) {
    const dayStart = todayStartJst + i * DAY_MS;
    const slot = new Date(dayStart + BULK_HOUR_JST * 3600000 - JST_MS);
    if (slot.getTime() <= now.getTime()) continue;
    if (new Date(dayStart).getUTCDay() === 6) continue; // 土曜（JST）
    if (taken.has(jstDateKey(slot))) continue;
    slots.push(slot);
  }
  return slots;
}

function bulkIds(body) {
  const ids = body.post_ids;
  if (!Array.isArray(ids) || !ids.length) throw bad('post_ids（まとめて扱う下書き）は必須です。');
  if (ids.some((id) => typeof id !== 'string' || !id)) throw bad('post_ids が正しくありません。');
  const unique = [...new Set(ids)];
  if (unique.length > BULK_MAX) throw bad(`一度に扱えるのは${BULK_MAX}件までです（${unique.length}件）。`);
  return unique;
}

/** まとめて承認できる下書きか（gen_status=ready・draft・禁止語などの警告なし・画像のはみ出しなし）。理由があれば返す。 */
async function bulkIneligible(post, deps) {
  if (post.status !== 'draft') return `承認できるのは下書き（draft）だけです（いまの状態: ${post.status}）。`;
  if (post.gen_status !== 'ready') return `画像を作成中、または作成に失敗しています（状態: ${post.gen_status}）。`;
  if (!Array.isArray(post.image_urls) || post.image_urls.length !== 10) return `画像が10枚そろっていません（${(post.image_urls || []).length}枚）。`;
  if ((post.render_warnings || []).length) return '画像に収まらなかったスライドがあります。画面で確認してから、1件ずつ承認してください。';
  const result = validatePlan(contentOf(post), await bookFor(post, deps));
  if (!result.ok) return `検証に通りません（${result.errors.map((e) => e.message).join(' / ')}）`;
  return null;
}

async function assertThreadsConnected(supabase, now) {
  const conn = adminRead.platformReady(BULK_PLATFORM, await tokens.getTokenRecord(supabase, BULK_PLATFORM, now));
  if (!conn.ready) throw conflict(conn.message);
}

// ── 操作 ────────────────────────────────────────────────────────────────────

const actions = {
  /** 下書きを直す。承認済みなら draft に戻して予約を取り消す。スライドの文言が変わったら画像を作り直す。 */
  async update_draft({ supabase, deps }, body) {
    const patch = body.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('patch（直す項目）は必須です。');
    const unknown = Object.keys(patch).filter((k) => !EDITABLE_KEYS.includes(k));
    if (unknown.length) throw bad(`直せない項目です: ${unknown.join('、')}（直せるのは ${EDITABLE_KEYS.join('、')}）。`);
    if (!Object.keys(patch).length) throw bad('patch が空です。');

    const post = await loadPost(supabase, body.post_id);
    if (post.status === 'archived') throw conflict('アーカイブ済みの下書きは直せません。');
    const pubs = await publicationsOf(supabase, post.id);
    if (pubs.some((p) => p.status === 'publishing')) throw conflict('公開中の媒体があるため、いまは直せません。公開が終わってから直してください。');
    if (post.gen_status === 'generating' || post.gen_status === 'needs_render') throw conflict('画像を作成中のため、いまは直せません。終わってから直してください。');

    // 直した内容を重ねて、検証する（保存の時点では、構造・長さの違反だけを止める）
    const merged = { ...contentOf(post), ...patch };
    if (patch.slides) {
      if (!Array.isArray(patch.slides)) throw bad('slides は配列です。');
      if (patch.hook === undefined && patch.slides[0]) merged.hook = patch.slides[0].headline;
    }
    const book = await bookFor(post, deps);
    const check = validateForSave(merged, book);
    if (check.errors.length) throw bad('保存できません。内容を直してください。', { errors: check.errors, warnings: check.warnings });

    const value = check.value;
    // 画面から来た slides に motifs が無くても、1枚目のモチーフは引き継ぐ（文言の直しで絵が消えない）
    if (value.slides[0] && !value.slides[0].motifs && post.slides && post.slides[0] && post.slides[0].motifs) value.slides[0].motifs = post.slides[0].motifs;
    const changedSlides = slideKey(value.slides) !== slideKey(post.slides);
    const wasApproved = post.status === 'approved';

    const update = {
      slides: value.slides,
      hook: value.hook,
      caption: value.caption,
      hashtags: normalizeHashtagList(value.hashtags),
      threads_text: value.threads_text,
      threads_topic_tag: value.threads_topic_tag,
      status: wasApproved ? 'draft' : post.status, // 承認した内容と変わるため、承認を取り消す
      updated_at: nowIso(),
    };
    if (changedSlides) {
      update.gen_status = 'generating';
      update.gen_error = null;
    }
    const { error } = await supabase.from('sns_posts').update(update).eq('id', post.id);
    if (error) throw new Error(`下書きを保存できませんでした: ${error.message}`);

    // 承認を取り消したので、予約済みの公開も取り消す（published はそのまま）
    const canceled = wasApproved ? await cancelScheduled(supabase, post.id) : 0;

    let rendering = false;
    let renderError = null;
    if (changedSlides) {
      try {
        await deps.callInternal('render', { post_id: post.id });
        rendering = true;
      } catch (err) {
        renderError = `画像の作り直しを開始できませんでした: ${err.message}`;
        await supabase.from('sns_posts').update({ gen_status: 'failed', gen_error: renderError, updated_at: nowIso() }).eq('id', post.id);
      }
    }
    return {
      status: 200,
      body: { ok: true, postId: post.id, status: update.status, approvalRevoked: wasApproved, canceledPublications: canceled, rendering, renderError, warnings: check.warnings },
    };
  },

  /** 承認する。全体の検証（禁止語を含む）に合格し、画像がそろっているときだけ。 */
  async approve({ supabase, deps }, body) {
    const post = await loadPost(supabase, body.post_id);
    if (post.status !== 'draft') throw conflict(`承認できるのは下書き（draft）だけです（いまの状態: ${post.status}）。`);
    if (post.gen_status !== 'ready') throw conflict(`画像を作成中、または作成に失敗しているため、承認できません（状態: ${post.gen_status}）。`);
    if (!Array.isArray(post.image_urls) || post.image_urls.length !== 10) throw conflict(`画像が10枚そろっていません（${(post.image_urls || []).length}枚）。`);

    const book = await bookFor(post, deps);
    const result = validatePlan(contentOf(post), book);
    if (!result.ok) throw bad('検証に通らないため、承認できません。直してから、もう一度承認してください。', { errors: result.errors });

    const warnings = post.render_warnings || [];
    if (warnings.length && body.accept_render_warnings !== true) {
      throw conflict(`画像に収まらなかったスライドがあります（スライド${warnings.map((w) => w.slide).join('、')}）。文言を短くするか、accept_render_warnings: true を付けて承認してください。`, { render_warnings: warnings });
    }

    const { data, error } = await supabase
      .from('sns_posts')
      .update({ status: 'approved', updated_at: nowIso() })
      .eq('id', post.id)
      .eq('status', 'draft')
      .select()
      .maybeSingle();
    if (error) throw new Error(`承認を保存できませんでした: ${error.message}`);
    if (!data) throw conflict('承認できませんでした（状態が、直前に変わりました）。');
    return { status: 200, body: { ok: true, postId: post.id, status: 'approved' } };
  },

  /** 承認を取り消す。予約済みの公開も取り消す。公開中があれば拒否。 */
  async unapprove({ supabase }, body) {
    const post = await loadPost(supabase, body.post_id);
    if (post.status !== 'approved') throw conflict(`承認済みの下書きだけが対象です（いまの状態: ${post.status}）。`);
    const pubs = await publicationsOf(supabase, post.id);
    if (pubs.some((p) => p.status === 'publishing')) throw conflict('公開中の媒体があるため、承認を取り消せません。');
    const { error } = await supabase.from('sns_posts').update({ status: 'draft', updated_at: nowIso() }).eq('id', post.id).eq('status', 'approved');
    if (error) throw new Error(`承認を取り消せませんでした: ${error.message}`);
    const canceled = await cancelScheduled(supabase, post.id);
    return { status: 200, body: { ok: true, postId: post.id, status: 'draft', canceledPublications: canceled } };
  },

  /** 媒体ごとに予約する（承認済みの下書きだけ）。 */
  async schedule({ supabase, now }, body) {
    assertPlatform(body.platform);
    const scheduledAt = body.scheduled_at === undefined || body.scheduled_at === null
      ? defaultScheduledAt(now)
      : parseScheduledAt(body.scheduled_at, now);
    const pub = await upsertScheduled({ supabase, now, postId: body.post_id, platform: body.platform, scheduledAt });
    return { status: 200, body: { ok: true, publicationId: pub.id, platform: pub.platform, status: pub.status, scheduled_at: toJstIso(scheduledAt), defaulted: body.scheduled_at == null } };
  },

  /**
   * まとめて承認して予約する前の確認用（何も変更しない）。選んだ下書きごとに、承認できるかと、
   * Threads の予約日時（次の空いている日の 20:00 JST。土曜は除く）を返す。
   */
  async bulk_plan({ supabase, now, deps }, body) {
    const ids = bulkIds(body);
    await assertThreadsConnected(supabase, now);
    const items = [];
    for (const id of ids) {
      const post = await loadPost(supabase, id);
      items.push({ post, reason: await bulkIneligible(post, deps) });
    }
    const slots = await nextFreeSlots({ supabase, now, count: items.filter((x) => !x.reason).length });
    let k = 0;
    const plan = items.map(({ post, reason }) => ({
      post_id: post.id,
      book_title: post.book_title || post.source_title || '',
      hook: post.hook || '',
      eligible: !reason,
      reason: reason || null,
      scheduled_at: reason ? null : toJstIso(slots[k++]),
    }));
    return { status: 200, body: { ok: true, platform: BULK_PLATFORM, plan } };
  },

  /**
   * 選んだ下書きを、1本ずつ「承認 → Threads を予約」する（Instagram は予約しない）。確認画面で見せた予約日時（expected）と、
   * いま計算した日時が違えば、何もせず 409（予約の空きが変わったため）。1件が失敗しても、ほかは続ける。
   * 予約に失敗した下書きは、承認を取り消して下書きに戻す。
   */
  async bulk_approve_schedule({ supabase, now, deps }, body) {
    const ids = bulkIds(body);
    if (body.confirm !== true) throw bad('まとめて承認して予約するには、confirm: true が必要です。');
    if (!Array.isArray(body.expected)) throw bad('expected（確認画面で見せた予約日時）は必須です。');
    await assertThreadsConnected(supabase, now);

    const posts = [];
    for (const id of ids) posts.push(await loadPost(supabase, id));
    const reasons = [];
    for (const post of posts) reasons.push(await bulkIneligible(post, deps));
    const slots = await nextFreeSlots({ supabase, now, count: reasons.filter((r) => !r).length });
    let k = 0;
    const planned = posts.map((post, i) => ({ post, reason: reasons[i], slot: reasons[i] ? null : slots[k++] }));

    // 確認したときと同じ予約になるか
    const expected = new Map(body.expected.map((e) => [e && e.post_id, e && e.scheduled_at]));
    for (const { post, slot } of planned) {
      if (!slot) continue;
      const was = expected.get(post.id);
      if (!was || new Date(was).getTime() !== slot.getTime()) {
        throw conflict('予約の空きが、確認したときから変わりました。もう一度、確認からやり直してください。');
      }
    }

    const results = [];
    for (const { post, reason, slot } of planned) {
      const base = { post_id: post.id, book_title: post.book_title || post.source_title || '' };
      if (reason) { results.push({ ...base, ok: false, error: reason }); continue; }
      try {
        await actions.approve({ supabase, deps }, { post_id: post.id });
      } catch (err) {
        results.push({ ...base, ok: false, error: err.message });
        continue;
      }
      try {
        await upsertScheduled({ supabase, now, postId: post.id, platform: BULK_PLATFORM, scheduledAt: slot });
        results.push({ ...base, ok: true, scheduled_at: toJstIso(slot) });
      } catch (err) {
        try { await actions.unapprove({ supabase }, { post_id: post.id }); } catch (_) { /* 戻せなくても、結果は返す */ }
        results.push({ ...base, ok: false, error: `予約できなかったため、承認を取り消しました: ${err.message}` });
      }
    }
    const okCount = results.filter((r) => r.ok).length;
    return { status: 200, body: { ok: true, platform: BULK_PLATFORM, scheduled: okCount, failed: results.length - okCount, results } };
  },

  /** 今すぐ投稿する（確認つき）。起動できなくても、予約は残り、15分以内の定期実行が拾う。 */
  async publish_now({ supabase, now, deps }, body) {
    assertPlatform(body.platform);
    if (body.confirm !== true) throw bad('今すぐ投稿するには、confirm: true が必要です（取り消せません）。');
    const pub = await upsertScheduled({ supabase, now, postId: body.post_id, platform: body.platform, scheduledAt: now });
    try {
      await deps.callInternal('publish', { publication_id: pub.id });
    } catch (err) {
      return {
        status: 202,
        body: { ok: true, publicationId: pub.id, platform: pub.platform, started: false, note: `すぐには起動できませんでした（${err.message}）。15分以内の定期実行で、公開されます。` },
      };
    }
    return { status: 202, body: { ok: true, publicationId: pub.id, platform: pub.platform, started: true } };
  },

  /** 予約を取り消す（scheduled、または自動の再試行中の failed）。 */
  async cancel_schedule({ supabase }, body) {
    const pub = await loadPublication(supabase, body.publication_id);
    const cancelable = pub.status === 'scheduled' || (pub.status === 'failed' && (pub.attempts || 0) < MAX_ATTEMPTS && !pub.external_id);
    if (!cancelable) throw conflict(`取り消せるのは、予約済み（scheduled）か、自動の再試行中の失敗だけです（いまの状態: ${pub.status}）。`);
    const { data, error } = await supabase
      .from('sns_publications')
      .update({ status: 'canceled', updated_at: nowIso() })
      .eq('id', pub.id)
      .eq('status', pub.status)
      .select()
      .maybeSingle();
    if (error) throw new Error(`予約を取り消せませんでした: ${error.message}`);
    if (!data) throw conflict('取り消せませんでした（状態が、直前に変わりました）。');
    return { status: 200, body: { ok: true, publicationId: pub.id, status: 'canceled' } };
  },

  /**
   * 「公開済みの可能性あり」（failed で attempts が上限、external_id なし）の公開を、人が確認したうえで再実行する。
   * 確認の文言が完全に一致したときだけ。force は、内部呼び出しで、公開の本体にだけ渡す。
   */
  async force_republish({ supabase, deps }, body) {
    const pub = await loadPublication(supabase, body.publication_id);
    assertPlatform(body.platform);
    if (body.platform !== pub.platform) throw bad(`platform が、この公開（${pub.platform}）と一致しません。`);
    if (body.confirm_text !== CONFIRM_FORCE) throw bad(`確認の文言が一致しません。次の文を、そのまま入れてください：「${CONFIRM_FORCE}」`);
    if (pub.status !== 'failed' || (pub.attempts || 0) < MAX_ATTEMPTS) throw conflict('再実行できるのは、再試行の上限に達した失敗（公開済みの可能性あり）だけです。');
    if (pub.external_id) throw conflict('すでに公開されています（external_id があります）。resolve_as_published で閉じてください。');
    const post = await loadPost(supabase, pub.post_id);
    if (post.status !== 'approved') throw conflict('承認していない下書きは、公開できません。');
    try {
      await deps.callInternal('publish', { publication_id: pub.id, force: true });
    } catch (err) {
      throw new HttpError(503, `再実行を開始できませんでした: ${err.message}`);
    }
    await deps.notify.notifyForceRepublish({ platform: pub.platform, publicationId: pub.id, postId: pub.post_id });
    return { status: 202, body: { ok: true, publicationId: pub.id, forced: true } };
  },

  /** 実際には公開されていた場合に、再投稿せずに、行を閉じる（投稿のURLが必要）。 */
  async resolve_as_published({ supabase, now }, body) {
    const pub = await loadPublication(supabase, body.publication_id);
    assertPlatform(body.platform);
    if (body.platform !== pub.platform) throw bad(`platform が、この公開（${pub.platform}）と一致しません。`);
    if (body.confirm_text !== CONFIRM_RESOLVE) throw bad(`確認の文言が一致しません。次の文を、そのまま入れてください：「${CONFIRM_RESOLVE}」`);
    if (pub.status !== 'failed' || (pub.attempts || 0) < MAX_ATTEMPTS) throw conflict('閉じられるのは、再試行の上限に達した失敗（公開済みの可能性あり）だけです。');
    const permalink = validatePermalink(body.permalink, pub.platform);
    const { data, error } = await supabase
      .from('sns_publications')
      .update({
        status: 'published',
        permalink,
        external_id: body.external_id || pub.external_id || null,
        published_at: nowIso(now),
        error_message: null,
        updated_at: nowIso(),
      })
      .eq('id', pub.id)
      .eq('status', 'failed')
      .select()
      .maybeSingle();
    if (error) throw new Error(`公開済みとして保存できませんでした: ${error.message}`);
    if (!data) throw conflict('閉じられませんでした（状態が、直前に変わりました）。');
    return { status: 200, body: { ok: true, publicationId: pub.id, status: 'published', permalink } };
  },
};

/** 投稿のURLは、instagram.com か threads.com / threads.net のものだけ（媒体に合うもの）。 */
function validatePermalink(value, platform) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch {
    throw bad('permalink（投稿のURL）が正しくありません。');
  }
  if (url.protocol !== 'https:') throw bad('permalink は https のURLにしてください。');
  const host = url.hostname.toLowerCase();
  const inDomain = (domain) => host === domain || host.endsWith(`.${domain}`);
  const ok = platform === 'instagram' ? inDomain('instagram.com') : inDomain('threads.com') || inDomain('threads.net');
  if (!ok) throw bad(platform === 'instagram' ? 'Instagram の投稿URL（instagram.com）だけを受け付けます。' : 'Threads の投稿URL（threads.com または threads.net）だけを受け付けます。');
  return url.toString();
}

/** schedule / publish_now の共通：承認済みの確認 → 公開の行を、予約の状態にする（作る or 更新）。 */
async function upsertScheduled({ supabase, now, postId, platform, scheduledAt }) {
  const post = await loadPost(supabase, postId);
  assertReadyFor(post, platform);
  // 接続されていない媒体（Instagram のトークンか IG_USER_ID が無い）は、予約の行を作らない（SNS_DRY_RUN のときも同じ）
  const conn = adminRead.platformReady(platform, await tokens.getTokenRecord(supabase, platform, now));
  if (!conn.ready) throw conflict(conn.message);

  const { data: existing, error: readErr } = await supabase.from('sns_publications').select('*').eq('post_id', post.id).eq('platform', platform).maybeSingle();
  if (readErr) throw new Error(`公開情報を読み込めませんでした: ${readErr.message}`);

  const row = { status: 'scheduled', scheduled_at: scheduledAt.toISOString(), attempts: 0, container_id: null, external_id: null, permalink: null, error_message: null, published_at: null };

  if (!existing) {
    const { data, error } = await supabase.from('sns_publications').insert({ post_id: post.id, platform, ...row }).select().maybeSingle();
    if (error) {
      if (error.code === '23505') throw conflict('この媒体は、すでに予約されています。もう一度、読み込んでください。');
      throw new Error(`予約を保存できませんでした: ${error.message}`);
    }
    return data;
  }

  if (existing.status === 'published') throw conflict('この媒体は、すでに公開済みです。');
  if (existing.status === 'publishing') throw conflict('この媒体は、いま公開中です。');
  if (existing.external_id) throw conflict('公開は済んでいる可能性があります（external_id があります）。resolve_as_published で閉じてください。');
  if (existing.status === 'failed' && (existing.attempts || 0) >= MAX_ATTEMPTS) {
    throw conflict('公開済みの可能性があります。InstagramまたはThreadsで確認し、resolve_as_published（公開済みとして閉じる）か force_republish（再実行）を使ってください。');
  }

  const { data, error } = await supabase
    .from('sns_publications')
    .update({ ...row, updated_at: nowIso() })
    .eq('id', existing.id)
    .in('status', ['scheduled', 'failed', 'canceled'])
    .select()
    .maybeSingle();
  if (error) throw new Error(`予約を保存できませんでした: ${error.message}`);
  if (!data) throw conflict('予約できませんでした（状態が、直前に変わりました）。');
  return data;
}

/** action を実行する。deps と now は、テストで差し替える。 */
async function runAction(supabase, action, body, { now = new Date(), deps = {} } = {}) {
  const d = { books, notify, callInternal: internal.callInternal, instagram: instagramClient, threads: threadsClient, ...deps };
  const read = adminRead.readActions[action];
  if (read) {
    const ctx = {
      supabase,
      body: body || {},
      now,
      deps: { ...d, bookFor: (post) => bookFor(post, d), booksFor: (posts) => booksFor(posts, d), contentOf },
      http: (status, message) => new HttpError(status, message),
    };
    const result = await read(ctx);
    return { status: result.status, body: { ok: true, ...result.body } };
  }
  const fn = actions[action];
  if (!fn) throw bad(`不明な action です: ${action}（${[...Object.keys(actions), ...adminRead.READ_ACTIONS].join(' / ')}）`);
  return fn({ supabase, now, deps: d }, body || {});
}

module.exports = {
  HttpError,
  CONFIRM_FORCE,
  CONFIRM_RESOLVE,
  ACTIONS: Object.keys(actions),
  READ_ACTIONS: adminRead.READ_ACTIONS,
  defaultScheduledAt,
  nextFreeSlots,
  BULK_MAX,
  toJstIso,
  parseScheduledAt,
  validatePermalink,
  runAction,
  // 検証用
  _isDryRun: isDryRun,
  _link: THREADS_LINK,
};
