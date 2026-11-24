#!/usr/bin/env node
'use strict';

/**
 * sns-connect-meta.js — Instagram・Threads のトークンを、本番につなぐ（運営者がローカルで実行する）。
 *
 *   node scripts/sns-connect-meta.js                   … 確認だけ（何も書き込まない。トークンで getMe を試すだけ）
 *   node scripts/sns-connect-meta.js --yes             … 実行する
 *   node scripts/sns-connect-meta.js --yes --assume-long-lived
 *                                                      … 長期か短期か判定できないとき（アプリシークレットが無い・発行から24時間未満）、
 *                                                        「発行したばかりの長期トークン」として、有効期限を 59 日後と見なして保存する
 *   node scripts/sns-connect-meta.js --yes --platform=threads   … 片方だけ
 *
 * .env に次を貼ってから実行する（チャットには貼らない）：
 *   IG_ACCESS_TOKEN / THREADS_ACCESS_TOKEN（短期でも長期でもよい）
 *   THREADS_APP_SECRET（Threads の短期→長期の交換に使う） / IG_APP_SECRET（あれば。Instagram の短期→長期の交換に使う）
 *
 * やること（--yes のとき。媒体ごと）
 *   1) getMe でユーザー名と ID を取る。Threads は graph.threads.com と graph.threads.net の両方で試し、通ったほうを使う（v1.1 #28）
 *   2) 短期トークンなら、長期に交換する（th_exchange_token / ig_exchange_token）。すでに長期なら、そのまま
 *      （有効期限を確かめるため、発行から24時間以上たっていれば更新（refresh）して、返ってきた期限を使う）
 *   3) 有効期限を計算し、app_settings に <名前>_access_token と <名前>_access_token_expires_at を保存する
 *   4) IG_USER_ID / THREADS_USER_ID を、Netlify の production の環境変数に設定する（Threads が .net だけ通ったときは THREADS_GRAPH_HOST も）
 *   5) その媒体の手順がすべて成功したら、.env から、その媒体のトークンとシークレットの行を消す（ほかの行は触らない）
 *
 * 画面に出すのは、ユーザー名・IDの末尾4桁・有効期限の日付・通ったホスト・成功/失敗だけ。トークンとシークレットは、出さない。
 * SNS_DRY_RUN は変えない。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DAY_MS = 24 * 60 * 60 * 1000;
const ASSUMED_LONG_LIVED_DAYS = 59; // 発行したばかりの長期トークン（60日）と見なすときの日数。週次の更新が、本当の期限に直す
const THREADS_HOSTS = ['graph.threads.com', 'graph.threads.net']; // 先に書いたほうが優先（公式ドキュメントは .com）
const IG_HOST = 'graph.instagram.com';
const IG_VERSION = 'v23.0';
const DEFAULT_THREADS_HOST = THREADS_HOSTS[0];

const PLATFORMS = {
  instagram: {
    label: 'Instagram',
    tokenVar: 'IG_ACCESS_TOKEN',
    secretVar: 'IG_APP_SECRET',
    idVar: 'IG_USER_ID',
    dbKey: 'instagram',
  },
  threads: {
    label: 'Threads',
    tokenVar: 'THREADS_ACCESS_TOKEN',
    secretVar: 'THREADS_APP_SECRET',
    idVar: 'THREADS_USER_ID',
    dbKey: 'threads',
  },
};
// 最後に .env から消す行の名前（この4つだけ）
const WIPE_VARS = ['IG_ACCESS_TOKEN', 'THREADS_ACCESS_TOKEN', 'THREADS_APP_SECRET', 'IG_APP_SECRET'];

// ── 小さな道具 ─────────────────────────────────────────────────────────────

/** .env の内容を { 名前: 値 } にする（引用符を外す）。 */
function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/** .env から、指定した名前の行だけを消す。ほかの行（コメント・空行・改行コード）は、そのまま。 */
function removeEnvLines(text, names) {
  const re = new RegExp(`^\\s*(?:export\\s+)?(?:${names.join('|')})\\s*=`);
  const parts = String(text).split(/(\r?\n)/); // 行と改行を交互に持つ
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const eol = parts[i + 1] || '';
    if (re.test(line)) continue;
    out.push(line + eol);
  }
  return out.join('');
}

