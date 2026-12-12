'use strict';

/**
 * 多言語化の共通部品（generate-pages.js から使う）。
 * 文言は i18n/<locale>.json。キーが無い言語は日本語で補う（空欄・キー名表示を出さない）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

// 並び順は言語切替メニューの表示順。ja が既定（URL は /）。
const LOCALES = [
  { code: 'ja',      name: '日本語',   htmlLang: 'ja',      ogLocale: 'ja_JP', prefix: '',        bannerQ: '', bannerGo: '', bannerClose: '' },
  { code: 'en',      name: 'English',  htmlLang: 'en',      ogLocale: 'en_US', prefix: '/en',     bannerQ: 'Read in English?',        bannerGo: 'Read in English',     bannerClose: 'Close' },
  { code: 'zh-Hant', name: '繁體中文', htmlLang: 'zh-Hant', ogLocale: 'zh_TW', prefix: '/zh-tw',  bannerQ: '要以繁體中文閱讀嗎？',    bannerGo: '以繁體中文閱讀',      bannerClose: '關閉' },
  { code: 'zh-Hans', name: '简体中文', htmlLang: 'zh-Hans', ogLocale: 'zh_CN', prefix: '/zh-cn',  bannerQ: '要用简体中文阅读吗？',    bannerGo: '用简体中文阅读',      bannerClose: '关闭' },
  { code: 'ko',      name: '한국어',   htmlLang: 'ko',      ogLocale: 'ko_KR', prefix: '/ko',     bannerQ: '한국어로 읽으시겠어요?',  bannerGo: '한국어로 읽기',       bannerClose: '닫기' },
];
const DEFAULT_LOCALE = 'ja';

const cache = {};
function loadStrings(code) {
  if (!cache[code]) {
    const file = path.join(ROOT, 'i18n', `${code}.json`);
    cache[code] = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return cache[code];
}

function localeInfo(code) {
  const l = LOCALES.find(x => x.code === code);
  if (!l) throw new Error(`未対応の locale: ${code}`);
  return l;
}

/** t(locale, key, vars) — 無いキーは日本語で補う。{n} などを vars で置換。 */
function t(code, key, vars) {
  const own = loadStrings(code);
  const base = loadStrings(DEFAULT_LOCALE);
  let s = Object.prototype.hasOwnProperty.call(own, key) ? own[key] : base[key];
  if (s === undefined) throw new Error(`i18n キーがありません: ${key}`);
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** 言語ごとのパス。page は '' (トップ) か 'archive.html' など。 */
function pagePath(code, page) {
  const { prefix } = localeInfo(code);
  return page ? `${prefix}/${page}` : `${prefix}/`;
}

/** 週ラベル（第N週 / Week N）。 */
function weekLabel(code, n) { return t(code, 'week.label', { n }); }

/** カテゴリ名（辞書に無ければ原文のまま）。 */
function categoryLabel(code, ja) {
  if (!ja) return '';
  const own = loadStrings(code);
  const key = `cat.${ja}`;
  return Object.prototype.hasOwnProperty.call(own, key) ? own[key] : ja;
}

/**
 * テンプレートの {{key}} を文言に、{{@name}} を vars[name] に置換する。
 * 文言（i18n JSON）は信頼できる自作テキストなので HTML のまま入れる（<br> などを使うため）。
 */
function render(template, code, vars) {
  const v = vars || {};
  return template.replace(/\{\{(@?)([A-Za-z0-9_.]+)\}\}/g, (m, at, key) => {
    if (at) {
      if (!(key in v)) throw new Error(`テンプレート変数がありません: ${key}`);
      return v[key];
    }
    return t(code, key);
  });
}

module.exports = { LOCALES, DEFAULT_LOCALE, localeInfo, loadStrings, t, pagePath, weekLabel, categoryLabel, render };
