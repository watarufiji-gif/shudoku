'use strict';

/**
 * 15分ごとの「期限の来た公開の起動」と「止まったままの publishing の救済」（sns-publish-due.js から呼ぶ）。
 *
 * 起動（startDue）:
 *   ・scheduled で scheduled_at <= 今 のもの、failed で attempts < 3 のもの（自動の再試行）を、古い順に最大5件
 *   ・承認済みの下書きのものだけ（承認が取り消された下書きの公開は、起動しない）
 *   ・1件ずつ callInternal('publish') で起動する。公開そのものは待たない（Scheduled Function は30秒で切れるため）
 *
 * 救済（rescueStale）:
 *   publishing のまま20分以上動かないものを、そのまま再試行すると、二重投稿になりうる。コンテナの状態を読んで分ける。
 *     external_id あり                    … 公開は済んでいる。permalink を取り直すだけなので、failed にして自動の再試行へ
 *     container_id も external_id も無い    … 公開の前に止まった。failed にして自動の再試行へ（attempts はそのまま）
 *     container_id あり・external_id 無し  … コンテナの状態を API で読む（Instagram は status_code、Threads は status）
 *        FINISHED（未公開）               … 同じ container_id で自動の再試行へ（attempts はそのまま）
 *        PUBLISHED（公開された）          … 再投稿しない。attempts を上限にして「resolve_as_published で閉じてください」＋メール
 *        ERROR / EXPIRED                  … container_id を消して、自動の再試行へ
 *        IN_PROGRESS                      … まだ処理中。今回は、何もしない（次の実行でもう一度見る）
 *        読めない（通信エラー・トークンなど）… 手動に回す：attempts を上限にして「公開済みの可能性あり。手動で確認」＋メール
 */

const instagram = require('./instagram');
const threads = require('./threads');
const tokens = require('./tokens');
const notify = require('./notify');
const { MAX_ATTEMPTS } = require('./publish');

const MAX_PER_RUN = 5;
const STALE_MS = 20 * 60 * 1000;

const nowIso = (d = new Date()) => d.toISOString();

// ── 起動 ────────────────────────────────────────────────────────────────────

/** 期限の来た公開を、古い順に最大 limit 件。承認済みの下書きのものだけ。 */
async function selectDue({ supabase, now = new Date(), limit = MAX_PER_RUN }) {
  const iso = nowIso(now);
  const { data: scheduled, error: e1 } = await supabase
    .from('sns_publications')
    .select('*')
    .eq('status', 'scheduled')
    .lte('scheduled_at', iso)
    .order('scheduled_at', { ascending: true })
    .limit(limit * 3);
  if (e1) throw new Error(`予約済みの公開を読み込めませんでした: ${e1.message}`);
  const { data: retry, error: e2 } = await supabase
    .from('sns_publications')
    .select('*')
    .eq('status', 'failed')
    .lt('attempts', MAX_ATTEMPTS)
    .order('updated_at', { ascending: true })
    .limit(limit * 3);
  if (e2) throw new Error(`再試行の対象を読み込めませんでした: ${e2.message}`);

  const candidates = [...(scheduled || []), ...(retry || [])]
    .sort((a, b) => String(a.scheduled_at || a.created_at || '').localeCompare(String(b.scheduled_at || b.created_at || '')));
  if (!candidates.length) return [];

  const postIds = [...new Set(candidates.map((c) => c.post_id))];
  const { data: posts, error: e3 } = await supabase.from('sns_posts').select('id, status').in('id', postIds);
  if (e3) throw new Error(`下書きを読み込めませんでした: ${e3.message}`);
  const approved = new Set((posts || []).filter((p) => p.status === 'approved').map((p) => p.id));
  return candidates.filter((c) => approved.has(c.post_id)).slice(0, limit);
}

async function startDue({ supabase, now, deps = {}, limit = MAX_PER_RUN }) {
  const d = { callInternal: null, ...deps };
  const due = await selectDue({ supabase, now, limit });
  const started = [];
  const errors = [];
  for (const pub of due) {
    try {
      await d.callInternal('publish', { publication_id: pub.id });
      started.push(pub.id);
    } catch (err) {
      // 起動できなかった行は、そのまま残る（次の実行で、もう一度試す）
      errors.push({ id: pub.id, error: err.message });
      console.error(`[sns-due] 公開の起動に失敗しました（${pub.id}）: ${err.message}`);
    }
  }
  return { started, errors, found: due.length };
}

