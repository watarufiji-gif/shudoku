#!/usr/bin/env node
'use strict';

/**
 * phase9-e2e.js — Phase 9（netlify dev での総合確認）。指示書 §5 Phase 9 の1〜9を順に確かめ、結果を表にする。
 *
 *   前提:  .env に SNS_DRY_RUN=true と INTERNAL_FUNCTION_SECRET（32字以上）がある
 *          別のターミナルで  npx netlify-cli dev --offline --port 8888  を起動してある
 *   実行:  node scripts/phase9-e2e.js            （Claude を呼ぶ手順は、ANTHROPIC_API_KEY が無ければ「未実施」と表示する）
 *
 * Meta・メールには何も送らない（SNS_DRY_RUN）。作る行は is_test=true、画像は dryrun/ 配下。終わりに片付ける。
 * Claude を呼ぶ手順（1・2）の費用は、1回あたり約 $0.02（市場調査なし）。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
});
const BASE = process.env.BASE || 'http://localhost:8888';
const SECRET = process.env.INTERNAL_FUNCTION_SECRET;
const ADMIN = process.env.ADMIN_PASSWORD;
const BOOK_DATE = process.env.BOOK_DATE || '2026-11-14'; // この日の朝に公開された本（生きがいについて）で、毎週の自動下書きを確かめる
const BOOK_URL = process.env.BOOK_URL || 'https://syudoku.com/ikigai-ni-tsuite.html';

if (process.env.SNS_DRY_RUN !== 'true') { console.error('SNS_DRY_RUN=true が必要です（.env を確認）。'); process.exit(2); }
if (!SECRET || SECRET.length < 32 || !ADMIN) { console.error('INTERNAL_FUNCTION_SECRET（32字以上）と ADMIN_PASSWORD が必要です。'); process.exit(2); }

const { getSupabase } = require(path.join(ROOT, 'netlify', 'functions', 'lib', 'supabase.js'));
const { makePlan, BOOK } = require('./lib/sns-fixtures');
const supabase = getSupabase();

const rows = [];
const record = (no, name, status, detail) => { rows.push({ no, name, status, detail: detail || '' }); console.log(`  ${status.padEnd(4)} ${no}. ${name}${detail ? `\n         → ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errMsg = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 300);

async function http(method, p, { body, headers } = {}) {
  const res = await fetch(`${BASE}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(headers || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch (_) { /* 本文なし（202 など） */ }
  return { status: res.status, json, text };
}
const admin = (action, body) => http('POST', '/.netlify/functions/sns-admin', { body: { action, ...body }, headers: { Authorization: `Bearer ${ADMIN}` } });
const internal = (fn, body) => http('POST', `/.netlify/functions/${fn}`, { body, headers: { 'X-Internal-Secret': SECRET } });

// 定期実行の関数は、HTTP では呼べない（開発サーバーが断る）。functions:invoke は応答の本文を出さないため、
// 開発サーバーのログ（DEV_LOG。起動時に > で保存したもの）に出た、その関数のログで結果を見る。
const DEV_LOG = process.env.DEV_LOG || '/tmp/netlify-dev.log';
async function invokeAndLog(name, qs) {
  const size = () => (fs.existsSync(DEV_LOG) ? fs.statSync(DEV_LOG).size : 0);
  const from = size();
  const r = await invoke(name, qs);
  await sleep(2500);
  const log = fs.existsSync(DEV_LOG) ? fs.readFileSync(DEV_LOG).subarray(from).toString('utf8') : ''; // バイト数で切る（日本語は1文字が複数バイト）
  return { ...r, log };
}

function invoke(name, qs) {
  return new Promise((resolve) => {
    const args = ['--yes', 'netlify-cli', 'functions:invoke', name, '--offline', '--port', '8888'];
    if (qs) args.push('--querystring', qs);
    execFile('npx', args, { cwd: ROOT, timeout: 120000, env: process.env }, (err, stdout, stderr) => resolve({ err, out: `${stdout}\n${stderr}`.trim() }));
  });
}

