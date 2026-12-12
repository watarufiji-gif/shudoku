/**
 * generate-pages.js
 * microCMSから全記事を取得し、各書評ページ・archive.html・sitemap.xml を言語ごとに生成する。
 * netlify.toml の build.command から呼ばれる。
 *
 * 多言語化（i18n）:
 *   - 言語は scripts/lib/i18n.js の LOCALES（ja は /、en は /en/、zh-Hant は /zh-tw/、zh-Hans は /zh-cn/、ko は /ko/）
 *   - 固定ページ（index / about / welcome / privacy）は templates/*.html を、文言 i18n/<locale>.json で埋めて出力する。
 *     ※ ルート直下の index.html などは「生成物」。直接編集せず、templates/ と i18n/ を編集する。
 *   - 書評ページは、その言語の翻訳（microCMS の translations）がある記事だけ生成する。
 *   - 翻訳が 1 冊も無い言語は「準備中」：ページは出すが noindex にし、sitemap・hreflang には入れない。
 *
 * テスト用の環境変数（本番では使わない）:
 *   I18N_BOOKS_FILE … microCMS を叩かず、この JSON（記事の配列）を使う
 *   OUT_DIR         … 出力先（既定: リポジトリのルート）
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { esc, escWithWbr } = require('./lib/text-wrap');
const I18N = require('./lib/i18n');
const { LOCALES, DEFAULT_LOCALE, localeInfo, t } = I18N;

const SERVICE_DOMAIN      = process.env.MICROCMS_SERVICE_DOMAIN || 'shudoku';
const API_KEY             = process.env.MICROCMS_API_KEY;
const SITE_URL            = (process.env.SITE_URL || 'https://syudoku.com').replace(/\/$/, '');
const MICROCMS_ENDPOINT   = process.env.MICROCMS_ENDPOINT || 'books';
const ROOT           = path.join(__dirname, '..');
const OUT_ROOT       = process.env.OUT_DIR ? path.resolve(process.env.OUT_DIR) : ROOT;

const STATIC_PAGES = [
  { key: 'home',    file: '',             changefreq: 'weekly',  priority: '1.0' },
  { key: 'archive', file: 'archive.html', changefreq: 'weekly',  priority: '0.8' },
  { key: 'about',   file: 'about.html',   changefreq: 'monthly', priority: '0.5' },
  { key: 'privacy', file: 'privacy.html', changefreq: 'yearly',  priority: '0.3' },
];

// ── エントリポイント ─────────────────────────────────────────────────────────

async function main() {
  let books;
  if (process.env.I18N_BOOKS_FILE) {
    books = JSON.parse(fs.readFileSync(process.env.I18N_BOOKS_FILE, 'utf8'));
    console.log(`[generate-pages] ${process.env.I18N_BOOKS_FILE} から ${books.length}件（テスト用）`);
  } else {
    if (!API_KEY) {
      console.warn('[generate-pages] MICROCMS_API_KEY が未設定です。スキップします。');
      process.exit(0);
    }
    console.log('[generate-pages] microCMSから記事を取得中...');
    try {
      books = await fetchAllBooks();
    } catch (err) {
      console.error('[generate-pages] microCMS fetch 失敗:', err.message);
      process.exit(1);
    }
    console.log(`[generate-pages] ${books.length}件取得`);
  }

  // 各書籍の表紙URLを事前解決（coverImage → ASIN → Google Books の順）。言語が増えても解決は1回だけ。
  console.log('[generate-pages] 表紙URLを解決中...');
  for (const book of books) {
    book._slug = book.slug || slugify(book.title || 'book');
    book._resolvedCoverUrl = process.env.I18N_BOOKS_FILE ? (book._resolvedCoverUrl || '') : await resolveCoverUrl(book);
    if (book._resolvedCoverUrl) {
      console.log(`  [cover] ${book.title || book._slug}: ${book._resolvedCoverUrl.slice(0, 60)}...`);
    } else if (!process.env.I18N_BOOKS_FILE) {
      console.warn(`  [cover] ${book.title || book._slug}: 表紙URLが解決できませんでした`);
    }
  }

  // 言語ごとの記事（ja は全件、他は翻訳がある記事だけ）
  const byLocale = {};
  for (const l of LOCALES) byLocale[l.code] = booksForLocale(books, l.code);
  const ctx = { books, byLocale };

  for (const l of LOCALES) {
    console.log(`[generate-pages] ${l.code}: 書評 ${byLocale[l.code].length}件${isActive(ctx, l.code) ? '' : '（翻訳なし＝準備中・noindex）'}`);
  }

  const written = [];
  const write = (relPath, content) => {
    const full = path.join(OUT_ROOT, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    written.push(relPath);
    console.log(`  → ${relPath}`);
  };

  for (const l of LOCALES) {
    const code = l.code;
    const dir = l.prefix.replace(/^\//, '');
    const rel = (file) => (dir ? `${dir}/${file}` : file);

    // 各書評ページ
    for (const book of byLocale[code]) {
      write(rel(`${book._slug}.html`), bookPageHtml(ctx, code, book));
    }
    // 一覧
    write(rel('archive.html'), archiveHtml(ctx, code));
    // 固定ページ（テンプレート）
    write(rel('index.html'), renderStaticPage(ctx, code, 'index', 'home'));
    write(rel('about.html'), renderStaticPage(ctx, code, 'about', 'about'));
    write(rel('privacy.html'), renderStaticPage(ctx, code, 'privacy', 'privacy'));
    write(rel('welcome.html'), renderStaticPage(ctx, code, 'welcome', 'welcome'));
  }

  write('sitemap.xml', sitemapXml(ctx));
  write('robots.txt', robotsTxt());

  // APIキーが生成物に混入していないかチェック（ビルド失敗でデプロイを止める）
  checkApiKeyLeak(written);

  console.log('[generate-pages] 完了');
}

// ── microCMS フェッチ ────────────────────────────────────────────────────────

async function fetchAllBooks() {
  const limit  = 100;
  let offset   = 0;
  let all      = [];

  while (true) {
    const url = `https://${SERVICE_DOMAIN}.microcms.io/api/v1/${MICROCMS_ENDPOINT}`
      + `?limit=${limit}&offset=${offset}&orders=-publishedAt`;
    const res  = await fetch(url, { headers: { 'X-MICROCMS-API-KEY': API_KEY } });

    // エンドポイントが未作成またはコンテンツ0件の場合は空で続行
    if (res.status === 404) {
      console.warn(`[generate-pages] microCMS エンドポイント "${MICROCMS_ENDPOINT}" が見つかりません（404）。記事なしで続行します。`);
      return [];
    }
    if (!res.ok) throw new Error(`microCMS ${res.status}: ${await res.text()}`);

    const json = await res.json();
    all = all.concat(json.contents || []);
    if (offset + limit >= (json.totalCount || 0)) break;
    offset += limit;
  }

  return all;
}

// ── 言語ごとの記事 ───────────────────────────────────────────────────────────

/**
 * microCMS の繰り返しフィールド translations（カスタムフィールド translation）から、
 * その言語の翻訳を探す。locale はセレクト項目なので配列で返ることがある。
 * タイトルと本文が空のものは「翻訳なし」とみなす（中身の薄いページを作らない）。
 */