// ── 救済 ────────────────────────────────────────────────────────────────────

async function rescueStale({ supabase, now = new Date(), deps = {} }) {
  const d = { instagram, threads, tokens, notify, ...deps };
  const cutoff = nowIso(new Date(now.getTime() - STALE_MS));
  const { data: stale, error } = await supabase.from('sns_publications').select('*').eq('status', 'publishing').lt('updated_at', cutoff);
  if (error) throw new Error(`止まったままの公開を読み込めませんでした: ${error.message}`);

  const results = [];
  for (const pub of stale || []) {
    // 動いている最中の実行が、いま終わったところかもしれないので、status='publishing' のときだけ更新する
    const move = async (patch) => {
      const { data } = await supabase
        .from('sns_publications')
        .update({ ...patch, updated_at: nowIso() })
        .eq('id', pub.id)
        .eq('status', 'publishing')
        .select()
        .maybeSingle();
      return Boolean(data);
    };
    const base = { id: pub.id, platform: pub.platform };

    if (pub.external_id) {
      // 公開は済んでいる。permalink の取得だけをやり直す（再投稿はしない）
      const attempts = Math.min(pub.attempts || 0, MAX_ATTEMPTS - 1);
      if (await move({ status: 'failed', attempts, error_message: '処理が途中で止まりました。公開は済んでいるため、リンクの取得だけをやり直します。' })) {
        results.push({ ...base, outcome: 'retry_permalink' });
      }
      continue;
    }

    if (!pub.container_id) {
      // 公開の前に止まった。安全なので、自動の再試行へ
      if (await move({ status: 'failed', error_message: '処理が途中で止まりました（公開の前）。自動で再試行します。' })) {
        results.push({ ...base, outcome: 'retry_safe' });
      }
      continue;
    }

    // container_id あり・external_id なし：コンテナの状態を読む
    let state = null;
    let readError = null;
    try {
      const client = pub.platform === 'threads' ? d.threads : d.instagram;
      const accessToken = await d.tokens.requireToken(supabase, pub.platform);
      state = await client.getContainerStatus({ containerId: pub.container_id, accessToken });
    } catch (err) {
      readError = String(err.message || err).replace(/(access_token=)[^&\s"]+/g, '$1***').slice(0, 300);
    }

    if (readError) {
      const message = '公開済みの可能性あり。手動で確認してください（処理が途中で止まり、コンテナの状態を確認できませんでした）。';
      if (await move({ status: 'failed', attempts: MAX_ATTEMPTS, error_message: message })) {
        await d.notify.notifyPublishedUnknown({ platform: pub.platform, publicationId: pub.id, postId: pub.post_id, state: 'UNKNOWN', detail: readError });
        results.push({ ...base, outcome: 'manual_unknown' });
      }
    } else if (state === 'FINISHED') {
      if (await move({ status: 'failed', error_message: '処理が途中で止まりました（コンテナは未公開）。同じコンテナで自動で再試行します。' })) {
        results.push({ ...base, outcome: 'retry_same_container' });
      }
    } else if (state === 'PUBLISHED') {
      const message = '公開済み。再投稿はしていません。resolve_as_published で閉じてください（投稿のURLが必要です）。';
      if (await move({ status: 'failed', attempts: MAX_ATTEMPTS, error_message: message })) {
        await d.notify.notifyPublishedUnknown({ platform: pub.platform, publicationId: pub.id, postId: pub.post_id, state: 'PUBLISHED' });
        results.push({ ...base, outcome: 'published_detected' });
      }
    } else if (state === 'ERROR' || state === 'EXPIRED') {
      if (await move({ status: 'failed', container_id: null, error_message: `処理が途中で止まりました（コンテナが ${state}）。コンテナを作り直して、自動で再試行します。` })) {
        results.push({ ...base, outcome: 'retry_new_container' });
      }
    } else {
      // IN_PROGRESS など：まだ処理中。何もしない
      results.push({ ...base, outcome: `still_${state || 'unknown'}` });
    }
  }
  return results;
}

/** 15分ごとの本体：救済 → 起動の順。 */
async function runDue({ supabase, now = new Date(), deps = {} }) {
  const rescued = await rescueStale({ supabase, now, deps });
  const started = await startDue({ supabase, now, deps });
  return { rescued, ...started };
}

module.exports = { MAX_PER_RUN, STALE_MS, selectDue, startDue, rescueStale, runDue };