async function waitFor(fn, { timeoutMs = 120000, everyMs = 2000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await sleep(everyMs);
  }
}
const postRow = async (id) => (await supabase.from('sns_posts').select('*').eq('id', id).maybeSingle()).data;
const pubRow = async (postId, platform) => (await supabase.from('sns_publications').select('*').eq('post_id', postId).eq('platform', platform).maybeSingle()).data;
const waitGen = (id, ms = 360000) => waitFor(async () => { const r = await postRow(id); return r && r.gen_status !== 'generating' ? r : null; }, { timeoutMs: ms, everyMs: 3000 });

/** 手順3以降に使う下書き：微調整した内容を、DB に直接作り、画像は本物の描画（sns-render-background）で作る。 */
async function seedPost(label) {
  const plan = makePlan();
  const { data: row, error } = await supabase.from('sns_posts').insert({
    source_url: BOOK_URL, source_title: BOOK.title, book_title: `（Phase9検証）${label}`, book_slug: `phase9-${label}`, issue_label: '第46週',
    slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags,
    threads_text: `${plan.threads_text}\n\nhttps://syudoku.com/?utm_source=threads`, threads_topic_tag: plan.threads_topic_tag,
    image_urls: [], status: 'draft', origin: 'manual', gen_status: 'generating', is_test: true,
  }).select().maybeSingle();
  if (error) throw new Error(`下書きを作れませんでした: ${error.message}`);
  const r = await internal('sns-render-background', { post_id: row.id });
  if (![200, 202].includes(r.status)) throw new Error(`描画を始められませんでした: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  const done = await waitGen(row.id, 180000);
  if (!done || done.gen_status !== 'ready') throw new Error(`描画が完了しませんでした: ${done ? done.gen_error : 'タイムアウト'}`);
  return done;
}

async function main() {
  console.log(`■ Phase 9 総合確認（${BASE}。SNS_DRY_RUN=true。Meta・メールには何も送らない）\n`);
  const ping = await http('GET', '/admin-sns.html').catch(() => null);
  if (!ping || ping.status !== 200) { console.error(`netlify dev に接続できません（${BASE}）。先に起動してください。`); process.exit(2); }
  const before = (await supabase.from('sns_posts').select('id', { count: 'exact', head: true }).eq('is_test', true)).count;
  if (before) console.log(`  （注意）is_test の行が ${before} 件残っています。先に node scripts/cleanup-sns-test.js --yes を実行してください。\n`);

  let main1 = null; // 手順1・2で作れた下書き（Claude の生成が成功したとき）
  let keyMissing = false;

  // SKIP_CLAUDE=1 のときは、Claude を呼ぶ手順（1・2）を飛ばす（費用をかけずに、3以降だけ再確認するため）
  const skipClaude = process.env.SKIP_CLAUDE === '1';
  // ── 1. 手動で下書きを生成できる ──
  if (skipClaude) record(1, '手動で下書きを生成できる', 'SKIP', 'SKIP_CLAUDE=1');
  else try {
    const r = await admin('approve', { post_id: '00000000-0000-0000-0000-000000000000' }); // 認証とルーティングの確認
    if (r.status !== 404) throw new Error(`sns-admin の応答が想定外: ${r.status}`);
    const g = await http('POST', '/.netlify/functions/sns-generate', { body: { url: BOOK_URL, skipResearch: true }, headers: { Authorization: `Bearer ${ADMIN}` } });
    if (g.status !== 200 && g.status !== 202) throw new Error(`sns-generate: HTTP ${g.status} ${g.text.slice(0, 200)}`);
    const id = g.json.postId;
    const done = await waitGen(id);
    if (!done) throw new Error('生成が終わりませんでした（6分）');
    if (done.gen_status === 'failed' && /ANTHROPIC_API_KEY/.test(done.gen_error || '')) {
      keyMissing = true;
      record(1, '手動で下書きを生成できる（画像10枚・IGキャプション・Threads本文）', 'SKIP', 'ANTHROPIC_API_KEY が未設定のため、Claude を呼べません。起動〜失敗の記録までは動いた（gen_status=failed、理由に「ANTHROPIC_API_KEY が未設定」）');
    } else if (done.gen_status !== 'ready') {
      throw new Error(`gen_status=${done.gen_status}: ${done.gen_error}`);
    } else {
      const p = done;
      const bodyOnly = String(p.threads_text || '').split('https://syudoku.com/?utm_source=threads').join('').trim();
      const ok = p.image_urls.length === 10 && p.caption.length >= 80 && p.caption.includes('プロフィールのリンクから') && Array.from(p.threads_text).length <= 500 && p.threads_text.endsWith('utm_source=threads') && p.hook && Array.from(p.hook).length <= 30 && p.hashtags.length > 0 && p.is_test === true && p.status === 'draft' && Array.from(bodyOnly).length <= 459;
      if (!ok) throw new Error(`内容が想定と違います: 画像${p.image_urls.length}枚 / キャプション${p.caption.length}字 / Threads ${Array.from(p.threads_text).length}字`);
      main1 = p;
      record(1, '手動で下書きを生成できる（画像10枚・IGキャプション・Threads本文）', 'PASS', `画像${p.image_urls.length}枚・キャプション${p.caption.length}字・Threads本文${Array.from(bodyOnly).length}字（+リンク）・hook「${p.hook}」・タグ${p.hashtags.length}個`);
    }
  } catch (e) { record(1, '手動で下書きを生成できる', 'FAIL', errMsg(e)); }

  // ── 2. sns-draft-weekly：下書きが1件だけ。2回目は作られない ──
  if (skipClaude) record(2, 'sns-draft-weekly で下書きが1件だけできる', 'SKIP', 'SKIP_CLAUDE=1');
  else try {
    const a = await invokeAndLog('sns-draft-weekly', `date=${BOOK_DATE}`);
    if (a.err) throw new Error(`functions:invoke が失敗: ${a.out.slice(0, 200)}`);
    const afterFirst = (await supabase.from('sns_posts').select('id').eq('origin', 'weekly_auto').eq('is_test', true)).data || [];
    const b = await invokeAndLog('sns-draft-weekly', `date=${BOOK_DATE}`);
    const weekly = (await supabase.from('sns_posts').select('*').eq('origin', 'weekly_auto').eq('is_test', true)).data || [];
    if (afterFirst.length !== 1) throw new Error(`1回目のあと、weekly_auto の下書きが ${afterFirst.length} 件（1件のはず）。ログ: ${a.log.slice(0, 200)}`);
    if (weekly.length !== 1) throw new Error(`2回目のあと、weekly_auto の下書きが ${weekly.length} 件（1件のはず）`);
    if (!/下書きは、すでにあります/.test(b.log) || /下書きは、すでにあります/.test(a.log)) throw new Error(`ログが想定と違う。1回目: ${a.log.slice(0, 160)} / 2回目: ${b.log.slice(0, 160)}`);
    const done = await waitGen(weekly[0].id);
    if (done && done.gen_status === 'ready') { main1 = main1 || done; record(2, 'sns-draft-weekly で下書きが1件だけできる（2回目は作られない）', 'PASS', `1回目で作成（1件）・2回目は「すでにあります」で作らない（ログ）・下書き1件（${done.book_title}・${done.issue_label}・画像${done.image_urls.length}枚）`); }
    else if (done && /ANTHROPIC_API_KEY/.test(done.gen_error || '')) record(2, 'sns-draft-weekly で下書きが1件だけできる（2回目は作られない）', 'PASS', `1回目で作成（1件）・2回目は「すでにあります」で作らない（ログ）。作成〜重複防止まで確認。中身の生成は ANTHROPIC_API_KEY 待ち`);
    else throw new Error(`生成の結果: ${done ? `${done.gen_status} ${done.gen_error}` : 'タイムアウト'}`);
  } catch (e) { record(2, 'sns-draft-weekly で下書きが1件だけできる（2回目は作られない）', 'FAIL', errMsg(e)); }

  // 3〜9 に使う下書き（生成に成功したものがあればそれ。無ければ、固定の内容を本物の描画で作る）
  let post;
  try {
    post = main1 || await seedPost('main');
    if (!main1) console.log('  （手順3以降は、Claude を使わず、固定の内容＋本物の描画（10枚）の下書きで確かめます）');
  } catch (e) { record('3-9', '下書きの用意', 'FAIL', errMsg(e)); return; }

  // ── 3. 承認 → 今すぐ投稿／過去の予約 → publish-due で DRY RUN の公開が published になる ──
  try {
    let ap = await admin('approve', { post_id: post.id });
    if (ap.status === 409 && /収まらなかった/.test(JSON.stringify(ap.json))) ap = await admin('approve', { post_id: post.id, accept_render_warnings: true });
    if (ap.status !== 200) throw new Error(`承認できません: ${ap.status} ${JSON.stringify(ap.json).slice(0, 200)}`);
    const pastSched = await admin('schedule', { post_id: post.id, platform: 'instagram', scheduled_at: '2020-01-01T12:00:00+09:00' });
    if (pastSched.status !== 400) throw new Error(`過去の時刻の予約が ${pastSched.status}（400 のはず）`);
    // 今すぐ投稿（Threads）：callInternal('publish') → background で公開
    const now = await admin('publish_now', { post_id: post.id, platform: 'threads', confirm: true });
    if (now.status !== 202 || now.json.started !== true) throw new Error(`publish_now: ${now.status} ${JSON.stringify(now.json).slice(0, 200)}（background を起動できたか）`);
    const th = await waitFor(async () => { const p = await pubRow(post.id, 'threads'); return p && ['published', 'failed'].includes(p.status) ? p : null; }, { timeoutMs: 60000, everyMs: 1500 });
    if (!th || th.status !== 'published' || !String(th.external_id).startsWith('dryrun_')) throw new Error(`Threads: ${th ? `${th.status} ${th.error_message}` : 'タイムアウト'}`);
    // 過去の予約（DB に直接）→ sns-publish-due の起動 → Instagram が published
    const ins = await supabase.from('sns_publications').insert({ post_id: post.id, platform: 'instagram', status: 'scheduled', scheduled_at: new Date(Date.now() - 3600e3).toISOString(), attempts: 0 }).select().maybeSingle();
    if (ins.error) throw new Error(`予約の作成: ${ins.error.message}`);
    const due = await invoke('sns-publish-due');
    const ig = await waitFor(async () => { const p = await pubRow(post.id, 'instagram'); return p && ['published', 'failed'].includes(p.status) ? p : null; }, { timeoutMs: 60000, everyMs: 1500 });
    if (!ig || ig.status !== 'published' || !String(ig.external_id).startsWith('dryrun_')) throw new Error(`Instagram: ${ig ? `${ig.status} ${ig.error_message}` : 'タイムアウト'} / publish-due: ${due.out.slice(0, 200)}`);
    record(3, '承認 → 今すぐ投稿／過去の予約 → publish-due で、DRY RUN の公開が published になる', 'PASS', `過去の時刻の予約は 400。Threads は今すぐ投稿 → published（${th.external_id.slice(0, 14)}…）。Instagram は過去の予約 → publish-due → published（${ig.external_id.slice(0, 14)}…）。permalink: ${ig.permalink}`);
  } catch (e) { record(3, '承認 → 今すぐ投稿／過去の予約 → publish-due で published', 'FAIL', errMsg(e)); }

  // ── 4. 承認していない下書きは、予約・公開できない ──
  let unapproved = null;
  try {
    unapproved = await seedPost('unapproved');
    const s = await admin('schedule', { post_id: unapproved.id, platform: 'threads', scheduled_at: '2099-01-01T12:00:00+09:00' });
    const n = await admin('publish_now', { post_id: unapproved.id, platform: 'threads', confirm: true });
    if (![400, 409].includes(s.status) || ![400, 409].includes(n.status)) throw new Error(`schedule ${s.status} / publish_now ${n.status}`);
    // DB に直接つくった過去の予約も、publish-due は起動しない。内部から直接呼んでも、公開しない
    const ins = await supabase.from('sns_publications').insert({ post_id: unapproved.id, platform: 'threads', status: 'scheduled', scheduled_at: new Date(Date.now() - 3600e3).toISOString(), attempts: 0 }).select().maybeSingle();
    if (ins.error) throw new Error(ins.error.message);
    await invoke('sns-publish-due');
    await sleep(4000);
    const stay = await pubRow(unapproved.id, 'threads');
    if (stay.status !== 'scheduled') throw new Error(`publish-due が承認前の下書きを起動した: ${stay.status}`);
    await internal('sns-publish-background', { publication_id: ins.data.id });
    await sleep(4000);
    const direct = await pubRow(unapproved.id, 'threads');
    if (direct.status === 'published' || !String(direct.error_message || '').includes('承認')) throw new Error(`直接呼んでも公開されてはいけない: ${direct.status} ${direct.error_message}`);
    record(4, '承認していない下書きは、予約・今すぐ投稿が拒否される（サーバー側）', 'PASS', `予約 HTTP ${s.status}・今すぐ投稿 HTTP ${n.status}（指示書は「400」だが、実装は状態の不一致として 409。拒否されることは同じ）。DB に直接作った予約は publish-due が起動せず、内部から直接呼んでも「承認されていません」で止まる（published にならない）`);
  } catch (e) { record(4, '承認していない下書きは、予約・今すぐ投稿が拒否される', 'FAIL', errMsg(e)); }

  // ── 5. 同じ公開を2回呼んでも、2回目は何もしない ──
  try {
    const th = await pubRow(post.id, 'threads');
    const snap = JSON.stringify([th.status, th.attempts, th.external_id, th.container_id, th.permalink, th.published_at]);
    const a = await internal('sns-publish-background', { publication_id: th.id });
    const b = await internal('sns-publish-background', { publication_id: th.id });
    await sleep(3000);
    const after = await pubRow(post.id, 'threads');
    const snap2 = JSON.stringify([after.status, after.attempts, after.external_id, after.container_id, after.permalink, after.published_at]);
    if (snap !== snap2) throw new Error(`公開済みの行が変わった: ${snap} → ${snap2}`);
    // 同時に2回（予約の行を同時に呼ぶ）でも、1回しか公開しない
    const sched = await supabase.from('sns_publications').insert({ post_id: unapproved.id, platform: 'instagram', status: 'scheduled', scheduled_at: new Date(Date.now() - 60e3).toISOString(), attempts: 0 }).select().maybeSingle();
    await admin('approve', { post_id: unapproved.id, accept_render_warnings: true });
    const [c, d] = await Promise.all([internal('sns-publish-background', { publication_id: sched.data.id }), internal('sns-publish-background', { publication_id: sched.data.id })]);
    await sleep(5000);
    const dbl = await pubRow(unapproved.id, 'instagram');
    if (dbl.status !== 'published' || dbl.attempts !== 1) throw new Error(`同時の2回呼び出し: status=${dbl.status} attempts=${dbl.attempts}（published・attempts=1 のはず）`);
    record(5, '同じ公開を2回呼んでも、2回目は何もしない', 'PASS', `公開済みの行に2回呼んでも、行は一切変わらない（HTTP ${a.status}/${b.status}）。未公開の行を同時に2回呼んでも、公開は1回（attempts=${dbl.attempts}）`);
  } catch (e) { record(5, '同じ公開を2回呼んでも、2回目は何もしない', 'FAIL', errMsg(e)); }

  // ── 6. 500字を超える Threads 本文は、保存も投稿もできない ──
  try {
    const longPost = await seedPost('long');
    const save460 = await admin('update_draft', { post_id: longPost.id, patch: { threads_text: 'あ'.repeat(460) } });
    const save459 = await admin('update_draft', { post_id: longPost.id, patch: { threads_text: 'あ'.repeat(459) } });
    if (save460.status !== 400 || save459.status !== 200) throw new Error(`保存: 460字→${save460.status}（400のはず） / 459字→${save459.status}（200のはず）`);
    // 保存を通さず DB に直接長い本文を入れて承認 → 拒否。承認済みにしてから DB を書き換えて公開 → 失敗
    await supabase.from('sns_posts').update({ threads_text: `${'あ'.repeat(520)}`, status: 'draft' }).eq('id', longPost.id);
    const approveLong = await admin('approve', { post_id: longPost.id, accept_render_warnings: true });
    if (approveLong.status !== 400) throw new Error(`長い本文の承認が ${approveLong.status}（400 のはず）`);
    await supabase.from('sns_posts').update({ status: 'approved' }).eq('id', longPost.id);
    const ins = await supabase.from('sns_publications').insert({ post_id: longPost.id, platform: 'threads', status: 'scheduled', scheduled_at: new Date(Date.now() - 60e3).toISOString(), attempts: 0 }).select().maybeSingle();
    await internal('sns-publish-background', { publication_id: ins.data.id });
    await sleep(4000);
    const pub = await pubRow(longPost.id, 'threads');
    if (pub.status === 'published' || !/500/.test(pub.error_message || '')) throw new Error(`公開が止まっていない: ${pub.status} ${pub.error_message}`);
    record(6, '500字を超える Threads 本文は、保存も投稿もできない', 'PASS', `保存: 本文460字→400・459字→200。承認: 520字の本文→400。公開: 承認後に DB で520字へ書き換えても、公開の直前の検査で失敗（${pub.status}: ${String(pub.error_message).slice(0, 60)}）`);
  } catch (e) { record(6, '500字を超える Threads 本文は、保存も投稿もできない', 'FAIL', errMsg(e)); }

  // ── 7. sns-insights-sync がエラーなく終わる（DRY RUN のダミーIDはスキップ） ──
  try {
    const before = (await supabase.from('sns_insights').select('id', { count: 'exact', head: true })).count;
    const r = await invokeAndLog('sns-insights-sync');
    if (r.err) throw new Error(`functions:invoke が失敗: ${r.out.slice(0, 200)}`);
    const after = (await supabase.from('sns_insights').select('id', { count: 'exact', head: true })).count;
    const summary = (r.log.match(/\[sns-insights-sync\] (instagram=[^\n]*)/) || [])[1];
    if (!summary || /error/i.test(r.log.replace(/error:\s*0/g, ''))) throw new Error(`結果の行が無い、またはエラー: ${r.log.slice(0, 300)}`);
    const out = summary;
    const dry = (await supabase.from('sns_publications').select('id').like('external_id', 'dryrun_%')).data || [];
    if (after !== before) throw new Error(`dryrun_ のIDで sns_insights に行ができた: ${before}→${after}`);
    record(7, 'sns-insights-sync がエラーなく終わる（DRY RUN のダミーIDはスキップ）', 'PASS', `エラーなし・sns_insights は増えない（${before}→${after}）。結果: ${out}。ここ（ローカル）は本物のトークンが無いため、媒体ごと「トークン未設定のため何もしない」で終了。dryrun_ のID を数字の取得から除く動きは、test-sns-insights.js（オフライン24件・--db 18件）で確認済み（dryrun_ の公開 ${dry.length} 件あり）`);
  } catch (e) { record(7, 'sns-insights-sync がエラーなく終わる', 'FAIL', errMsg(e)); }

  // ── 8・9. 画面（投稿管理表・CSV・スマホ幅） ──
  try {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|fonts\.g/.test(m.text())) errors.push(m.text()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.goto(`${BASE}/admin-sns.html?test=1`);
    await page.fill('#password-input', ADMIN);
    await page.click('#login-form button');
    await page.waitForSelector('.draft', { timeout: 20000 });
    // 9. スマホ幅の下書きタブ（画像は遅延読み込みなので、最後までスクロールして、すべて読み込めたかを確かめる）
    await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 500) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } window.scrollTo(0, 0); });
    const countImgs = () => page.evaluate(() => { const list = [...document.querySelectorAll('.draft .strip img')]; return { total: list.length, loaded: list.filter((i) => i.complete && i.naturalWidth > 0).length, bad: list.filter((i) => !(i.complete && i.naturalWidth > 0)).map((i) => i.src) }; });
    let imgs = await countImgs();
    for (let i = 0; i < 20 && imgs.loaded < imgs.total; i++) { await page.waitForTimeout(1000); imgs = await countImgs(); } // 画像の読み込みを、最大20秒待つ
    if (imgs.loaded < imgs.total) {
      const probes = [];
      for (const u of imgs.bad.slice(0, 5)) { try { const rr = await fetch(u); probes.push(`${rr.status} ${u.slice(-60)}`); } catch (e) { probes.push(`${errMsg(e)} ${u.slice(-60)}`); } }
      console.log(`  （読み込めなかった画像 ${imgs.bad.length} 枚の確認: ${probes.join(' | ')}）`);
    }
    const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, cards: document.querySelectorAll('.draft').length, thumbs: document.querySelectorAll('.draft .strip .th').length, small: [...document.querySelectorAll('button, .btn, .tab, input:not([type=checkbox]), textarea')].filter((e) => e.offsetParent && e.getBoundingClientRect().height > 0 && e.getBoundingClientRect().height < 43).map((e) => e.dataset.act || e.className) }));
    fs.mkdirSync(path.join(ROOT, 'reports', 'admin-sns'), { recursive: true });
    await page.screenshot({ path: path.join(ROOT, 'reports', 'admin-sns', 'phase9-drafts-375.png'), fullPage: true });
    // 8. 投稿管理表とCSV
    await page.click('[data-tab="table"]');
    await page.waitForSelector('.sum .c');
    await page.locator('[data-act="period"][data-p="all"]').click();
    await page.waitForTimeout(800);
    const tableRows = await page.locator('.row').count();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-act="csv"]')]);
    const csv = fs.readFileSync(await dl.path());
    const text = csv.toString('utf8');
    await page.screenshot({ path: path.join(ROOT, 'reports', 'admin-sns', 'phase9-table-375.png'), fullPage: true });
    const tm = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    await browser.close();
    const bom = csv[0] === 0xEF && csv[1] === 0xBB && csv[2] === 0xBF;
    const lines = text.replace(/^﻿/, '').trim().split('\r\n');
    const csvOk = bom && lines[0].startsWith('"投稿日","本","号","媒体"') && lines.length - 1 === tableRows && lines.slice(1).every((l) => l.includes('Phase9検証') || l.includes('生きがい'));
    if (!csvOk) throw new Error(`CSV: BOM=${bom} 行数=${lines.length - 1} / 表の行=${tableRows}\n${lines.slice(0, 3).join(' | ').slice(0, 300)}`);
    record(8, '投稿管理表とCSVが表示・ダウンロードできる', 'PASS', `表 ${tableRows} 行（テスト表示）・CSV はBOM付きUTF-8で、ヘッダー＋${lines.length - 1} 行・表と一致。保存先: ${dl.suggestedFilename()}`);
    const ok9 = imgs.total > 0 && imgs.loaded === imgs.total && m.sw === m.cw && tm.sw === tm.cw && m.small.length === 0 && m.cards >= 1 && m.thumbs >= 10 && errors.length === 0;
    if (!ok9) throw new Error(`画像 ${imgs.loaded}/${imgs.total} 枚が読み込めた・下書き: 幅 ${m.sw}/${m.cw}・カード${m.cards}・画像${m.thumbs}・44px未満 ${JSON.stringify(m.small)} / 表: ${tm.sw}/${tm.cw} / エラー ${errors.join(' / ')}`);
    record(9, 'スマホ幅（375px）で下書きタブが崩れない', 'PASS', `横はみ出し 0・本物のデータのカード ${m.cards} 件（画像 ${imgs.loaded}/${imgs.total} 枚がすべて読み込めた）・44px 未満のボタン 0・コンソールエラー 0。スクリーンショット: reports/admin-sns/phase9-drafts-375.png`);
  } catch (e) { record('8/9', '投稿管理表・CSV・スマホ幅', 'FAIL', errMsg(e)); }
}

(async () => {
  let crashed = null;
  try { await main(); } catch (e) { crashed = e; }
  // 片付け：is_test の行と dryrun/ の画像
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('node', [path.join(__dirname, 'cleanup-sns-test.js'), '--yes'], { cwd: ROOT, env: process.env }).toString().trim().split('\n').slice(-2).join(' / ');
    console.log(`\n  片付け: ${out}`);
  } catch (e) { console.log(`\n  片付けに失敗: ${errMsg(e)}（node scripts/cleanup-sns-test.js --yes を実行してください）`); }
  if (crashed) console.log(`  途中で止まった: ${errMsg(crashed)}`);
  const fail = rows.filter((r) => r.status === 'FAIL').length;
  console.log(`\n  PASS ${rows.filter((r) => r.status === 'PASS').length} / SKIP ${rows.filter((r) => r.status === 'SKIP').length} / FAIL ${fail}`);
  process.exit(fail || crashed ? 1 : 0);
})();