function translationFor(book, code) {
  const list = Array.isArray(book.translations) ? book.translations : [];
  for (const tr of list) {
    const loc = Array.isArray(tr.locale) ? tr.locale[0] : tr.locale;
    if (loc === code && String(tr.title || '').trim() && String(tr.description || '').trim()) return tr;
  }
  return null;
}

function booksForLocale(books, code) {
  if (code === DEFAULT_LOCALE) return books;
  const out = [];
  for (const book of books) {
    const tr = translationFor(book, code);
    if (!tr) continue;
    out.push({
      ...book,
      title:       tr.title,
      author:      tr.author || book.author,
      quote:       tr.quote || '',
      description: tr.description,
      conclusion:  tr.conclusion || '',
      _translated: true,
    });
  }
  return out;
}

/** 翻訳が 1 冊でもある言語（ja は常に有効）＝ 検索に出してよい言語 */
function isActive(ctx, code) {
  return code === DEFAULT_LOCALE || ctx.byLocale[code].length > 0;
}

function hasBook(ctx, code, slug) {
  return ctx.byLocale[code].some(b => b._slug === slug);
}

// ── URL・hreflang・言語切替 ──────────────────────────────────────────────────

/** pageKey: 'home' | 'archive' | 'about' | 'privacy' | 'welcome' | 'book:<slug>' */
function pageFile(pageKey) {
  if (pageKey === 'home') return '';
  if (pageKey === 'archive') return 'archive.html';
  if (pageKey === 'about') return 'about.html';
  if (pageKey === 'privacy') return 'privacy.html';
  if (pageKey === 'welcome') return 'welcome.html';
  if (pageKey.startsWith('book:')) return `${pageKey.slice(5)}.html`;
  throw new Error(`未知の pageKey: ${pageKey}`);
}

function pageUrlPath(code, pageKey) { return I18N.pagePath(code, pageFile(pageKey)); }

/** その言語に、そのページが存在するか */
function pageExists(ctx, code, pageKey) {
  if (pageKey.startsWith('book:')) return hasBook(ctx, code, pageKey.slice(5));
  return true;
}

/** 検索エンジン向け（hreflang）に出す言語。有効な言語で、そのページがあるものだけ。welcome は出さない */
function alternatesFor(ctx, pageKey) {
  if (pageKey === 'welcome') return [];
  return LOCALES.filter(l => isActive(ctx, l.code) && pageExists(ctx, l.code, pageKey));
}

function headI18n(ctx, code, pageKey, extra) {
  const self = `${SITE_URL}${pageUrlPath(code, pageKey)}`;
  const lines = [];
  const noindex = pageKey === 'welcome' || !isActive(ctx, code);
  if (pageKey === 'welcome') lines.push('<meta name="robots" content="noindex">');
  else if (noindex) lines.push('<meta name="robots" content="noindex">');
  if (pageKey !== 'welcome') lines.push(`<link rel="canonical" href="${self}">`);
  const alts = noindex ? [] : alternatesFor(ctx, pageKey);
  if (alts.length > 1) {
    for (const l of alts) lines.push(`<link rel="alternate" hreflang="${l.htmlLang}" href="${SITE_URL}${pageUrlPath(l.code, pageKey)}">`);
    lines.push(`<link rel="alternate" hreflang="x-default" href="${SITE_URL}${pageUrlPath(DEFAULT_LOCALE, pageKey)}">`);
  }
  lines.push(`<meta property="og:locale" content="${localeInfo(code).ogLocale}">`);
  if (alts.length > 1) {
    for (const l of alts) if (l.code !== code) lines.push(`<meta property="og:locale:alternate" content="${l.ogLocale}">`);
  }
  lines.push(`<meta property="og:url" content="${self}">`);
  if (extra) lines.push(extra);
  return lines.join('\n    ');
}

const GLOBE_SVG = '<svg class="lang-switch__icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.6 2.6 4 5.7 4 9s-1.4 6.4-4 9c-2.6-2.6-4-5.7-4-9s1.4-6.4 4-9z"/></svg>';

/**
 * 言語切替メニュー。今見ているページの同じ記事へ移動し、その言語に翻訳が無い記事はその言語のトップへ移動する。
 * リンクはビルド時に決めるので JS が無くても使える（JS は開閉だけ）。
 */
