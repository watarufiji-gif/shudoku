#!/usr/bin/env node
/**
 * translate-backfill.js — 翻訳済みの JSON（translations/<slug>.json）を microCMS の books に書き込むだけの道具。
 * 翻訳はしない（翻訳は Claude Code が 1 記事ずつ書いて translations/ に保存する）。API も呼ばない（microCMS 以外）。
 *
 * 使い方:
 *   node scripts/translate-backfill.js                 # 確認だけ（何も書かない）。既定は dry-run
 *   node scripts/translate-backfill.js --apply         # 書き込む
 *   node scripts/translate-backfill.js --apply cafune  # slug を指定して書き込む（複数可）
 *   node scripts/translate-backfill.js --only en,ko    # 言語を絞る
 *
 * translations/<slug>.json の形:
 *   { "slug": "cafune", "translations": [ { "locale": "en", "title": "...", ... }, ... ] }
 *
 * 動作:
 *   - microCMS の公開済み books を取得し、slug で記事を引く（見つからない slug は警告して飛ばす）
 *   - その記事にすでに同じ locale の翻訳があれば飛ばす（再実行で続きから処理できる）。
 *     中身を差し替えたいときだけ --overwrite
 *   - 公開済みの記事に加えて、予約中（下書き）の記事も対象にする。管理 API で下書きを探し、
 *     draftKey 付きで slug を引いて一致させる（書き込みには MICROCMS_WRITE_API_KEY が必要）
 *   - 書き込みは PATCH（translations だけ）。既存の他言語の翻訳は残す。公開日時・publishedAt・予約公開日時・日本語の本文は触らない
 *   - 下書きへの書き込みは ?status=draft で行い、書き込み後に予約公開日時が変わっていないか確認する。
 *     変わっていた場合は元の日時へ戻す（戻せなければエラーで知らせる）
 *   - 書き込みのたびに microCMS の Webhook が動き、Netlify の本番ビルドが走る。
 *     まとめて書くなら先に Webhook を止める（--apply は止めるかどうかを確認してから使う）
 *
 * 必要な環境変数（.env）: MICROCMS_API_KEY（読み取り） / MICROCMS_WRITE_API_KEY（書き込み。--apply のとき）
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const {
  TRANSLATION_LOCALES, validateTranslations, toMicrocmsItems, localeOf,
} = require('./lib/translations');

const ROOT    = path.join(__dirname, '..');
const DIR     = path.join(ROOT, 'translations');
const SERVICE = 'shudoku';
const BASE    = `https://${SERVICE}.microcms.io/api/v1/books`;
const MGMT    = `https://${SERVICE}.microcms-management.io/api/v1/contents/books`;

function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const raw of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

function parseArgs(argv) {
  const a = { apply: false, overwrite: false, only: null, slugs: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--apply') a.apply = true;
    else if (x === '--overwrite') a.overwrite = true;
    else if (x === '--only') a.only = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (x.startsWith('--')) { console.error(`未知のオプション: ${x}`); process.exit(1); }
    else a.slugs.push(x);
  }
  return a;
}

async function fetchAllBooks(key) {
  const all = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetch(`${BASE}?limit=100&offset=${offset}&fields=id,slug,title,publishedAt,translations`, {
      headers: { 'X-MICROCMS-API-KEY': key },
    });
    if (!res.ok) throw new Error(`microCMS 取得 HTTP ${res.status}`);
    const json = await res.json();
    all.push(...(json.contents || []));
    if (offset + 100 >= (json.totalCount || 0)) break;
  }
  return all;
}

/**
 * 予約中（下書き）の記事を集める。管理 API の一覧には本文（slug）が無いので、
 * 一覧で DRAFT かつ未公開のものを見つけ、draftKey 付きの content API で slug と translations を取る。
 * 返り値: [{ id, slug, translations, draftKey, reservation }]
 */
async function fetchDrafts(writeKey, publishedIds) {
  const out = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetch(`${MGMT}?limit=100&offset=${offset}`, { headers: { 'X-MICROCMS-API-KEY': writeKey } });
    if (!res.ok) throw new Error(`管理API HTTP ${res.status}`);
    const json = await res.json();
    for (const c of json.contents || []) {
      const st = Array.isArray(c.status) ? c.status : [c.status];
      if (publishedIds.has(c.id) || st.includes('PUBLISH') || !st.includes('DRAFT')) continue;
      const r = await fetch(`${BASE}/${c.id}?draftKey=${encodeURIComponent(c.draftKey)}`, { headers: { 'X-MICROCMS-API-KEY': writeKey } });
      if (!r.ok) { console.warn(`△ 下書き ${c.id} の本文を取得できない（HTTP ${r.status}）。飛ばす`); continue; }
      const body = await r.json();
      out.push({
        id: c.id, slug: body.slug, translations: body.translations, draftKey: c.draftKey,
        reservation: c.reservationTime && c.reservationTime.publishTime ? c.reservationTime.publishTime : null,
        isDraft: true,
      });
    }
    if (offset + 100 >= (json.totalCount || 0)) break;
  }
  return out;
}

async function getReservation(writeKey, id) {
  const res = await fetch(`${MGMT}/${id}`, { headers: { 'X-MICROCMS-API-KEY': writeKey } });
  if (!res.ok) throw new Error(`管理API HTTP ${res.status}`);
  const c = await res.json();
  return c.reservationTime && c.reservationTime.publishTime ? c.reservationTime.publishTime : null;
}

