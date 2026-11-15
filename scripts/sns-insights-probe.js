#!/usr/bin/env node
'use strict';

/**
 * sns-insights-probe.js — 本物のトークンが入ってから使う、読むだけの確認用スクリプト（DB・Storage には、何も書かない）。
 *
 *   node scripts/sns-insights-probe.js instagram      … 公開済みの最新の Instagram 投稿1件で、指標名が通るか確認する
 *   node scripts/sns-insights-probe.js threads        … 同じく Threads
 *   node scripts/sns-insights-probe.js <platform> <media_id>   … 公開済みの投稿のIDを指定する
 *
 * 1指標ずつ API を呼び、通った指標（値）と、通らなかった指標（理由）を一覧にする。アカウント単位の数字と、
 * フォロワー数（Threads は、最低フォロワー数の制限があるかもしれない）も、同じ形で確認する。
 * 本物の API を呼ぶ（GET だけ）。トークンの値は、表示しない。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
try {
  fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
} catch (_) { /* .env が無くても、環境変数があれば動く */ }

const L = path.join(ROOT, 'netlify', 'functions', 'lib');
const { CONFIG, previousJstDayWindow } = require(path.join(L, 'sns-insights'));
const { isAuthError, scrubMessage } = require(path.join(L, 'insights-api'));

/**
 * 確認の本体（テストでは deps を差し替える）。戻り値: { ok, lines: [表示する行] }
 */
async function probe({ supabase, platform, mediaId, deps = {}, now = new Date() }) {
  const d = {
    instagram: require(path.join(L, 'instagram')),
    threads: require(path.join(L, 'threads')),
    tokens: require(path.join(L, 'tokens')),
    env: process.env,
    ...deps,
  };
  const lines = [];
  const out = (l) => lines.push(l);
  const cfg = CONFIG[platform];
  if (!cfg) return { ok: false, lines: ['platform は instagram か threads です。'] };
  const client = d[platform];

  const userId = d.env[cfg.userIdEnv];
  if (!userId) return { ok: false, lines: [`${cfg.userIdEnv} が未設定です。`] };
  const { token } = await d.tokens.getToken(supabase, platform, now);
  if (!token) return { ok: false, lines: [`${platform} のトークンが未設定です（app_settings）。何もしません。`] };

  // 対象の投稿
  let target = mediaId;
  if (!target) {
    const { data, error } = await supabase.from('sns_publications').select('external_id, permalink, published_at').eq('platform', platform).eq('status', 'published').order('published_at', { ascending: false }).limit(20);
    if (error) return { ok: false, lines: [`公開の一覧を読み込めませんでした: ${error.message}`] };
    const real = (data || []).find((p) => p.external_id && !String(p.external_id).startsWith('dryrun_'));
    if (!real) return { ok: false, lines: ['公開済みの投稿（dryrun_ ではないもの）が、まだありません。'] };
    target = real.external_id;
    out(`対象の投稿: ${real.permalink || target}（公開 ${real.published_at}）`);
  }

  let ok = true;
  const each = async (title, metrics, request) => {
    out(`\n■ ${title}`);
    for (const m of metrics) {
      try {
        const r = await request([m]);
        const keys = Object.keys(r.values).concat(Object.keys(r.links));
        if (r.errors[m] || !keys.includes(m)) { out(`  ✗ ${m}: ${r.errors[m] || '値が返ってきませんでした'}`); ok = false; }
        else out(`  ✓ ${m}: ${m in r.values ? r.values[m] : JSON.stringify(r.links[m])}`);
      } catch (err) {
        out(`  ✗ ${m}: ${isAuthError(err) ? '【認証エラー】' : ''}${scrubMessage(err.message)}`);
        ok = false;
      }
    }
  };

  await each(`投稿ごとの数字（${platform}、累計）`, cfg.mediaMetrics, (list) => client.getMediaInsights({ mediaId: target, accessToken: token, metrics: list }));
  const w = previousJstDayWindow(now);
  if (platform === 'instagram') {
    out('\n■ アカウントの基本情報');
    try {
      const info = await client.getAccountInfo({ igUserId: userId, accessToken: token });
      out(`  ✓ followers_count: ${info.followers_count} / media_count: ${info.media_count}`);
    } catch (err) { out(`  ✗ ${scrubMessage(err.message)}`); ok = false; }
    await each(`アカウント単位の数字（前日 ${w.date}）`, cfg.accountMetrics, (list) => client.getAccountInsights({ igUserId: userId, accessToken: token, metrics: list, since: w.since, until: w.until }));
  } else {
    await each('フォロワー数（期間の指定なし）', ['followers_count'], (list) => client.getAccountInsights({ userId, accessToken: token, metrics: list }));
    await each(`アカウント単位の数字（前日 ${w.date}）`, cfg.accountMetrics, (list) => client.getAccountInsights({ userId, accessToken: token, metrics: list, since: w.since, until: w.until }));
  }
  out(`\n${ok ? '全部の指標が通りました。' : '通らなかった指標があります（上の ✗）。取れなかった指標は、本番では、null のまま raw.errors に残ります。'}`);
  return { ok, lines };
}

module.exports = { probe };

if (require.main === module) {
  (async () => {
    const platform = process.argv[2];
    if (!platform) {
      console.error('使い方: node scripts/sns-insights-probe.js <instagram|threads> [media_id]');
      process.exit(2);
    }
    const { getSupabase } = require(path.join(L, 'supabase'));
    const result = await probe({ supabase: getSupabase(), platform, mediaId: process.argv[3] });
    console.log(result.lines.join('\n'));
    process.exit(result.ok ? 0 : 1);
  })().catch((err) => { console.error(`エラー: ${scrubMessage(err.message)}`); process.exit(1); });
}