function languageSwitcherHtml(ctx, code, pageKey) {
  const cur = localeInfo(code);
  const items = LOCALES.map(l => {
    const key = pageExists(ctx, l.code, pageKey) ? pageKey : 'home';
    const href = pageUrlPath(l.code, key);
    const current = l.code === code ? ' aria-current="true"' : '';
    return `<li><a href="${href}" lang="${l.htmlLang}" hreflang="${l.htmlLang}" data-locale="${l.code}"${current}>${esc(l.name)}</a></li>`;
  }).join('');
  return `<div class="lang-switch" id="lang-switch">`
    + `<button type="button" class="lang-switch__btn" id="lang-switch-btn" aria-haspopup="true" aria-expanded="false" aria-controls="lang-switch-menu" aria-label="${esc(t(code, 'lang.label'))}: ${esc(cur.name)}">`
    + `${GLOBE_SVG}<span class="lang-switch__name">${esc(cur.name)}</span></button>`
    + `<ul class="lang-switch__menu" id="lang-switch-menu" hidden>${items}</ul></div>`;
}

// ブラウザ側（i18n-ui.js）が読む文言と、ja ページ用の「Read in English?」バナーの行き先
const CLIENT_KEYS = [
  'week.label', 'week.remaining', 'week.last', 'date.range', 'alt.thisWeek', 'book.untitled', 'book.noAuthor',
  'newsletter.sending', 'newsletter.invalidEmail', 'newsletter.success', 'newsletter.error', 'newsletter.network', 'newsletter.button',
  'reader.cta', 'reader.buy', 'reader.swipe', 'nav.menuOpen', 'nav.menuClose', 'archive.count',
];

