#!/usr/bin/env node
'use strict';

/**
 * build-motif-draft.js — 既存の下書きを元に、「週読の絵柄」（1枚目の線画モチーフ）つきの、手動の新しい下書きを作る。
 *
 *   node scripts/build-motif-draft.js --from <sns_posts.id> --motifs letter,camellia [--yes]
 *
 * ・文章（hook・slides・caption・hashtags・threads_text・topic_tag・本の情報）は、元の下書きのまま引き継ぐ
 * ・origin='manual'、status='draft'（承認・予約・投稿は、しない）。元の下書きと、その公開の行には、触らない
 * ・画像10枚を新しい1枚目で作り直して Storage に保存（SNS_DRY_RUN には関係なく、本番の保存先）
 * ・新しい1枚目の PNG を reports/motifs/ に保存して、パスを表示する
 * --yes を付けないときは、作る内容を表示するだけ（何も書かない）。
 */

const fs = require('fs');
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch { /* dotenv が無ければ、環境変数をそのまま使う */ }
const { getSupabase } = require('../netlify/functions/lib/supabase');
const { normalizeMotifs } = require('../netlify/functions/lib/motifs');
const { renderAndUpload } = require('../netlify/functions/lib/sns-images');
const { renderSlidePng } = require('../netlify/functions/lib/render-carousel');
const { validatePlan } = require('../netlify/functions/lib/sns-validate');

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : null; };

(async () => {
  const fromId = arg('from');
  const motifs = normalizeMotifs((arg('motifs') || '').split(',').map((s) => s.trim()));
  if (!fromId || !motifs.length) throw new Error('--from <post id> と --motifs <id,id> が必要です。');
  const yes = process.argv.includes('--yes');
  const supabase = getSupabase();

  const { data: src, error } = await supabase.from('sns_posts').select('*').eq('id', fromId).maybeSingle();
  if (error || !src) throw new Error(`元の下書きを読めません: ${error ? error.message : '見つかりません'}`);
  const slides = src.slides.map((s, i) => (i === 0 ? { ...s, motifs } : s));
  const check = validatePlan({ slides, hook: src.hook, caption: src.caption, hashtags: src.hashtags, threads_text: src.threads_text, threads_topic_tag: src.threads_topic_tag, motifs }, null);
  console.log(`元: ${src.id}（${src.book_title}／${src.origin}／${src.status}）`);
  console.log(`新: origin=manual status=draft motifs=${motifs.join('+')} 検証: ${check.ok ? 'OK' : '指摘あり ' + check.errors.map((e) => e.message).join(' / ')}`);
  if (!yes) { console.log('（--yes が無いので、何も作りません）'); return; }

  const now = new Date().toISOString();
  const { data: row, error: insErr } = await supabase.from('sns_posts').insert({
    source_url: src.source_url, slides, caption: src.caption, hashtags: src.hashtags, hook: src.hook,
    threads_text: src.threads_text, threads_topic_tag: src.threads_topic_tag, image_urls: [], render_warnings: [],
    status: 'draft', origin: 'manual', gen_status: 'generating', is_test: false,
    book_slug: src.book_slug, book_title: src.book_title, issue_label: src.issue_label, source_title: src.source_title,
  }).select().maybeSingle();
  if (insErr) throw new Error(`下書きを作れませんでした: ${insErr.message}`);
  try {
    const { imageUrls, warnings } = await renderAndUpload({ supabase, postId: row.id, slides, dryRun: false });
    const { error: upErr } = await supabase.from('sns_posts').update({ image_urls: imageUrls, render_warnings: warnings, gen_status: 'ready', gen_error: null, updated_at: new Date().toISOString() }).eq('id', row.id);
    if (upErr) throw new Error(upErr.message);
    const out = path.join(__dirname, '..', 'reports', 'motifs', `slide1-${row.id.slice(0, 8)}.png`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, await renderSlidePng(slides, 1));
    console.log(`作成しました: 新しい下書き ${row.id}（draft・画像10枚・警告 ${warnings.length}件）`);
    console.log(`1枚目の PNG: ${out}`);
    console.log(`画像1枚目の URL: ${imageUrls[0]}`);
  } catch (err) {
    await supabase.from('sns_posts').update({ gen_status: 'failed', gen_error: String(err.message).slice(0, 500), updated_at: now }).eq('id', row.id);
    throw err;
  }
})().catch((e) => { console.error('失敗:', e.message); process.exit(1); });
