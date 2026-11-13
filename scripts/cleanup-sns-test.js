#!/usr/bin/env node
'use strict';

/**
 * cleanup-sns-test.js — SNS_DRY_RUN の検証で作った行と画像を片付ける（指示書 v1.1 #5）。
 *
 *   node scripts/cleanup-sns-test.js          … 消す対象を表示するだけ（何も消さない）
 *   node scripts/cleanup-sns-test.js --yes    … 実際に消す
 *
 * 対象:
 *   ・sns_posts の is_test=true の行（sns_publications / sns_insights は ON DELETE CASCADE で一緒に消える）
 *   ・Storage バケット（instagram-carousels）の dryrun/ 配下の画像
 * subscribers など、他のテーブルには一切触らない。
 */

const path = require('path');

try {
  require('fs').readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
    .split('\n')
    .forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
} catch (_) { /* .env が無くても、環境変数があれば動く */ }

const { getSupabase, BUCKET } = require('../netlify/functions/lib/supabase');

const DRYRUN_PREFIX = 'dryrun';

/** Storage の dryrun/ 配下のファイルのパスを、フォルダをたどって全部集める。 */
async function listDryrunFiles(supabase, prefix = DRYRUN_PREFIX) {
  const files = [];
  const { data, error } = await supabase.storage.from(BUCKET).list(prefix, { limit: 1000 });
  if (error) throw new Error(`Storage の一覧を取得できませんでした (${prefix}): ${error.message}`);
  for (const entry of data || []) {
    const full = `${prefix}/${entry.name}`;
    if (entry.id) files.push(full); // ファイル
    else files.push(...(await listDryrunFiles(supabase, full))); // フォルダ
  }
  return files;
}

/**
 * 片付ける。yes=false のときは、対象を集めて返すだけ。
 * 戻り値: { posts: [{id, book_title, created_at}], files: [path], deleted: boolean }
 */
async function cleanup({ supabase, yes = false, log = console.log } = {}) {
  const { data: posts, error: postsErr } = await supabase
    .from('sns_posts')
    .select('id, book_title, source_title, created_at')
    .eq('is_test', true);
  if (postsErr) throw new Error(`sns_posts を読み込めませんでした: ${postsErr.message}`);
  const files = await listDryrunFiles(supabase);

  log(`消す対象: sns_posts（is_test=true） ${posts.length} 件 / Storage（${BUCKET}/${DRYRUN_PREFIX}/） ${files.length} ファイル`);
  for (const p of posts) log(`  ・${p.id}  ${p.book_title || p.source_title || '(無題)'}  ${p.created_at}`);

  if (!yes) {
    log('（--yes を付けると、実際に消します）');
    return { posts, files, deleted: false };
  }

  if (posts.length) {
    const { error } = await supabase.from('sns_posts').delete().eq('is_test', true);
    if (error) throw new Error(`sns_posts の削除に失敗しました: ${error.message}`);
  }
  // Storage は100件ずつ消す
  for (let i = 0; i < files.length; i += 100) {
    const { error } = await supabase.storage.from(BUCKET).remove(files.slice(i, i + 100));
    if (error) throw new Error(`Storage の削除に失敗しました: ${error.message}`);
  }
  log('削除しました。');
  return { posts, files, deleted: true };
}

module.exports = { cleanup, listDryrunFiles, DRYRUN_PREFIX };

if (require.main === module) {
  cleanup({ supabase: getSupabase(), yes: process.argv.includes('--yes') }).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
