#!/usr/bin/env node
/** 翻訳まわり（scripts/lib/translations.js・translations/*.json・create-book.js の組み立て）の確認。ネットワーク不使用。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const T = require('./lib/translations');

const base = { locale: 'en', title: 'T', description: 'D', quote: 'q', conclusion: 'c', greeting: 'g', author: 'a' };

// editions は title / url を重ね、hasLocalEdition を立てる
let out = T.applyEditions([base, { ...base, locale: 'ko' }], { en: { title: 'Official', url: 'https://www.amazon.com/dp/X' } });
assert.strictEqual(out[0].title, 'Official');
assert.strictEqual(out[0].localStoreURL, 'https://www.amazon.com/dp/X');
assert.strictEqual(out[0].hasLocalEdition, true);
assert.strictEqual(out[1].title, 'T');                 // editions に無い言語はそのまま
assert.ok(!out[1].hasLocalEdition);
// url が空・title も空なら何も変えない
out = T.applyEditions([base], { en: { title: '', url: '' } });
assert.ok(!out[0].hasLocalEdition);

// 検査
assert.deepStrictEqual(T.validateTranslations([base]).errors, []);
assert.ok(T.validateTranslations([{ ...base, locale: 'fr' }]).errors.length);
assert.ok(T.validateTranslations([{ ...base, title: '' }]).errors.length);
assert.ok(T.validateTranslations([base, base]).errors.length);           // 重複
assert.ok(T.validateTranslations([{ ...base, localStoreURL: 'http://x' }]).errors.length);

// microCMS へ送る形
const item = T.toMicrocmsItems([base])[0];
assert.strictEqual(item.fieldId, 'translation');
assert.deepStrictEqual(item.locale, ['en']);
assert.strictEqual(item.hasLocalEdition, false);
assert.strictEqual(T.localeOf({ locale: ['ko'] }), 'ko');

// translations/*.json はすべて検査を通り、4言語そろっていること
const dir = path.join(__dirname, '..', 'translations');
let n = 0;
for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.json')) : []) {
  const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  assert.strictEqual(j.slug, f.replace(/\.json$/, ''), `${f}: slug とファイル名が違う`);
  const r = T.validateTranslations(j.translations);
  assert.deepStrictEqual(r.errors, [], `${f}: ${r.errors.join(' / ')}`);
  assert.deepStrictEqual(j.translations.map((t) => t.locale).sort(), [...T.TRANSLATION_LOCALES].sort(), `${f}: 4言語そろっていない`);
  n++;
}
console.log(`OK translations（translations/*.json ${n} 件）`);
