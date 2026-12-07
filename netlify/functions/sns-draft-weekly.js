'use strict';

/**
 * 毎週土曜 10:05 JST（cron 5 1 * * 6、UTC）に、その朝9:00に公開された本の下書きを自動で作り始める
 * （Scheduled Function。netlify.toml に登録）。承認はしない。作るのは、必ず status='draft' の下書きまで。
 *
 *   1) microCMS から、今日（JST）に公開された本を取る。無ければ、何もせず終了
 *   2) 同じ本の weekly_auto の下書きが既にあれば、作らない（二重生成の防止。DBのユニークインデックスでも防ぐ）
 *   3) gen_status='generating' の行を作り、sns-generate-background を起動する（30秒で切れるため、生成は待たない）
 *   4) 生成が終わったら、background 側が「今週の下書きができました」とメールする
 */

const { getSupabase } = require('./lib/supabase');
const { MissingEnvError } = require('./lib/env');
const { isDryRun } = require('./lib/dry-run');
const books = require('./lib/books');
const internal = require('./lib/internal');
const notify = require('./lib/notify');

/**
 * 下書きの文章を誰が作るか。環境変数 SNS_DRAFT_GENERATOR：
 *   'claude_task' … Cowork の Claude が Supabase に直接書く（Anthropic API は呼ばない）。未設定・不明な値もこちら
 *   'api'         … 従来どおり、Anthropic API で生成する（API 課金あり）
 */
function draftGenerator() {
  return process.env.SNS_DRAFT_GENERATOR === 'api' ? 'api' : 'claude_task';
}

/**
 * 本体（テストでは deps で差し替える）。戻り値は { status, ... }。
 *   status: 'skipped_claude_task' | 'no_book' | 'already_exists' | 'started' | 'start_failed'
 */
async function run({ supabase, now = new Date(), deps = {} }) {
  const d = { books, internal, notify, ...deps };

  if (draftGenerator() === 'claude_task') {
    console.log('[sns-draft-weekly] SNS_DRAFT_GENERATOR=claude_task：Anthropic API は呼びません。下書きは Cowork の Claude が書きます（ログだけ残して終了）。');
    return { status: 'skipped_claude_task' };
  }

  const published = await d.books.fetchBooksPublishedOn(now);
  if (!published.length) {
    console.log('[sns-draft-weekly] 今日公開された本はありません。何もせず終了します。');
    return { status: 'no_book' };
  }
  if (published.length > 1) console.warn(`[sns-draft-weekly] 今日公開された本が${published.length}冊あります。最新の1冊だけを対象にします。`);
  const book = published[0];
  const isTest = isDryRun();

  // 二重生成の防止（同じ本の weekly_auto で、アーカイブされていないもの。検証用の行は、検証用だけで数える）
  const { data: existing, error: existErr } = await supabase
    .from('sns_posts')
    .select('id, status, gen_status')
    .eq('origin', 'weekly_auto')
    .eq('book_slug', book.slug)
    .eq('is_test', isTest)
    .neq('status', 'archived');
  if (existErr) throw new Error(`既存の下書きを確認できませんでした: ${existErr.message}`);
  if (existing && existing.length) {
    console.log(`[sns-draft-weekly] 「${book.title}」の下書きは、すでにあります（${existing[0].id}）。作りません。`);
    return { status: 'already_exists', postId: existing[0].id };
  }

  const { data: row, error: insertErr } = await supabase
    .from('sns_posts')
    .insert({
      source_url: book.url,
      source_title: book.title,
      book_title: book.title,
      book_slug: book.slug,
      issue_label: book.issueLabel,
      slides: [],
      caption: '',
      hashtags: [],
      image_urls: [],
      status: 'draft',
      origin: 'weekly_auto',
      gen_status: 'generating',
      is_test: isTest,
    })
    .select()
    .maybeSingle();
  if (insertErr) {
    // DB のユニークインデックス（同時に2つ動いた場合など）
    if (insertErr.code === '23505') return { status: 'already_exists' };
    throw new Error(`下書きを作れませんでした: ${insertErr.message}`);
  }

  try {
    await d.internal.callInternal('generate', { post_id: row.id });
  } catch (err) {
    const message = `生成を開始できませんでした: ${err.message}`;
    await supabase.from('sns_posts').update({ gen_status: 'failed', gen_error: message, updated_at: new Date().toISOString() }).eq('id', row.id);
    await d.notify.notifyGenerateFailure({ bookTitle: book.title, postId: row.id, origin: 'weekly_auto', error: message });
    return { status: 'start_failed', postId: row.id, error: message };
  }
  return { status: 'started', postId: row.id };
}

/**
 * 検証用：SNS_DRY_RUN=true のときだけ、?date=YYYY-MM-DD（JST）で「その日の朝」に実行したことにできる
 * （土曜以外でも、netlify functions:invoke で確かめるため）。本番（SNS_DRY_RUN 未設定）では、指定しても無視する。
 */
function testNow(event) {
  const date = event && event.queryStringParameters && event.queryStringParameters.date;
  if (!isDryRun() || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const d = new Date(`${date}T10:05:00+09:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

exports.handler = async function (event) {
  try {
    const result = await run({ supabase: getSupabase(), now: testNow(event) || new Date() });
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (err) {
    console.error('[sns-draft-weekly] error:', err.message);
    // 環境変数の不足は、運営者に分かるよう、メールでも知らせる
    if (err instanceof MissingEnvError) {
      await notify.sendNotification({ subject: '【週読】毎週の下書きを始められませんでした', text: err.message });
    }
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};

exports.run = run;
exports.draftGenerator = draftGenerator;
exports.testNow = testNow;
