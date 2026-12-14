'use strict';

/**
 * 翻訳データ（microCMS books の繰り返しフィールド translations）の共通部品。
 * create-book.js と scripts/translate-backfill.js が使う。
 *
 * ここは「形を整える・検査する」だけ。翻訳 API は呼ばない（翻訳は Claude Code が書く）。
 *
 * 翻訳 1 件の形（book.json / translations/<slug>.json 内）:
 *   { locale, title, author, quote, description, conclusion, greeting, hasLocalEdition, localStoreURL }
 */

const TRANSLATION_LOCALES = ['en', 'zh-Hant', 'zh-Hans', 'ko'];

// microCMS のカスタムフィールド translation のフィールドID
const TRANSLATION_FIELDS = [
  'title', 'author', 'quote', 'description', 'conclusion', 'greeting', 'localStoreURL',
];

function isEmpty(v) {
  return v === undefined || v === null || String(v).trim() === '';
}

/**
 * book.json の editions（公式の翻訳版情報）を翻訳に重ねる。
 *   editions: { "en": { "title": "公式英語版タイトル", "url": "https://www.amazon.com/dp/..." } }
 * - title があれば翻訳の title をそれで上書き（公式の翻訳書名を優先）
 * - title か url があれば hasLocalEdition=true、url は localStoreURL へ
 * - editions に無い言語は何もしない（hasLocalEdition は翻訳側の値のまま）
 */
function applyEditions(translations, editions) {
  if (!editions || typeof editions !== 'object') return translations;
  return translations.map((tr) => {
    const ed = editions[tr.locale];
    if (!ed || typeof ed !== 'object') return tr;
    const out = { ...tr };
    if (!isEmpty(ed.title)) out.title = String(ed.title).trim();
    if (!isEmpty(ed.url)) out.localStoreURL = String(ed.url).trim();
    if (!isEmpty(ed.title) || !isEmpty(ed.url)) out.hasLocalEdition = true;
    return out;
  });
}

/**
 * 検査。返り値 { errors, warnings }。
 * errors があれば登録しない。
 */
function validateTranslations(translations) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(translations)) {
    return { errors: ['translations は配列で書く'], warnings };
  }
  const seen = new Set();
  translations.forEach((tr, i) => {
    const where = `translations[${i}]${tr && tr.locale ? `(${tr.locale})` : ''}`;
    if (!tr || typeof tr !== 'object') { errors.push(`${where}: オブジェクトで書く`); return; }
    if (!TRANSLATION_LOCALES.includes(tr.locale)) {
      errors.push(`${where}: locale は ${TRANSLATION_LOCALES.join(' / ')} のどれか`);
      return;
    }
    if (seen.has(tr.locale)) errors.push(`${where}: locale が重複している`);
    seen.add(tr.locale);
    // generate-pages.js は title と description が空の翻訳を「翻訳なし」とみなす
    if (isEmpty(tr.title)) errors.push(`${where}: title が空`);
    if (isEmpty(tr.description)) errors.push(`${where}: description が空`);
    for (const f of ['quote', 'conclusion', 'greeting', 'author']) {
      if (isEmpty(tr[f])) warnings.push(`${where}: ${f} が空`);
    }
    if (!isEmpty(tr.localStoreURL) && !/^https:\/\//.test(String(tr.localStoreURL).trim())) {
      errors.push(`${where}: localStoreURL は https:// から始める`);
    }
    if (tr.hasLocalEdition !== undefined && typeof tr.hasLocalEdition !== 'boolean') {
      errors.push(`${where}: hasLocalEdition は true / false`);
    }
    if (tr.hasLocalEdition === true && isEmpty(tr.localStoreURL)) {
      warnings.push(`${where}: hasLocalEdition=true だが localStoreURL が空（日本のAmazonへのリンクになる）`);
    }
  });
  return { errors, warnings };
}

/**
 * microCMS へ送る形にする。繰り返しフィールドの各要素は fieldId 付き、
 * セレクト項目 locale は配列で送る。
 */
function toMicrocmsItems(translations) {
  return translations.map((tr) => {
    const item = { fieldId: 'translation', locale: [tr.locale] };
    for (const f of TRANSLATION_FIELDS) {
      item[f] = isEmpty(tr[f]) ? '' : String(tr[f]);
    }
    item.hasLocalEdition = tr.hasLocalEdition === true;
    return item;
  });
}

/** microCMS から返った 1 要素の locale（配列の場合あり）を文字列にする */
function localeOf(item) {
  return Array.isArray(item && item.locale) ? item.locale[0] : item && item.locale;
}

module.exports = {
  TRANSLATION_LOCALES,
  applyEditions,
  validateTranslations,
  toMicrocmsItems,
  localeOf,
  isEmpty,
};