function i18nScripts(ctx, code, pageKey) {
  const data = { locale: code, lang: localeInfo(code).htmlLang, strings: {} };
  for (const k of CLIENT_KEYS) data.strings[k] = t(code, k);
  if (code === DEFAULT_LOCALE) {
    // 初回訪問で navigator.language が ja 以外のときだけ出す案内バナー（言語の自動リダイレクトはしない）
    const targets = {};
    for (const l of alternatesFor(ctx, pageKey)) {
      if (l.code === DEFAULT_LOCALE) continue;
      targets[l.code] = { href: pageUrlPath(l.code, pageKey), question: l.bannerQ, go: l.bannerGo, close: l.bannerClose };
    }
    data.banner = targets;
  }
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<script type="application/json" id="i18n-data">${json}</script>\n    <script src="/i18n-ui.js"></script>`;
}

// ── 固定ページ（templates/*.html） ───────────────────────────────────────────

function renderStaticPage(ctx, code, templateName, pageKey) {
  const template = fs.readFileSync(path.join(ROOT, 'templates', `${templateName}.html`), 'utf8');
  const l = localeInfo(code);
  const isJa = code === DEFAULT_LOCALE;
  const vars = {
    lang:          l.htmlLang,
    home:          I18N.pagePath(code, ''),
    p_about:       I18N.pagePath(code, 'about.html'),
    p_archive:     I18N.pagePath(code, 'archive.html'),
    p_privacy:     I18N.pagePath(code, 'privacy.html'),
    head_i18n:     headI18n(ctx, code, pageKey),
    switcher:      languageSwitcherHtml(ctx, code, pageKey),
    i18n_scripts:  i18nScripts(ctx, code, pageKey),
    policy_lang:   isJa ? '' : ' lang="ja"',
    privacy_notice: isJa ? '' : `<p class="policy-notice">${t(code, 'privacy.notice')}</p>\n            `,
    coming_soon:   '',
    week_number:   '',
    year_remaining: '',
  };

  if (templateName === 'index') {
    const badges = computeHomeWeekBadges(ctx.books, code);
    vars.week_number = badges.weekLabel;
    vars.year_remaining = badges.remainingLabel;
    if (ctx.byLocale[code].length === 0 && t(code, 'index.comingSoon')) {
      vars.coming_soon = `<p class="coming-soon">${t(code, 'index.comingSoon')}</p>`;
    }
  }

  let html = I18N.render(template, code, vars);

  if (templateName === 'index') {
    html = html.replace('<!--BOOKS_DATA-->', booksDataTag(ctx.byLocale[code], code));
    // 翻訳が 1 冊も無い言語は「第N週」の週バッジを出さない（本が無いのに週の数字だけ出ると不自然なため）
    if (ctx.byLocale[code].length === 0) {
      html = html.replace(/<div class="week-badge">[\s\S]*?<\/div>/, '');
    }
  }
  // 日本語の HTML コメントは、他言語のページに残さない
  if (!isJa) html = html.replace(/<!--[\s\S]*?-->/g, '');
  return html;
}

// ── 書評ページテンプレート ───────────────────────────────────────────────────

function wbr(code, str) { return code === DEFAULT_LOCALE ? escWithWbr(str) : esc(str); }

function bookPageHtml(ctx, code, book) {
  const L = (k, v) => t(code, k, v);
  const l = localeInfo(code);
  const slug        = book._slug;
  const title       = book.title       || '';
  const author      = book.author      || '';
  const publisher   = book.publisher   || '';
  const category    = I18N.categoryLabel(code, book.category || '');
  const conclusion  = book.conclusion  || '';
  const quote       = book.quote       || '';
  const description = book.description || '';
  const weekLabel   = book.weekLabel   || weekLabelFromDate(code, book.publishedAt || book.createdAt);
  const weekDate    = book.weekDate    || '';
  const resolvedCoverUrl = book._resolvedCoverUrl || '';
  const amazonUrl   = book.AmazonURL   || '';

  const pageKey       = `book:${slug}`;
  const canonicalUrl  = `${SITE_URL}${pageUrlPath(code, pageKey)}`;
  const metaDesc      = conclusion
    ? conclusion.slice(0, 120)
    : (description.split('\n')[0] || '').slice(0, 120);
  const ogImage       = resolvedCoverUrl || `${SITE_URL}/assets/shudoku-logo.png`;
  const descParagraphs = description.split('\n').filter(p => p.trim())
    .map(p => `<p>${wbr(code, p)}</p>`).join('\n              ');
  const pageTitle     = L('book.metaTitle', { title });
  const home          = I18N.pagePath(code, '');
  const archivePath   = I18N.pagePath(code, 'archive.html');

  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Book',
        'name': title,
        'author': { '@type': 'Person', 'name': author },
        ...(code !== DEFAULT_LOCALE ? { 'inLanguage': l.htmlLang } : {}),
        ...(resolvedCoverUrl ? { 'image': resolvedCoverUrl } : {}),
        ...(amazonUrl  ? { 'url':   amazonUrl }  : {}),
        ...(category   ? { 'genre': category }   : {}),
      },
      {
        '@type': 'Review',
        'itemReviewed': {
          '@type': 'Book',
          'name': title,
          'author': { '@type': 'Person', 'name': author },
        },
        'author':    { '@type': 'Organization', 'name': '週読', 'url': SITE_URL },
        'publisher': { '@type': 'Organization', 'name': '週読', 'url': SITE_URL },
        'reviewBody': description,
        ...(code !== DEFAULT_LOCALE ? { 'inLanguage': l.htmlLang } : {}),
        ...(conclusion ? { 'description': conclusion } : {}),
        'url': canonicalUrl,
      },
    ],
  }, null, 2);

  const readerData = JSON.stringify({
    text: description,
    title,
    author,
    amazonUrl,
  }).replace(/<\//g, '<\\/');

  return `<!DOCTYPE html>
<html lang="${l.htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; script-src 'self' https://cdn.jsdelivr.net https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https:; connect-src 'self' https://*.supabase.co https://*.netlify.app https://www.google-analytics.com https://region1.google-analytics.com; form-action 'self'; upgrade-insecure-requests">
  <title>${esc(pageTitle)}</title>
  <link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png">
  <link rel="icon" type="image/png" sizes="48x48" href="/assets/favicon-48.png">
  <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png">
  <meta name="description" content="${esc(metaDesc)}">
  ${headI18n(ctx, code, pageKey)}
  <meta property="og:type"        content="article">
  <meta property="og:title"       content="${esc(pageTitle)}">
  <meta property="og:description" content="${esc(metaDesc)}">
  <meta property="og:image"       content="${esc(ogImage)}">
  <meta property="og:site_name"   content="週読">
  <meta name="twitter:card"       content="summary_large_image">
  <script type="application/ld+json">
${jsonLd}
  </script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif+JP:wght@300;400;500;600&family=Shippori+Mincho:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/style.css">
  <script src="/book-tilt.js" defer></script>
</head>
<body>
  <!-- ナビゲーション -->
  <nav class="nav">
    <div class="nav-container">
      <a href="${home}" class="nav-logo" aria-label="${esc(L('nav.logoLabel'))}">
        <img src="/assets/logo-mark.png" alt="" class="nav-logo-mark" aria-hidden="true">
        <span class="nav-logo-word">週読</span>
      </a>
      <div class="nav-links">
        <div id="nav-menu" class="nav-menu">
          <a href="${I18N.pagePath(code, 'about.html')}">${L('nav.about')}</a>
          <a href="${archivePath}">${L('nav.archive')}</a>
        </div>
        ${languageSwitcherHtml(ctx, code, pageKey)}
        <a href="${home}#subscribe" class="nav-cta">${L('nav.subscribe')}</a>
        <button id="nav-menu-toggle" class="nav-hamburger" aria-label="${esc(L('nav.menuOpen'))}" aria-expanded="false">
          <span></span><span></span><span></span>
        </button>
      </div>
    </div>
  </nav>

  <!-- 書評メイン -->
  <main class="hero" style="min-height:auto;padding-bottom:60px;">
    <div class="hero-container">

      <!-- 週バッジ -->
      <div class="week-badge">
        ${weekLabel ? `<span class="week-number" style="background:var(--color-text-secondary);">${esc(weekLabel)}</span>` : ''}
        ${weekDate  ? `<span class="week-remaining week-remaining-below">${esc(weekDate)}</span>` : ''}
      </div>

      <!-- 書籍情報 -->
      <div class="book-showcase">
        <!-- 表紙 -->
        <div class="book-visual">
          <div class="book-cover-wrapper">
            ${resolvedCoverUrl
              ? `<div class="book-tilt book-tilt--hero"><div class="book-tilt__inner"><img src="${esc(resolvedCoverUrl)}" alt="${esc(L('book.cover', { title }))}" class="book-cover${description ? ' is-reader-trigger' : ''}" width="300" height="450" fetchpriority="high"><span class="book-tilt__gloss" aria-hidden="true"></span></div></div>`
              : `<div class="book-cover" style="background:var(--color-bg-accent);display:flex;align-items:center;justify-content:center;"><span style="font-size:3rem;opacity:.3;">📖</span></div>`
            }
            ${description ? `<span class="book-open-hint" aria-hidden="true"><span class="hint-touch">${L('index.hintTouch')}</span><span class="hint-mouse">${L('index.hintMouse')}</span></span>` : ''}
            <div class="book-shadow"></div>
          </div>
        </div>

        <!-- テキスト情報（見出し部分：カテゴリ・タイトル・著者・引用） -->
        <div class="book-info">
          ${category ? `<p class="book-category">${esc(category)}</p>` : ''}
          <h1 class="book-title">${wbr(code, title)}</h1>
          <p class="book-author${publisher ? ' has-publisher' : ''}">${esc(author)}</p>
          ${publisher ? `<p class="book-publisher" lang="ja">${esc(publisher)}</p>` : ''}

          ${conclusion ? `
          <!-- この一冊で何が変わるか -->
          <div class="book-conclusion" style="margin:20px 0 24px;padding:16px 20px;background:var(--color-bg-warm);border-left:3px solid var(--color-gold);border-radius:0 6px 6px 0;">
            <p style="font-size:0.72rem;color:var(--color-text-muted);letter-spacing:.08em;margin:0 0 6px;text-transform:uppercase;">${L('book.conclusionLabel')}</p>
            <p style="font-size:1rem;font-weight:500;color:var(--color-text);line-height:1.7;margin:0;">${esc(conclusion)}</p>
          </div>` : ''}

          ${quote ? `
          <blockquote class="book-quote">
            <p>${wbr(code, quote)}</p>
          </blockquote>` : ''}
        </div>
      </div>

      <!-- 本文・CTAをグリッド外に出してページ中央配置 -->
      <div class="book-prose">
        <div class="book-description">
          ${descParagraphs}
        </div>

        ${amazonUrl ? `
        <div class="book-cta">
          <div class="cta-group">
            <a href="${esc(amazonUrl)}" target="_blank" rel="noopener noreferrer"
               class="btn btn-amazon"
               data-track-type="affiliate" data-platform="amazon" data-book-title="${esc(title)}">
              <span class="btn-text">${L('book.buy')}</span>
            </a>
          </div>
        </div>` : ''}

        <!-- 本文末の導線（購読 → 過去の本） -->
        <div class="book-after">
          <a href="#subscribe" class="book-after-subscribe"><span>${L('index.afterSubscribe1')}</span><span>${L('index.afterSubscribe2')}</span><span>${L('index.afterSubscribe3')}</span></a>
          <a href="${archivePath}" class="book-after-archive">${L('index.afterArchive')}</a>
        </div>
      </div>

      <!-- 戻るリンク -->
      <div style="text-align:center;margin-top:60px;">
        <a href="${archivePath}" style="color:var(--color-text-secondary);text-decoration:none;border-bottom:1px solid var(--color-border);">${L('book.back')}</a>
      </div>
    </div>
  </main>

  <!-- 購読導線（検索流入を購読者に変換） -->
  <section id="subscribe" style="background:var(--color-bg-warm);border-top:1px solid var(--color-border);padding:60px 20px;">
    <div style="max-width:540px;margin:0 auto;text-align:center;">
      <p style="font-family:var(--font-serif);font-size:1.2rem;margin-bottom:12px;color:var(--color-text);">${L('book.subscribeTitle')}</p>
      <p style="font-size:0.85rem;color:var(--color-text-secondary);margin-bottom:28px;line-height:1.8;">
        ${L('book.subscribeText')}
      </p>
      <form id="newsletter-form" data-source="search"
            style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-bottom:12px;">
        <input id="newsletter-email" type="email" placeholder="your@email.com" required
               style="padding:12px 16px;border:1px solid var(--color-border);border-radius:6px;background:var(--color-white);font-size:0.9rem;width:260px;max-width:100%;outline:none;">
        <button id="newsletter-submit" type="submit" class="btn btn-amazon" style="min-width:140px;border:0;">
          ${L('book.subscribeButton')}
        </button>
      </form>
      <p id="newsletter-status" class="newsletter-status" role="alert"></p>
    </div>
  </section>

  <!-- フッター -->
  <footer class="footer">
    <div class="footer-container">
      <div class="footer-brand">
        <span class="footer-logo">週読</span>
        <p class="footer-tagline">${L('footer.tagline')}</p>
      </div>
      <div class="footer-links">
        <a href="${I18N.pagePath(code, 'privacy.html')}">${L('footer.privacy')}</a>
        <a href="${I18N.pagePath(code, 'about.html')}">${L('footer.contact')}</a>
      </div>
      <p class="footer-copyright">© 2026 週読 All rights reserved.</p>
    </div>
  </footer>

  ${description ? `<!-- book reader overlay -->
  <div class="book-reader-overlay" id="book-reader-overlay" role="dialog" aria-modal="true" aria-label="${esc(L('reader.aria'))}">
    <button class="book-reader-close" id="book-reader-close" aria-label="${esc(L('reader.close'))}">✕</button>
    <div class="book-body">
      <div class="book-front-cover" id="book-cover" aria-hidden="true">
        <p class="book-front-title">${esc(title)}</p>
      </div>
      <div class="book-spread" id="book-spread">
        <div class="book-page book-page-right">
          <div id="book-page-right-text"></div>
        </div>
        <div class="book-gutter" aria-hidden="true"></div>
        <div class="book-page book-page-left">
          <div id="book-page-left-text"></div>
        </div>
      </div>
      <div class="book-nav-bar">
        <button class="book-nav-btn" id="book-nav-next" aria-label="${esc(L('reader.nextAria'))}">${L('reader.nextLabel')}</button>
        <span class="book-spread-indicator" id="book-spread-indicator"></span>
        <button class="book-nav-btn" id="book-nav-prev" aria-label="${esc(L('reader.prevAria'))}">${L('reader.prevLabel')}</button>
      </div>
    </div>
  </div>
  <script type="application/json" id="book-reader-data">${readerData}</script>
  <script src="/book-reader.js"></script>` : ''}
  ${i18nScripts(ctx, code, pageKey)}
  <script src="/analytics-config.js"></script>
  <script src="/ga4.js"></script>
  <script src="/newsletter.js"></script>
  <script src="/nav.js"></script>
</body>
</html>`;
}

// ── archive.html テンプレート ────────────────────────────────────────────────

function archiveHtml(ctx, code) {
  const L = (k, v) => t(code, k, v);
  const l = localeInfo(code);
  const books = ctx.byLocale[code];
  const home = I18N.pagePath(code, '');
  const archivePath = I18N.pagePath(code, 'archive.html');
  const catLabel = (b) => I18N.categoryLabel(code, b.category || '');
  const categories = [...new Set(books.map(catLabel).filter(Boolean))].sort();

  const filterBtns = [
    `<button class="archive-filter-btn active" data-category="all">${L('archive.all')}</button>`,
    ...categories.map(cat =>
      `<button class="archive-filter-btn" data-category="${esc(cat)}">${esc(cat)}</button>`
    ),
  ].join('\n        ');

  const cards = books.map(book => {
    const slug      = book._slug;
    const title     = book.title    || '';
    const author    = book.author   || '';
    const category  = catLabel(book);
    const weekLabel = book.weekLabel || weekLabelFromDate(code, book.publishedAt || book.createdAt);
    const coverUrl  = book._resolvedCoverUrl || '';
    const conclusion = book.conclusion || '';

    return `<a href="${I18N.pagePath(code, esc(slug) + '.html')}" class="archive-card" data-category="${esc(category)}"
          style="display:block;text-decoration:none;color:inherit;background:var(--color-white);border:1px solid var(--color-border);border-radius:8px;overflow:hidden;transition:box-shadow .2s;">
          <div style="display:flex;gap:16px;padding:16px;">
            <div style="flex-shrink:0;">
              ${coverUrl
                ? `<div class="book-tilt book-tilt--card"><div class="book-tilt__inner"><img src="${esc(coverUrl)}" alt="${esc(L('book.cover', { title }))}" width="64" height="92" loading="lazy"><span class="book-tilt__gloss" aria-hidden="true"></span></div></div>`
                : `<div style="width:64px;height:92px;background:var(--color-bg-accent);border-radius:3px;display:flex;align-items:center;justify-content:center;"><span style="font-size:1.5rem;opacity:.3;">📖</span></div>`
              }
            </div>
            <div style="flex:1;min-width:0;">
              ${category  ? `<p style="font-size:0.72rem;color:var(--color-text-muted);letter-spacing:.06em;margin:0 0 4px;">${esc(category)}</p>` : ''}
              <h3 style="font-size:0.95rem;font-weight:500;margin:0 0 4px;color:var(--color-text);line-height:1.4;">${esc(title)}</h3>
              <p  style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 6px;">${esc(author)}</p>
              ${conclusion ? `<p style="font-size:0.78rem;color:var(--color-text-secondary);line-height:1.5;margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">${esc(conclusion)}</p>` : ''}
            </div>
            ${weekLabel ? `<div style="flex-shrink:0;align-self:flex-start;"><span style="font-size:0.7rem;color:var(--color-text-muted);white-space:nowrap;">${esc(weekLabel)}</span></div>` : ''}
          </div>
        </a>`;
  }).join('\n        ');

  const emptyMsg = books.length === 0
    ? `<p style="grid-column:1/-1;text-align:center;color:var(--color-text-secondary);padding:40px 0;">
        ${L('archive.noneYet')}
      </p>`
    : '';

  return `<!DOCTYPE html>
<html lang="${l.htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; script-src 'self' https://cdn.jsdelivr.net https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https:; connect-src 'self' https://*.supabase.co https://*.netlify.app https://www.google-analytics.com https://region1.google-analytics.com; form-action 'self'; upgrade-insecure-requests">
  <title>${esc(L('archive.pageTitle'))}</title>
  <link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png">
  <link rel="icon" type="image/png" sizes="48x48" href="/assets/favicon-48.png">
  <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png">
  <meta name="description" content="${esc(L('archive.pageDescription'))}">
  ${headI18n(ctx, code, 'archive')}
  <meta property="og:type"        content="website">
  <meta property="og:title"       content="${esc(L('archive.pageTitle'))}">
  <meta property="og:description" content="${esc(L('archive.ogDescription'))}">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif+JP:wght@300;400;500;600&family=Shippori+Mincho:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/style.css">
  <script src="/book-tilt.js" defer></script>
  <style>
    .archive-filter-btn {
      padding: 7px 18px;
      border: 1px solid var(--color-border);
      border-radius: 20px;
      background: var(--color-white);
      color: var(--color-text-secondary);
      font-size: 0.82rem;
      cursor: pointer;
      transition: all .15s;
    }
    .archive-filter-btn:hover,
    .archive-filter-btn.active {
      background: var(--color-text);
      color: var(--color-white);
      border-color: var(--color-text);
    }
    .archive-card:hover {
      box-shadow: 0 4px 16px rgba(0,0,0,.1);
    }
  </style>
</head>
<body>
  <!-- ナビゲーション -->
  <nav class="nav">
    <div class="nav-container">
      <a href="${home}" class="nav-logo" aria-label="${esc(L('nav.logoLabel'))}">
        <img src="/assets/logo-mark.png" alt="" class="nav-logo-mark" aria-hidden="true">
        <span class="nav-logo-word">週読</span>
      </a>
      <div class="nav-links">
        <div id="nav-menu" class="nav-menu">
          <a href="${I18N.pagePath(code, 'about.html')}">${L('nav.about')}</a>
          <a href="${archivePath}" aria-current="page">${L('nav.archive')}</a>
        </div>
        ${languageSwitcherHtml(ctx, code, 'archive')}
        <a href="${home}#subscribe" class="nav-cta">${L('nav.subscribe')}</a>
        <button id="nav-menu-toggle" class="nav-hamburger" aria-label="${esc(L('nav.menuOpen'))}" aria-expanded="false">
          <span></span><span></span><span></span>
        </button>
      </div>
    </div>
  </nav>

  <!-- ヘッダー -->
  <header style="padding:calc(var(--nav-h) + var(--space-2xl)) 20px 40px;text-align:center;background:var(--color-bg);">
    <h1 style="font-family:var(--font-serif);font-size:2rem;margin-bottom:12px;">${L('archive.title')}</h1>
    <p style="color:var(--color-text-secondary);margin-bottom:0;">
      ${L('archive.intro')}
      <span id="archive-count" style="margin-left:6px;font-weight:500;">${L('archive.count', { n: books.length })}</span>
    </p>
  </header>

  <!-- ジャンルフィルター -->
  ${categories.length > 0 ? `
  <div style="padding:0 20px 32px;text-align:center;">
    <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;max-width:720px;margin:0 auto;">
      ${filterBtns}
    </div>
  </div>` : ''}

  <!-- 一覧グリッド -->
  <section style="padding:0 20px 80px;">
    <div class="archive-container">
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr));gap:12px;" id="archive-grid">
        ${cards || emptyMsg}
      </div>
    </div>
  </section>

  <!-- フッター -->
  <footer class="footer">
    <div class="footer-container">
      <div class="footer-brand">
        <span class="footer-logo">週読</span>
        <p class="footer-tagline">${L('footer.tagline')}</p>
      </div>
      <div class="footer-links">
        <a href="${I18N.pagePath(code, 'privacy.html')}">${L('footer.privacy')}</a>
        <a href="${I18N.pagePath(code, 'about.html')}">${L('footer.contact')}</a>
      </div>
      <p class="footer-copyright">© 2026 週読 All rights reserved.</p>
    </div>
  </footer>

  ${i18nScripts(ctx, code, 'archive')}
  <script src="/analytics-config.js"></script>
  <script src="/ga4.js"></script>
  <script src="/archive-filter.js"></script>
  <script src="/nav.js"></script>
