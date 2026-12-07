'use strict';

/**
 * Cowork の Claude が Supabase に書いた下書き（gen_status='needs_render'）を拾い、画像を作り始める。
 * sns-publish-due（15分ごと）の最初に呼ぶ。文章は Anthropic API では作らない（契約は docs/sns-draft-contract.md）。
 *
 * 1行ずつ、古い順に最大 MAX_PER_RUN 件：
 *   1) 既存の検証（validateForSave）。構造・長さの違反があれば gen_status='failed'、理由を gen_error に入れる
 *      （禁止語・配信時刻は警告扱い。画面に出て、承認のときに止まる）
 *   2) 通れば、条件付き更新（gen_status が needs_render のときだけ）で 'generating' にして、検証後の内容を保存する
 *      → 取れなかった（別の実行が先に取った）行は、起動しない（二重起動の防止）
 *   3) callInternal('render') で sns-render-background を起動する。作成は待たない（画像10枚の作成は background が行い、
 *      終わると image_urls を入れて gen_status='ready' にする）。起動に失敗したら failed にしてメールで知らせる
 */

const { validateForSave } = require('./sns-validate');
const books = require('./books');
const notify = require('./notify');

const MAX_PER_RUN = 3;
const nowIso = () => new Date().toISOString();

/** 禁止語の判定に使う本のデータ。microCMS から取れなければ、題名だけで判定する。 */
async function bookFor(post, deps) {
  try {
    if (post.book_slug) {
      const b = await deps.books.fetchBookBySlug(post.book_slug);
      if (b) return b;
    }
  } catch (err) {
    console.warn(`[sns-render-pickup] 本のデータを取得できませんでした（題名だけで判定します）: ${err.message}`);
  }
  return { title: post.book_title || post.source_title || '', author: '', quote: '' };
}

function planOf(post) {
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

async function pickupNeedsRender({ supabase, deps = {}, limit = MAX_PER_RUN }) {
  const d = { books, notify, callInternal: null, ...deps };
  const { data: rows, error } = await supabase
    .from('sns_posts')
    .select('*')
    .eq('gen_status', 'needs_render')
    .eq('status', 'draft')
    .order('created_at', { ascending: true })
    .limit(limit);
  if (error) throw new Error(`画像待ちの下書きを読み込めませんでした: ${error.message}`);

  const started = [];
  const invalid = [];
  const errors = [];
  for (const post of rows || []) {
    const title = post.book_title || post.source_title || '';
    const markFailed = async (message, from) => {
      const { error: e } = await supabase
        .from('sns_posts')
        .update({ gen_status: 'failed', gen_error: message.slice(0, 1000), updated_at: nowIso() })
        .eq('id', post.id)
        .eq('gen_status', from);
      if (e) console.error(`[sns-render-pickup] 失敗の保存に失敗しました（${post.id}）: ${e.message}`);
    };
    try {
      const check = validateForSave(planOf(post), await bookFor(post, d));
      if (check.errors.length) {
        const message = `下書きの検証に通りませんでした：${check.errors.map((e) => e.message).join(' / ')}`;
        await markFailed(message, 'needs_render');
        invalid.push({ id: post.id, error: message });
        console.warn(`[sns-render-pickup] 検証に通りません（${post.id}）: ${message}`);
        await d.notify.notifyGenerateFailure({ bookTitle: title, postId: post.id, origin: post.origin, error: message });
        continue;
      }

      // 取る：needs_render のときだけ generating にする（同時に2つ動いても、起動は1回）
      const v = check.value;
      const { data: claimed, error: claimErr } = await supabase
        .from('sns_posts')
        .update({
          slides: v.slides,
          hook: v.hook,
          caption: v.caption,
          hashtags: v.hashtags,
          threads_text: v.threads_text,
          threads_topic_tag: v.threads_topic_tag,
          gen_status: 'generating',
          gen_error: null,
          updated_at: nowIso(),
        })
        .eq('id', post.id)
        .eq('gen_status', 'needs_render')
        .select()
        .maybeSingle();
      if (claimErr) throw new Error(`画像作成の開始に失敗しました: ${claimErr.message}`);
      if (!claimed) continue; // 別の実行が先に取った

      try {
        await d.callInternal('render', { post_id: post.id });
        started.push(post.id);
      } catch (err) {
        const message = `画像の作成を開始できませんでした: ${err.message}`;
        await markFailed(message, 'generating');
        errors.push({ id: post.id, error: message });
        await d.notify.notifyGenerateFailure({ bookTitle: title, postId: post.id, origin: post.origin, error: message });
      }
    } catch (err) {
      errors.push({ id: post.id, error: err.message });
      console.error(`[sns-render-pickup] 処理に失敗しました（${post.id}）: ${err.message}`);
    }
  }
  return { found: (rows || []).length, started, invalid, errors };
}

module.exports = { MAX_PER_RUN, pickupNeedsRender };