const tail4 = (id) => (id ? `…${String(id).slice(-4)}` : '（なし）');
const jstDate = (d) => new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** 文字列から、秘密の値（トークン・シークレット）を伏せる。 */
function makeScrubber(secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 6);
  return (text) => {
    let out = String(text == null ? '' : text);
    for (const s of list) out = out.split(s).join('***');
    return out.replace(/((?:access_token|client_secret|fb_exchange_token)=)[^&\s"]+/gi, '$1***').replace(/\s+/g, ' ').slice(0, 240);
  };
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, { method: 'GET' });
  let json = {};
  try { json = await res.json(); } catch (_) { /* 本文なし */ }
  if (!res.ok || (json && json.error)) {
    const msg = (json && json.error && (json.error.message || json.error.type)) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.code = json && json.error && json.error.code;
    throw err;
  }
  return json;
}

const qs = (params) => new URLSearchParams(params).toString();

// ── 媒体ごとの API ──────────────────────────────────────────────────────────

const api = {
  threadsMe: (f, host, token) => getJson(f, `https://${host}/v1.0/me?${qs({ fields: 'id,username', access_token: token })}`).then((j) => ({ id: j.id || null, username: j.username || null })),
  instagramMe: (f, token) => getJson(f, `https://${IG_HOST}/${IG_VERSION}/me?${qs({ fields: 'user_id,username', access_token: token })}`).then((j) => ({ id: j.user_id || j.id || null, username: j.username || null })),
  exchange: (f, host, kind, secret, token) => getJson(f, `https://${host}/access_token?${qs({ grant_type: kind === 'threads' ? 'th_exchange_token' : 'ig_exchange_token', client_secret: secret, access_token: token })}`),
  refresh: (f, host, kind, token) => getJson(f, `https://${host}/refresh_access_token?${qs({ grant_type: kind === 'threads' ? 'th_refresh_token' : 'ig_refresh_token', access_token: token })}`),
};

/**
 * 1つの媒体について、使うトークンと有効期限を決める。
 * 戻り値: { token, expiresAt, how, assumed } か、{ error }
 *   how: 'exchanged'（短期→長期に交換した）| 'refreshed'（長期を更新して期限を得た）| 'assumed'（長期と見なした）
 */
async function resolveToken({ kind, host, fetchImpl, token, secret, now, assumeLongLived, scrub }) {
  const apiHost = kind === 'threads' ? host : IG_HOST;
  // (a) シークレットがあれば、まず短期→長期の交換を試す（長期トークンなら失敗する）
  if (secret) {
    try {
      const j = await api.exchange(fetchImpl, apiHost, kind, secret, token);
      if (j.access_token) return { token: j.access_token, expiresAt: new Date(now.getTime() + Number(j.expires_in) * 1000), how: 'exchanged' };
    } catch (err) {
      // シークレットが違う場合は、ここで止める（長期と見なして進めてはいけない）
      if (/secret|client/i.test(err.message) && !/already|long|exchange/i.test(err.message)) {
        return { error: `アプリシークレットが正しくないようです（${scrub(err.message)}）。` };
      }
      // それ以外（すでに長期トークンなど）は、次へ
    }
  }
  // (b) 長期トークンの更新で、期限を得る（発行から24時間以上たっていれば成功する）
  try {
    const j = await api.refresh(fetchImpl, apiHost, kind, token);
    if (j.access_token) return { token: j.access_token, expiresAt: new Date(now.getTime() + Number(j.expires_in) * 1000), how: 'refreshed' };
  } catch (_) { /* 短期トークン、または発行から24時間未満 */ }
  // (c) 判定できない
  if (assumeLongLived) {
    return { token, expiresAt: new Date(now.getTime() + ASSUMED_LONG_LIVED_DAYS * DAY_MS), how: 'assumed' };
  }
  return {
    error: secret
      ? '長期トークンか短期トークンか判定できませんでした（交換も更新もできない）。発行したばかりの長期トークンなら --assume-long-lived を付けて、もう一度実行してください。'
      : `アプリシークレット（${PLATFORMS[kind].secretVar}）が無く、長期トークンか短期トークンか判定できません。短期トークンなら ${PLATFORMS[kind].secretVar} を .env に足してください。発行したばかりの長期トークンなら --assume-long-lived を付けて、もう一度実行してください。`,
  };
}

// ── 本体 ────────────────────────────────────────────────────────────────────

/**
 * deps（テストで差し替える）:
 *   fetchImpl, supabase, setNetlifyEnv(key, value), now, readEnvFile(), writeEnvFile(text), log(line)
 */