</body>
</html>`;
}

// ── sitemap.xml（全言語のURL＋xhtml:link alternate） ─────────────────────────

function sitemapXml(ctx) {
  const today = new Date().toISOString().slice(0, 10);

  function urlEntry(pageKey, code, lastmod, changefreq, priority) {
    const alts = alternatesFor(ctx, pageKey);
    const links = alts.length > 1
      ? alts.map(l => `\n    <xhtml:link rel="alternate" hreflang="${l.htmlLang}" href="${SITE_URL}${pageUrlPath(l.code, pageKey)}"/>`).join('')
        + `\n    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}${pageUrlPath(DEFAULT_LOCALE, pageKey)}"/>`
      : '';
    return `  <url>
    <loc>${SITE_URL}${pageUrlPath(code, pageKey)}</loc>${links}
    <lastmod>${lastmod}</lastmod>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>
  </url>`;
  }

  const entries = [];
  for (const l of LOCALES) {
    if (!isActive(ctx, l.code)) continue; // 翻訳が無い言語は、検索に出さない
    for (const p of STATIC_PAGES) {
      entries.push(urlEntry(p.key, l.code, today, p.changefreq, p.priority));
    }
  }
  for (const l of LOCALES) {
    if (!isActive(ctx, l.code)) continue;
    for (const book of ctx.byLocale[l.code]) {
      const lastmod = (book.updatedAt || book.publishedAt || today).slice(0, 10);
      entries.push(urlEntry(`book:${book._slug}`, l.code, lastmod, 'monthly', '0.8'));
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries.join('\n')}
</urlset>`;
}

// ── robots.txt ────────────────────────────────────────────────────────────────

function robotsTxt() {
  return `User-agent: *
Allow: /
Disallow: /admin.html
Disallow: /.netlify/

Sitemap: ${SITE_URL}/sitemap.xml
`;
}

// ── ユーティリティ ────────────────────────────────────────────────────────────

// esc() / escWithWbr() は scripts/lib/text-wrap.js に共通化済み（先頭でrequire）。escWithWbr（budoux）は日本語ページだけで使う。

// 表紙URLを3段階で解決: coverImage → Amazon ASIN → Google Books API
async function resolveCoverUrl(book) {
  // 1. microCMS の coverImage フィールド
  const direct = book.coverImage?.url || '';
  if (direct) return direct;

  // 2. AmazonURL から ASIN を抽出して Amazon 画像 URL を構築
  const asin = extractAsinFromUrl(book.AmazonURL || '');
  if (asin) return `https://m.media-amazon.com/images/P/${asin}.01.LZZZZZZZ.jpg`;

  // 3. Google Books API（タイトル＋著者で検索）
  const title  = book.title  || '';
  const author = book.author || '';
  if (!title) return '';
  try {
    const q   = encodeURIComponent(`${title} ${author}`.trim());
    const res = await fetch(`https://www.googleapis.com/books/v1/volumes?q=${q}&maxResults=1`);
    if (!res.ok) return '';
    const data = await res.json();
    const info = data?.items?.[0]?.volumeInfo;
    const img  = info?.imageLinks?.thumbnail || info?.imageLinks?.smallThumbnail || '';
    return img.replace(/^http:\/\//i, 'https://');
  } catch (_) {
    return '';
  }
}

// AmazonURL から ASIN を抽出（10桁英数字）
function extractAsinFromUrl(url) {
  if (!url) return '';
  const str = String(url);
  const patterns = [
    /\/dp\/([A-Z0-9]{10})(?:[/?]|$)/i,
    /\/gp\/product\/([A-Z0-9]{10})(?:[/?]|$)/i,
    /\/gp\/aw\/d\/([A-Z0-9]{10})(?:[/?]|$)/i,
    /\/exec\/obidos\/ASIN\/([A-Z0-9]{10})(?:[/?]|$)/i,
  ];
  for (const pattern of patterns) {
    const m = str.match(pattern);
    if (m && m[1]) return m[1].toUpperCase();
  }
  return '';
}

function slugify(str) {
  return String(str)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'book';
}

// publishedAt (ISO文字列) → 週番号（JST基準、script.jsと同一アルゴリズム）。空なら 0
function weekNumberFromDate(isoDate) {
  if (!isoDate) return 0;
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return 0;
  const dayMs = 24 * 60 * 60 * 1000;
  const jstMs = date.getTime() + 9 * 60 * 60 * 1000;
  const jst   = new Date(jstMs);
  const jstDate = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()));
  const year  = jstDate.getUTCFullYear();
  const firstSaturday = new Date(Date.UTC(year, 0, 1));
  const offsetToSaturday = (6 - firstSaturday.getUTCDay() + 7) % 7;
  firstSaturday.setUTCDate(firstSaturday.getUTCDate() + offsetToSaturday);
  const diffMs = jstDate.getTime() - firstSaturday.getTime();
  return diffMs < 0 ? 1 : Math.floor(diffMs / (7 * dayMs)) + 1;
}

