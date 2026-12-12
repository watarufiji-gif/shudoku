#!/usr/bin/env node
/**
 * test-i18n.js — 多言語化の整合性チェック（ネットワーク・DB・API なし）
 *
 *   node scripts/test-i18n.js
 *
 * 見るもの:
 *   1. 5 言語の i18n JSON のキーが ja と同じ（足りない・余分がない）
 *   2. 値の {n} {a} {b} {title} が ja と同じ（差し込みの書き忘れ・typo を防ぐ）
 *   3. 値に半角の " が無い（HTML 属性に入れても壊れない）。ja 以外で値が空のもの（index.comingSoon など）が意図どおり
 *   4. templates/*.html が参照する {{key}} が ja.json にある。{{@var}} は generate-pages.js が渡す
 *   5. 翻訳の取り出し（microCMS の translations）・言語切替のリンク先・hreflang・sitemap の挙動
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const { LOCALES, loadStrings } = require('./lib/i18n');
const gen = require('./generate-pages');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.error(`  ✗ ${name}\n      ${e.message}`); }
}

const ja = loadStrings('ja');

console.log('[1] キーの一致');
for (const l of LOCALES) {
  if (l.code === 'ja') continue;
  check(`${l.code}: ja とキーが同じ`, () => {
    const s = loadStrings(l.code);
    const missing = Object.keys(ja).filter(k => !(k in s));
    const extra = Object.keys(s).filter(k => !(k in ja));
    assert.deepStrictEqual({ missing, extra }, { missing: [], extra: [] });
  });
}

console.log('[2] 差し込み・引用符');
const vars = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');
for (const l of LOCALES) {
  const s = loadStrings(l.code);
  check(`${l.code}: {n} などが ja と同じ`, () => {
    const bad = Object.keys(ja).filter(k => k in s && vars(s[k]) !== vars(ja[k]));
    assert.deepStrictEqual(bad, []);
  });
  check(`${l.code}: 値に半角の " が無い`, () => {
    const bad = Object.keys(s).filter(k => String(s[k]).includes('"'));
    assert.deepStrictEqual(bad, []);
  });
}
check('ja 以外: 値が空なのは意図したキー（privacy.notice / index.comingSoon は ja だけ空）', () => {
  for (const l of LOCALES) {
    if (l.code === 'ja') continue;
    const s = loadStrings(l.code);
    const empty = Object.keys(s).filter(k => String(s[k]).trim() === '');
    assert.deepStrictEqual(empty, [], `${l.code}: ${empty.join(',')}`);
  }
});

console.log('[3] テンプレートのキー');
const tplDir = path.join(ROOT, 'templates');
const provided = new Set(['lang', 'home', 'p_about', 'p_archive', 'p_privacy', 'head_i18n', 'switcher', 'i18n_scripts',
  'policy_lang', 'privacy_notice', 'coming_soon', 'week_number', 'year_remaining']);
for (const f of fs.readdirSync(tplDir).filter(x => x.endsWith('.html'))) {
  check(`${f}: {{key}} が ja.json にある／{{@var}} が渡される`, () => {
    const text = fs.readFileSync(path.join(tplDir, f), 'utf8');
    const keys = [...text.matchAll(/\{\{(@?)([A-Za-z0-9_.]+)\}\}/g)];
    const bad = keys.filter(([, at, k]) => (at ? !provided.has(k) : !(k in ja))).map(([m]) => m);
    assert.deepStrictEqual(bad, []);
  });
  check(`${f}: 相対パスの script/stylesheet が無い（/en/ 配下で壊れるため）`, () => {
    const text = fs.readFileSync(path.join(tplDir, f), 'utf8');
    const bad = [...text.matchAll(/(?:src|href)="(?!https?:|\/|#|mailto:|data:|\{\{)([^"]+\.(?:js|css|png))"/g)].map(m => m[1]);
    assert.deepStrictEqual(bad, []);
  });
}

console.log('[4] 翻訳の取り出しと URL');
const books = [
  { _slug: 'a', slug: 'a', title: '本A', author: '著者A', description: '本文A', category: '人文・哲学', publishedAt: '2026-09-26T00:00:00Z',
    translations: [
      { fieldId: 'translation', locale: ['en'], title: 'Book A', description: 'Body A', author: 'Author A', quote: 'Q', conclusion: 'C' },
      { fieldId: 'translation', locale: ['ko'], title: '', description: '본문' }, // タイトルが空 → 翻訳なし扱い
    ] },
  { _slug: 'b', slug: 'b', title: '本B', author: '著者B', description: '本文B', category: '小説・文学', publishedAt: '2026-09-19T00:00:00Z' },
];
const byLocale = {};
for (const l of LOCALES) byLocale[l.code] = gen.booksForLocale(books, l.code);
const ctx = { books, byLocale };

check('translations の locale が配列でも文字列でも読める／空のタイトルは翻訳なし', () => {
  assert.strictEqual(byLocale.ja.length, 2);
  assert.strictEqual(byLocale.en.length, 1);
  assert.strictEqual(byLocale.en[0].title, 'Book A');
  assert.strictEqual(byLocale.ko.length, 0);
  assert.strictEqual(gen.translationFor({ translations: [{ locale: 'zh-Hant', title: 'T', description: 'D' }] }, 'zh-Hant').title, 'T');
});
check('翻訳のある言語だけ「有効」（ja は常に有効）', () => {
  assert.deepStrictEqual(LOCALES.filter(l => gen.isActive(ctx, l.code)).map(l => l.code), ['ja', 'en']);
});
check('hreflang は有効な言語だけ＋x-default（ja）', () => {
  const head = gen.headI18n(ctx, 'ja', 'book:a');
  assert.ok(head.includes('hreflang="en" href="https://syudoku.com/en/a.html"'));
  assert.ok(head.includes('hreflang="x-default" href="https://syudoku.com/a.html"'));
  assert.ok(!head.includes('hreflang="ko"'));
});
check('翻訳のない記事・言語には hreflang を出さない（b は ja のみ）', () => {
  const head = gen.headI18n(ctx, 'ja', 'book:b');
  assert.ok(!head.includes('hreflang='));
});
check('準備中の言語（ko）は noindex', () => {
  assert.ok(gen.headI18n(ctx, 'ko', 'home').includes('noindex'));
  assert.ok(!gen.headI18n(ctx, 'en', 'home').includes('noindex'));
});
check('言語切替: 同じ記事へ／翻訳が無ければその言語のトップへ', () => {
  const html = gen.languageSwitcherHtml(ctx, 'ja', 'book:a');
  assert.ok(html.includes('href="/en/a.html"'));
  assert.ok(html.includes('href="/ko/"'));
  const htmlB = gen.languageSwitcherHtml(ctx, 'ja', 'book:b');
  assert.ok(htmlB.includes('href="/en/"'), 'b に en の翻訳が無い → /en/');
  assert.ok(!htmlB.includes('/en/b.html'));
});
check('sitemap: 有効な言語だけ入る／alternate が付く', () => {
  const xml = gen.sitemapXml(ctx);
  assert.ok(xml.includes('xmlns:xhtml='));
  assert.ok(xml.includes('<loc>https://syudoku.com/en/a.html</loc>'));
  assert.ok(!xml.includes('/ko/'));
  assert.ok(xml.includes('<loc>https://syudoku.com/a.html</loc>'));
});
check('ja のURLは従来どおり（/ と /slug.html）', () => {
  const xml = gen.sitemapXml(ctx);
  assert.ok(xml.includes('<loc>https://syudoku.com/</loc>'));
  assert.ok(xml.includes('<loc>https://syudoku.com/archive.html</loc>'));
});
check('書評ページ（en）: lang・canonical・日本語の出版社表記・日本語コメントなし', () => {
  const html = gen.bookPageHtml(ctx, 'en', { ...byLocale.en[0], publisher: '光文社' });
  assert.ok(html.startsWith('<!DOCTYPE html>\n<html lang="en">'));
  assert.ok(html.includes('<link rel="canonical" href="https://syudoku.com/en/a.html">'));
  assert.ok(html.includes('<p class="book-publisher" lang="ja">光文社</p>'));
  assert.ok(html.includes('href="/style.css"'));
  assert.ok(!html.includes('<wbr>'), 'budoux（日本語の文節分割）は ja だけ');
});

if (failures) {
  console.error(`\n✗ ${failures} 件失敗`);
  process.exit(1);
}
console.log('\n✓ すべて通りました');