async function run({ envValues, yes = false, assumeLongLived = false, only = null, deps }) {
  const d = deps;
  const now = d.now || new Date();
  const log = d.log || (() => {});
  const secrets = WIPE_VARS.map((n) => envValues[n]);
  const scrub = makeScrubber(secrets);
  const result = { platforms: {}, ok: true, wiped: [] };
  const setKeys = [];

  const targets = Object.keys(PLATFORMS).filter((k) => !only || k === only);
  for (const kind of targets) {
    const P = PLATFORMS[kind];
    const r = { platform: P.label, status: 'skipped', steps: [] };
    result.platforms[kind] = r;
    const token = envValues[P.tokenVar];
    if (!token) {
      r.detail = `${P.tokenVar} が .env にありません（この媒体は何もしません）`;
      log(`${P.label}: ${r.detail}`);
      continue;
    }
    try {
      // 1) getMe（Threads は .com と .net の両方）
      let me = null;
      let host = IG_HOST;
      if (kind === 'threads') {
        const passed = [];
        const failures = [];
        for (const h of THREADS_HOSTS) {
          try { passed.push({ host: h, me: await api.threadsMe(d.fetchImpl, h, token) }); } catch (err) { failures.push(`${h}: ${scrub(err.message)}`); }
        }
        r.hostsPassed = passed.map((p) => p.host);
        if (!passed.length) throw new Error(`getMe が、どちらのホストでも通りませんでした（${failures.join(' / ')}）`);
        host = passed[0].host; // 先に書いたもの（.com）を優先
        me = passed[0].me;
        log(`${P.label}: getMe が通ったホスト: ${r.hostsPassed.join('、')}（使うのは ${host}）`);
      } else {
        me = await api.instagramMe(d.fetchImpl, token);
        r.hostsPassed = [IG_HOST];
        log(`${P.label}: getMe が通りました（${IG_HOST}）`);
      }
      if (!me.id) throw new Error('getMe の結果に ID がありません');
      r.username = me.username;
      r.idTail = tail4(me.id);
      r.host = host;

      if (!yes) {
        r.status = 'checked';
        r.detail = '確認だけ（書き込みなし）。--yes を付けると、トークンの長期化・保存・環境変数の設定を行います';
        continue;
      }

      // 2) 長期トークンと有効期限
      const resolved = await resolveToken({ kind, host, fetchImpl: d.fetchImpl, token, secret: envValues[P.secretVar], now, assumeLongLived, scrub });
      if (resolved.error) throw new Error(resolved.error);
      r.how = resolved.how;
      r.expiresOn = jstDate(resolved.expiresAt);
      r.expiresAssumed = resolved.how === 'assumed';

      // 3) app_settings に保存
      const { saveToken, getToken } = require(path.join(ROOT, 'netlify', 'functions', 'lib', 'tokens.js'));
      await saveToken(d.supabase, P.dbKey, resolved.token, resolved.expiresAt);
      const back = await getToken(d.supabase, P.dbKey, now);
      if (!back.token || back.token !== resolved.token || back.daysLeft === null) throw new Error('app_settings に保存できたか、読み戻して確認できませんでした');
      r.steps.push('app_settings に保存');
      r.daysLeft = back.daysLeft;

      // 4) Netlify（production）の環境変数
      const envToSet = [[P.idVar, String(me.id)]];
      if (kind === 'threads' && host !== DEFAULT_THREADS_HOST) envToSet.push(['THREADS_GRAPH_HOST', host]);
      for (const [key, value] of envToSet) {
        try {
          await d.setNetlifyEnv(key, value);
          setKeys.push(key);
          r.steps.push(`Netlify production に ${key} を設定`);
        } catch (err) {
          throw new Error(`Netlify の環境変数 ${key} を設定できませんでした（${scrub(err.message)}）`);
        }
      }
      r.status = 'connected';
    } catch (err) {
      r.status = 'failed';
      r.error = scrub(err.message);
      result.ok = false;
      log(`${P.label}: 失敗 — ${r.error}`);
    }
  }

  // 5) .env から、成功した媒体のトークンとシークレットの行を消す（失敗した媒体の行は、やり直しのために残す）
  if (yes) {
    const names = [];
    for (const kind of targets) {
      if (result.platforms[kind].status === 'connected') names.push(PLATFORMS[kind].tokenVar, PLATFORMS[kind].secretVar);
    }
    if (names.length) {
      const before = d.readEnvFile();
      const after = removeEnvLines(before, names);
      if (after !== before) d.writeEnvFile(after);
      result.wiped = names.filter((n) => new RegExp(`^\\s*(?:export\\s+)?${n}\\s*=`, 'm').test(before));
    }
  }
  result.setKeys = setKeys;
  if (!targets.some((k) => result.platforms[k].status !== 'skipped')) result.ok = false;
  return result;
}