// 「第N週」/「Week N」ラベル
function weekLabelFromDate(code, isoDate) {
  const n = weekNumberFromDate(isoDate);
  return n ? I18N.weekLabel(code, n) : '';
}

function getWeekStartSaturdayJst(date) {
  const dayMs = 24 * 60 * 60 * 1000;
  const jstMs = date.getTime() + 9 * 60 * 60 * 1000;
  const jst = new Date(jstMs);
  const jstDateOnly = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()));
  const dayOfWeek = jstDateOnly.getUTCDay();
  const daysFromSaturday = (dayOfWeek + 1) % 7;
  return new Date(jstDateOnly.getTime() - daysFromSaturday * dayMs);
}

function weekNumberForSaturdayAnchor(anchor) {
  const dayMs = 24 * 60 * 60 * 1000;
  const year = anchor.getUTCFullYear();
  const firstSaturday = new Date(Date.UTC(year, 0, 1));
  const offsetToSaturday = (6 - firstSaturday.getUTCDay() + 7) % 7;
  firstSaturday.setUTCDate(firstSaturday.getUTCDate() + offsetToSaturday);
  const diffMs = anchor.getTime() - firstSaturday.getTime();
  const week = diffMs < 0 ? 1 : Math.floor(diffMs / (7 * dayMs)) + 1;
  return { week, year };
}

