'use strict';

/**
 * microCMS（books）から本を取る。SNS自動投稿の「その朝公開された本」と、本のデータの正規化。
 * 環境変数は既存と同じ名前：MICROCMS_API_KEY、MICROCMS_SERVICE_DOMAIN（既定 shudoku）。
 * 週番号は ../week-utils.js（サイト・メールと同じ計算）を使う。
 */

const { requireEnv } = require('./env');
const { getWeekNumberForDate } = require('../week-utils');

const DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 公開ページのURL（人が見る・元ネタとして読む用）。内部呼び出しのURL（process.env.URL）とは別。 */
function siteUrl() {
  return (process.env.SITE_URL || 'https://syudoku.com').replace(/\/$/, '');
}

// generate-pages.js の slugify と同じ（本の slug が空のときの代わり）
function slugify(str) {
  return String(str)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'book';
}

/** date を含む JST の1日の範囲 [start, end)（end は翌日の 0:00）。 */
function jstDayRange(date = new Date()) {
  const jstMs = date.getTime() + JST_OFFSET_MS;
  const startJst = Math.floor(jstMs / DAY_MS) * DAY_MS;
  const start = new Date(startJst - JST_OFFSET_MS);
  const end = new Date(start.getTime() + DAY_MS);
  return { start, end };
}

/** 「第46週」のような号の表示（その本の公開日から、サイト・メールと同じ計算）。 */
function issueLabelFor(publishedAt) {
  const d = new Date(publishedAt);
  if (Number.isNaN(d.getTime())) return '';
  return `第${getWeekNumberForDate(d)}週`;
}

/** microCMS のデータを、SNS生成で使う形にそろえる。 */
function normalizeBook(raw) {
  const title = (raw.title || '').trim();
  const slug = (raw.slug || '').trim() || slugify(title);
  return {
    id: raw.id || null,
    title,
    author: (raw.author || '').trim(),
    publisher: (raw.publisher || '').trim(),
    category: (raw.category || '').trim(),
    quote: (raw.quote || '').trim(),
    description: (raw.description || '').trim(),
    conclusion: (raw.conclusion || '').trim(),
    greeting: (raw.greeting || '').trim(),
    slug,
    url: `${siteUrl()}/${slug}.html`,
    publishedAt: raw.publishedAt || null,
    issueLabel: issueLabelFor(raw.publishedAt),
  };
}

async function cmsFetch(query, fetchImpl = fetch) {
  const env = requireEnv(['MICROCMS_API_KEY']);
  const domain = process.env.MICROCMS_SERVICE_DOMAIN || 'shudoku';
  const res = await fetchImpl(`https://${domain}.microcms.io/api/v1/books?${query}`, {
    headers: { 'X-MICROCMS-API-KEY': env.MICROCMS_API_KEY },
  });
  if (!res.ok) throw new Error(`microCMS の取得に失敗しました (HTTP ${res.status})`);
  const json = await res.json();
  return json.contents || [];
}

/**
 * date（JST）の1日の間に公開された本。publishedAt が [当日 0:00, 翌日 0:00) のもの（公開は朝9:00）。
 * 公開日の新しい順。サーバー側の絞り込みに加えて、こちらでも範囲を確認する。
 */
async function fetchBooksPublishedOn(date = new Date(), { fetchImpl } = {}) {
  const { start, end } = jstDayRange(date);
  const filters = `publishedAt[greater_than]${new Date(start.getTime() - 1).toISOString()}[and]publishedAt[less_than]${end.toISOString()}`;
  const contents = await cmsFetch(`limit=10&orders=-publishedAt&filters=${encodeURIComponent(filters)}`, fetchImpl);
  return contents
    .filter((b) => {
      const t = new Date(b.publishedAt).getTime();
      return t >= start.getTime() && t < end.getTime();
    })
    .map(normalizeBook);
}

/** slug から本を1冊取る。見つからなければ null。 */
async function fetchBookBySlug(slug, { fetchImpl } = {}) {
  const contents = await cmsFetch(`limit=1&filters=${encodeURIComponent(`slug[equals]${slug}`)}`, fetchImpl);
  return contents.length ? normalizeBook(contents[0]) : null;
}

/** 複数の slug の本を、microCMS への問い合わせ1回でまとめて取る（見つかった本の配列）。 */
async function fetchBooksBySlugs(slugs, { fetchImpl } = {}) {
  const list = [...new Set(slugs.filter(Boolean))];
  if (!list.length) return [];
  const filters = list.map((s) => `slug[equals]${s}`).join('[or]');
  const contents = await cmsFetch(`limit=${Math.min(100, list.length)}&filters=${encodeURIComponent(filters)}`, fetchImpl);
  return contents.map(normalizeBook);
}

module.exports = { fetchBooksBySlugs, siteUrl, slugify, jstDayRange, issueLabelFor, normalizeBook, fetchBooksPublishedOn, fetchBookBySlug };