/** 画面に出す、まとめ（表）。値はここでも出さない。 */
function formatReport(result, { yes }) {
  const lines = [];
  lines.push(yes ? '■ Meta 接続（実行）' : '■ Meta 接続（確認だけ。何も書き込んでいません）');
  for (const r of Object.values(result.platforms)) {
    if (r.status === 'skipped') { lines.push(`  ${r.platform}: スキップ — ${r.detail}`); continue; }
    const head = `  ${r.platform}: ${r.status === 'connected' ? '成功' : r.status === 'checked' ? '確認OK' : '失敗'}`;
    lines.push(head);
    if (r.username !== undefined) lines.push(`    ユーザー名: ${r.username ? `@${r.username}` : '（取得できず）'} / ID 末尾: ${r.idTail}`);
    if (r.hostsPassed) lines.push(`    通ったホスト: ${r.hostsPassed.join('、')}${r.platform === 'Threads' ? `（使うのは ${r.host}）` : ''}`);
    if (r.how) lines.push(`    トークン: ${{ exchanged: '短期トークンを長期に交換しました', refreshed: '長期トークンを更新して期限を確認しました', assumed: '長期トークンと見なしました（期限は推定）' }[r.how]}`);
    if (r.expiresOn) lines.push(`    有効期限: ${r.expiresOn}${r.expiresAssumed ? '（推定。週次の更新で本当の期限に直ります）' : ''}（あと ${r.daysLeft} 日）`);
    for (const s of r.steps || []) lines.push(`    ✓ ${s}`);
    if (r.detail) lines.push(`    ${r.detail}`);
    if (r.error) lines.push(`    ✗ ${r.error}`);
  }
  if (yes) {
    lines.push(result.wiped.length ? `  .env から削除した行: ${result.wiped.join('、')}` : '  .env から削除した行: なし');
    const failed = Object.values(result.platforms).filter((r) => r.status === 'failed');
    if (failed.length) lines.push(`  ※ 失敗した媒体（${failed.map((r) => r.platform).join('、')}）の行は、やり直しのために .env に残しています。終わったら、手で消してください。`);
  }
  return lines.join('\n');
}

// ── 実行（CLI）──────────────────────────────────────────────────────────────

function setNetlifyEnvViaCli(key, value) {
  // 値はコマンドの引数にだけ渡す（画面には出さない）。IDなので、secret にはしない
  execFileSync('npx', ['--yes', 'netlify-cli', 'env:set', key, value, '--context', 'production'], { cwd: ROOT, stdio: 'pipe', timeout: 120000 });
}

async function main() {
  const args = process.argv.slice(2);
  const yes = args.includes('--yes');
  const assumeLongLived = args.includes('--assume-long-lived');
  const onlyArg = args.find((a) => a.startsWith('--platform='));
  const only = onlyArg ? onlyArg.split('=')[1] : null;
  if (only && !PLATFORMS[only]) { console.error('--platform は instagram か threads です。'); process.exit(2); }

  const envPath = path.join(ROOT, '.env');
  const envText = fs.readFileSync(envPath, 'utf8');
  const envValues = parseEnv(envText);
  // Supabase の接続情報は .env から（process.env にあればそちら）
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY']) if (process.env[k] === undefined && envValues[k]) process.env[k] = envValues[k];

  let supabase = null;
  if (yes) {
    const { getSupabase } = require(path.join(ROOT, 'netlify', 'functions', 'lib', 'supabase.js'));
    supabase = getSupabase();
  }
  const result = await run({
    envValues, yes, assumeLongLived, only,
    deps: {
      fetchImpl: fetch,
      supabase,
      setNetlifyEnv: async (k, v) => setNetlifyEnvViaCli(k, v),
      readEnvFile: () => fs.readFileSync(envPath, 'utf8'),
      writeEnvFile: (text) => fs.writeFileSync(envPath, text),
    },
  });
  console.log(formatReport(result, { yes }));
  if (!yes) console.log('\n  --yes を付けると実行します（トークンの長期化・保存・Netlify の設定・.env の掃除）。');
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => { console.error(`中止: ${String(err.message).slice(0, 200)}`); process.exit(1); });
}

module.exports = { run, formatReport, parseEnv, removeEnvLines, makeScrubber, resolveToken, WIPE_VARS, PLATFORMS, THREADS_HOSTS, ASSUMED_LONG_LIVED_DAYS };