function totalWeeksInYear(year) {
  return weekNumberForSaturdayAnchor(new Date(Date.UTC(year, 11, 31))).week;
}

// 「第N週」と「今年あとN週」は同じNから導出する（週の変わり目でのバッジ食い違いを防ぐ）。
// 週は日本語の最新の本で決める（どの言語でも同じ週）。
function computeHomeWeekBadges(books, code) {
  const latest = books[0];
  const baseDate = latest && latest.publishedAt ? new Date(latest.publishedAt) : new Date();
  const anchor = getWeekStartSaturdayJst(Number.isNaN(baseDate.getTime()) ? new Date() : baseDate);
  const { week, year } = weekNumberForSaturdayAnchor(anchor);
  const total = totalWeeksInYear(year);
  const remaining = total - week;
  return {
    weekLabel: t(code, 'week.label', { n: week }),
    remainingLabel: remaining > 0 ? t(code, 'week.remaining', { n: remaining }) : t(code, 'week.last'),
  };
}

// ── index.html への書籍JSON ──────────────────────────────────────────────────
// ビルド時に、その言語の書籍データを埋め込み、ブラウザからのmicroCMS直接アクセスをなくす。
function booksDataTag(books, code) {
  const payload = books.map(book => ({
    title:       book.title       || '',
    author:      book.author      || '',
    publisher:   book.publisher   || '',
    category:    I18N.categoryLabel(code, book.category || ''),
    quote:       book.quote       || '',
    description: book.description || '',
    AmazonURL:   book.AmazonURL   || '',
    slug:        book._slug,
    conclusion:  book.conclusion  || '',
    coverUrl:    book._resolvedCoverUrl || '',
    publishedAt: book.publishedAt || '',
    createdAt:   book.createdAt   || '',
    revisedAt:   book.revisedAt   || '',
    titleHtml:   wbr(code, book.title || ''),
    quoteHtml:   wbr(code, book.quote || ''),
    descriptionHtml: (book.description || '').split('\n').filter(p => p.trim())
      .map(p => `<p>${wbr(code, p)}</p>`).join(''),
  }));
  return `<script id="books-data" type="application/json">\n${JSON.stringify(payload)}\n</script>`;
}

// ── APIキー混入チェック ────────────────────────────────────────────────────────
// 生成した index.html（全言語）に MICROCMS_API_KEY が含まれていたらビルドを即座に失敗させる。
function checkApiKeyLeak(writtenFiles) {
  const apiKey = String(process.env.MICROCMS_API_KEY || '').trim();
  if (!apiKey || apiKey.length < 8) return;

  const targets = writtenFiles.filter(f => /(^|\/)index\.html$/.test(f));
  for (const rel of targets) {
    const content = fs.readFileSync(path.join(OUT_ROOT, rel), 'utf8');
    if (content.includes(apiKey)) {
      console.error(`[generate-pages] ⛔ APIキーが ${rel} に混入しています！ビルドを中止します。`);
      process.exit(1);
    }
  }
  console.log(`  ✓ index.html（${targets.length}言語）にAPIキーの混入なし`);
}

module.exports = {
  translationFor, booksForLocale, alternatesFor, headI18n, languageSwitcherHtml,
  bookPageHtml, archiveHtml, renderStaticPage, sitemapXml, isActive,
};

// 定数をすべて定義し終えてから実行する（const の初期化前に呼ぶと失敗するため、ファイルの末尾に置く）
if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}
