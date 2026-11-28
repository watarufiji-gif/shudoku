'use strict';

/**
 * 下書きの生成の本体（調査 → 企画 → 検証 → 画像 → 保存）。
 * Background Function（sns-generate-background.js）は、これを呼ぶだけの薄い入口にしてある。
 * Background Functions が使えなかった場合は、起動の部分（lib/internal.js）と入口だけを差し替えれば、
 * この中身は GitHub Actions（scripts/run-sns-job.js など）からも、そのまま動かせる。
 *
 * 流れ（sns_posts.gen_status: generating → ready / failed）:
 *   1) 行を読み、updated_at の条件付き更新で「取る」（同時に2回呼ばれても、生成は1回だけ）
 *   2) 本のデータを microCMS から取る（無ければ、元のURLのページを読む）
 *   3) Claude で企画（検証に失敗したら、理由を渡して1回だけ作り直す）
 *   4) 画像10枚をレンダリングして Storage へ（SNS_DRY_RUN=true のときは dryrun/ 配下）
 *   5) 保存して gen_status='ready'。毎週の自動生成なら「下書きができました」とメール
 * 失敗したら gen_status='failed' と gen_error を保存し、メールで知らせる。
 * 下書きは、必ず status='draft' のまま。承認なしの公開は、しない。
 */

const { requireEnv } = require('./env');
const { isDryRun } = require('./dry-run');
const notify = require('./notify');
const books = require('./books');
const plan = require('./sns-plan');
const images = require('./sns-images');

const nowIso = () => new Date().toISOString();

function shortError(err) {
  return String((err && err.message) || err).replace(/(api[_-]?key|access_token|authorization)[=:]\s*\S+/gi, '$1=***').slice(0, 500);
}

/** 行から、生成に使う本のデータを決める。microCMS が先、無ければ元のURLのページ。 */
async function resolveBook(post, { booksLib = books, fetchSource } = {}) {
  if (post.book_slug) {
    const book = await booksLib.fetchBookBySlug(post.book_slug);
    if (book) return book;
  }
  if (post.source_url) {
    const fetcher = fetchSource || require('./content-pipeline').fetchSource;
    const source = await fetcher(post.source_url);
    return {
      id: null,
      title: post.book_title || source.title || '',
      author: '',
      publisher: '',
      category: '',
      quote: '',
      description: source.body || '',
      conclusion: '',
      greeting: '',
      slug: post.book_slug || null,
      url: post.source_url,
      publishedAt: null,
      issueLabel: post.issue_label || '',
    };
  }
  throw new Error('元になる本のデータが見つかりません（book_slug も source_url もありません）。');
}

/**
 * 下書き1件を生成する。
 *   supabase … service role のクライアント
 *   postId … sns_posts.id（gen_status='generating' の行）
 *   skipResearch … true のとき、市場調査（ウェブ検索）を省く
 *   deps … テスト用に差し替える（client / notify / books / images / fetchSource / maxAttempts）
 * 戻り値: { skipped: true, reason } | { ok: true, attempts, costUsd, warnings } | { ok: false, error }
 */
async function runGenerateJob({ supabase, postId, skipResearch = false, deps = {} }) {
  const d = { notify, books, images, plan, ...deps };

  const { data: post, error: readErr } = await supabase.from('sns_posts').select('*').eq('id', postId).maybeSingle();
  if (readErr) throw new Error(`下書きを読み込めませんでした: ${readErr.message}`);
  if (!post) return { skipped: true, reason: 'not_found' };
  if (post.gen_status !== 'generating') return { skipped: true, reason: `gen_status_${post.gen_status}` };

  // 取る：読んだときの updated_at のままのときだけ成功する（同時に2回呼ばれても、片方だけが進む）
  const { data: claimed, error: claimErr } = await supabase
    .from('sns_posts')
    .update({ updated_at: nowIso(), gen_error: null })
    .eq('id', postId)
    .eq('gen_status', 'generating')
    .eq('updated_at', post.updated_at)
    .select()
    .maybeSingle();
  if (claimErr) throw new Error(`生成の開始に失敗しました: ${claimErr.message}`);
  if (!claimed) return { skipped: true, reason: 'claimed_by_other' };

  const dryRun = Boolean(post.is_test) || isDryRun();
  const fail = async (err, bookTitle) => {
    const message = shortError(err);
    const { error } = await supabase
      .from('sns_posts')
      .update({ gen_status: 'failed', gen_error: message, updated_at: nowIso() })
      .eq('id', postId);
    if (error) console.error(`[sns-generate-job] 失敗の保存に失敗しました（${postId}）: ${error.message}`);
    await d.notify.notifyGenerateFailure({ bookTitle: bookTitle || post.book_title, postId, origin: post.origin, error: message });
    return { ok: false, error: message };
  };

  try {
    const client = d.client || (requireEnv(['ANTHROPIC_API_KEY']), d.plan.createClient());
    const book = await resolveBook(post, { booksLib: d.books, fetchSource: d.fetchSource });

    const result = await d.plan.generateValidatedPlan({
      client,
      book,
      skipResearch,
      maxAttempts: d.maxAttempts || 2,
    });
    console.log(
      `[sns-generate-job] 企画: 試行${result.attempts}回 / 入力${result.usage.inputTokens}・出力${result.usage.outputTokens}トークン / 検索${result.usage.webSearches}回` +
        `${result.costUsd != null ? ` / 費用の見込み $${result.costUsd.toFixed(3)}` : ''}`
    );
    if (!result.ok) {
      return fail(new Error(`企画が検証に通りませんでした（${result.attempts}回試行）: ${result.errors.map((e) => e.message).join(' / ')}`), book.title);
    }

    const { imageUrls, warnings } = await d.images.renderAndUpload({ supabase, postId, slides: result.value.slides, dryRun });

    const { error: saveErr } = await supabase
      .from('sns_posts')
      .update({
        slides: result.value.slides, // 1枚目に motifs が入っている
        caption: result.value.caption,
        hashtags: result.value.hashtags,
        hook: result.value.hook,
        threads_text: result.value.threads_text,
        threads_topic_tag: result.value.threads_topic_tag,
        image_urls: imageUrls,
        render_warnings: warnings,
        book_title: post.book_title || book.title || null,
        book_slug: post.book_slug || book.slug || null,
        issue_label: post.issue_label || book.issueLabel || null,
        source_title: post.source_title || book.title || null,
        gen_status: 'ready',
        gen_error: null,
        updated_at: nowIso(),
      })
      .eq('id', postId);
    if (saveErr) throw new Error(`下書きの保存に失敗しました: ${saveErr.message}`);

    if (post.origin === 'weekly_auto') {
      await d.notify.notifyDraftReady({
        bookTitle: book.title,
        issueLabel: post.issue_label || book.issueLabel,
        postId,
        warnings,
      });
    }
    return { ok: true, attempts: result.attempts, costUsd: result.costUsd, warnings };
  } catch (err) {
    return fail(err);
  }
}

module.exports = { runGenerateJob, resolveBook };