async function restoreReservation(writeKey, id, iso) {
  const res = await fetch(`${MGMT}/${id}/reservation`, {
    method: 'PUT',
    headers: { 'X-MICROCMS-API-KEY': writeKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishTime: iso }),
  });
  return res.ok;
}

/** microCMS から返った既存の translations 要素を、PATCH で送り直せる形にする */
function existingToSend(item) {
  const out = { fieldId: 'translation', locale: [localeOf(item)] };
  for (const f of ['title', 'author', 'quote', 'description', 'conclusion', 'greeting', 'localStoreURL']) {
    out[f] = item[f] == null ? '' : String(item[f]);
  }
  out.hasLocalEdition = item.hasLocalEdition === true;
  return out;
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  const readKey  = String(process.env.MICROCMS_API_KEY || '').trim();
  const writeKey = String(process.env.MICROCMS_WRITE_API_KEY || '').trim();
  if (!readKey) { console.error('.env に MICROCMS_API_KEY がありません'); process.exit(1); }
  if (args.apply && !writeKey) { console.error('.env に MICROCMS_WRITE_API_KEY がありません'); process.exit(1); }
  if (!fs.existsSync(DIR)) { console.error('translations/ がありません'); process.exit(1); }

  let files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
  if (args.slugs.length) files = files.filter((f) => args.slugs.includes(f.replace(/\.json$/, '')));
  if (!files.length) { console.log('対象の translations/*.json がありません'); return; }

  const books = await fetchAllBooks(readKey);
  const bySlug = new Map(books.map((b) => [b.slug, b]));
  // 予約中（下書き）の記事。書き込みキーが無ければ飛ばす（公開済みだけが対象）
  if (writeKey) {
    const drafts = await fetchDrafts(writeKey, new Set(books.map((b) => b.id)));
    for (const d of drafts) if (d.slug && !bySlug.has(d.slug)) bySlug.set(d.slug, d);
  } else {
    console.log('△ MICROCMS_WRITE_API_KEY が無いので、予約中（下書き）の記事は対象外');
  }

  console.log(args.apply ? '=== 書き込みモード（--apply）===' : '=== 確認だけ（dry-run。書き込むには --apply）===');
  let wrote = 0, skipped = 0, failed = 0;

  for (const file of files) {
    const slug = file.replace(/\.json$/, '');
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')); }
    catch (e) { console.error(`✗ ${slug}: JSON を読めない（${e.message}）`); failed++; continue; }

    let list = Array.isArray(data.translations) ? data.translations : [];
    if (args.only) list = list.filter((t) => args.only.includes(t.locale));
    const { errors, warnings } = validateTranslations(list);
    if (errors.length) { console.error(`✗ ${slug}: ${errors.join(' / ')}`); failed++; continue; }
    for (const w of warnings) console.log(`△ ${slug}: ${w}`);

    const book = bySlug.get(slug);
    if (!book) { console.warn(`△ ${slug}: microCMS に slug が一致する記事がない。飛ばす`); skipped++; continue; }

    const current = Array.isArray(book.translations) ? book.translations : [];
    const have = new Set(current.map(localeOf));
    const toWrite = args.overwrite ? list : list.filter((t) => !have.has(t.locale));
    if (!toWrite.length) { console.log(`- ${slug}: 書き込み済み（${[...have].join(', ')}）。飛ばす`); skipped++; continue; }

    // 既存のうち今回置き換えない言語は残す。置き換える言語は差し替える
    const replacing = new Set(toWrite.map((t) => t.locale));
    const kept = current.filter((c) => !replacing.has(localeOf(c))).map(existingToSend);
    const payload = { translations: [...kept, ...toMicrocmsItems(toWrite)] };
    const label = `${slug}（id ${book.id}${book.isDraft ? `・予約中 ${book.reservation || '日時なし'}` : ''}）: ${toWrite.map((t) => t.locale).join(', ')}`;

    if (!args.apply) { console.log(`→ 書き込み予定 ${label}`); continue; }

    // 下書きは ?status=draft で書く（公開扱いにしない）。書き込み前の予約日時を控えておく
    const url = `${BASE}/${book.id}${book.isDraft ? '?status=draft' : ''}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'X-MICROCMS-API-KEY': writeKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) { console.error(`✗ ${label} HTTP ${res.status} ${await res.text()}`); failed++; continue; }
    if (book.isDraft) {
      const after = await getReservation(writeKey, book.id).catch(() => undefined);
      if (after === book.reservation) {
        console.log(`✓ 書き込み ${label}（予約日時 変更なし）`);
        wrote++;
      } else if (book.reservation && await restoreReservation(writeKey, book.id, book.reservation)) {
        console.warn(`△ ${slug}: 予約日時が ${after} に変わったため ${book.reservation} へ戻した`);
        wrote++;
      } else {
        console.error(`✗ ${slug}: 予約日時が変わった可能性（書き込み前 ${book.reservation} / 書き込み後 ${after}）。管理画面で確認すること`);
        failed++;
      }
    } else {
      console.log(`✓ 書き込み ${label}`);
      wrote++;
    }
  }

  console.log(`\n結果: 書き込み ${wrote} / 飛ばす ${skipped} / 失敗 ${failed}${args.apply ? '' : '（dry-run のため書き込みなし）'}`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(`予期しないエラー: ${e && e.stack ? e.stack : e}`); process.exit(1); });
