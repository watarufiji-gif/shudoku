#!/usr/bin/env node
'use strict';

/**
 * test-book-tilt.js — カバーの3D演出（book-tilt.js）の確認。Chromium / WebKit で、PC・スマホ・「視差効果を減らす」を試す。
 *
 *   先に generate-pages.js を実行して、詳細ページ・archive.html を新しいテンプレートで作り直しておく（生成物は git に載せない）。
 *   node scripts/test-book-tilt.js
 *
 * 外部の画像は、1つの絵に差し替えて読み込む（ネットワークに依存しない）。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium, webkit, devices } = require('playwright');

const ROOT = path.join(__dirname, '..');
const DETAIL = process.env.TILT_DETAIL || '/think-and-grow-rich.html';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEklEQVR4nGP4z8Dwn4GBgQEAFQsDAX3IvvMAAAAASUVORK5CYII=', 'base64');
// 表紙の代わりの画像（SVG）。縦横比・遅延・キャッシュは、テストごとに変える
const cover = { w: 300, h: 450, delay: 0 };
const svg = (w, h) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#8B7355"/><text x="12" y="${Math.round(h / 2)}" fill="#fff" font-size="${Math.max(12, Math.round(w / 8))}">COVER</text></svg>`);
const SHOTS = process.env.SHOTS_DIR || '';

async function routeCovers(page) {
  await page.route(/^https?:\/\/(?!localhost)/, async (route) => {
    const u = route.request().url();
    const t = route.request().resourceType();
    if (/\.(css|woff2?)/.test(u) || /fonts\.(googleapis|gstatic)/.test(u) || t === 'stylesheet' || t === 'font') return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    if (t === 'image') {
      if (cover.delay) await new Promise((r) => setTimeout(r, cover.delay));
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(cover.w, cover.h) });
    }
    return route.abort();
  });
}

const results = [];
const check = (name, cond, detail) => results.push({ name, ok: Boolean(cond), detail: detail || '' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/__cover.svg') { // キャッシュされる、ローカルの表紙（読み込み済みの場合の確認用）
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600, immutable' });
    return res.end(svg(cover.w, cover.h));
  }
  const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '').replace(/\.\./g, ''));
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
  const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' }[path.extname(file)] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
  let body = fs.readFileSync(file);
  // WebKit は localhost も https に格上げしてしまう（CSP の upgrade-insecure-requests）ため、テスト用の配信だけ外す
  if (path.extname(file) === '.html') {
    body = body.toString('utf8').replace(/;?\s*upgrade-insecure-requests/g, '');
    if (url.searchParams.has('localcover')) body = body.replace(/(<img[^>]*class="book-cover[^>]*\ssrc=")[^"]+"/, '$1/__cover.svg"').replace(/(<img\ssrc=")https:[^"]+("[^>]*class="book-cover)/, '$1/__cover.svg$2');
    body = Buffer.from(body);
  }
  res.end(body);
});

async function newPage(browser, opts, errors) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR|frame-ancestors/.test(m.text())) errors.push(m.text()); });
  await routeCovers(page);
  return { ctx, page };
}

const inner = (sel) => `${sel} .book-tilt__inner`;
async function tf(page, sel) {
  return page.$eval(sel, (el) => getComputedStyle(el).transform);
}
const isNone = (t) => !t || t === 'none' || /^matrix\(1, 0, 0, 1, 0, 0\)$/.test(t) || /^matrix3d\(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1\)$/.test(t);

async function pcSuite(browserType, name) {
  const browser = await browserType.launch();
  const errors = [];
  const { ctx, page } = await newPage(browser, { viewport: { width: 1280, height: 900 }, hasTouch: false }, errors);
  try {
    await page.goto(`http://localhost:${server.address().port}${DETAIL}`, { waitUntil: 'load' });
    await page.waitForSelector('.book-tilt.is-ready', { timeout: 8000 });
    const sel = '.book-tilt--hero';
    const innerSel = inner(sel);
    check(`[${name}/PC] 構造: 外枠 > 回る要素 > img と光沢。外枠に perspective 900px`, await page.$eval(sel, (el) => {
      const i = el.querySelector(':scope > .book-tilt__inner');
      return Boolean(i && i.querySelector(':scope > img') && i.querySelector(':scope > .book-tilt__gloss')) && getComputedStyle(el).perspective === '900px';
    }));
    check(`[${name}/PC] 画像の読み込み後に is-ready（フェードイン）。静止時は transform なし`, isNone(await tf(page, innerSel)));
    const box = await page.locator(sel).boundingBox();
    await page.mouse.move(box.x + box.width * 0.85, box.y + box.height * 0.2);
    await sleep(500);
    const moved = await tf(page, innerSel);
    check(`[${name}/PC] カーソルに追従して傾く（transform が付く・will-change あり）`, !isNone(moved) && (await page.$eval(innerSel, (e) => getComputedStyle(e).willChange)) === 'transform', moved);
    // 傾きの上限
    const m = moved.match(/matrix3d\(([^)]+)\)/);
    if (m) {
      const v = m[1].split(',').map(Number);
      const ry = Math.asin(Math.max(-1, Math.min(1, -v[2]))) * 180 / Math.PI; // m13 = sin(ry)
      check(`[${name}/PC] rotateY は ±8deg 以内`, Math.abs(ry) <= 8.5 && Math.abs(ry) > 1, String(ry));
    }
    await page.mouse.move(2, 2);
    await sleep(1100);
    check(`[${name}/PC] カーソルを離すと元に戻り、will-change が外れる`, isNone(await tf(page, innerSel)) && (await page.$eval(innerSel, (e) => getComputedStyle(e).willChange)) === 'auto');
    // 端でのチラつき：傾いた状態で、元の枠の端へ動かしても、外れない
    await page.mouse.move(box.x + 1, box.y + 1);
    await sleep(300);
    check(`[${name}/PC] 外枠の端でも追従が切れない（イベントは外枠で受ける）`, !isNone(await tf(page, innerSel)));
    await page.mouse.move(2, 2);
    await sleep(900);
    // キーボードフォーカス
    await page.focus('.book-cover.is-reader-trigger').catch(() => {});
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await sleep(700);
    const focused = await tf(page, innerSel);
    const fm = focused.match(/matrix3d\(([^)]+)\)/);
    let fry = null;
    if (fm) fry = Math.asin(-Number(fm[1].split(',')[2])) * 180 / Math.PI;
    check(`[${name}/PC] キーボードフォーカスで、固定の角度（rotateY 約 -6deg）に傾く`, fry !== null && Math.abs(fry + 6) < 1.2, String(fry));
    check(`[${name}/PC] フォーカスリングは、回らない外枠に付く`, await page.$eval(sel, (el) => getComputedStyle(el).outlineStyle !== 'none' && getComputedStyle(el).outlineWidth === '2px'));
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await sleep(900);
    // ページめくり：クリックで本が開き、演出は止まる
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(300);
    await page.click('.book-cover.is-reader-trigger');
    await page.waitForSelector('.book-reader-overlay.is-open', { timeout: 4000 });
    await sleep(1100);
    check(`[${name}/PC] ページめくり（表紙が開く）が今までどおり動き、カバーの演出は止まる`, (await page.$eval('.book-body', (e) => e.classList.contains('is-cover-open'))) && isNone(await tf(page, innerSel)));
    check(`[${name}/PC] 外枠の中の img にも transform がない（ページめくりと重ならない）`, isNone(await tf(page, '.book-tilt--hero img')));
    check(`[${name}/PC] 画面のエラー（コンソール・例外）が0件`, errors.length === 0, errors.join(' / '));
  } catch (err) {
    check(`[${name}/PC] 途中で止まった`, false, `${err.message}`.split('\n')[0]);
  }
  await ctx.close();
  await browser.close();
}

async function reduceSuite(browserType, name) {
  const browser = await browserType.launch();
  const errors = [];
  const { ctx, page } = await newPage(browser, { viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' }, errors);
  try {
    await page.goto(`http://localhost:${server.address().port}${DETAIL}`, { waitUntil: 'load' });
    await page.waitForSelector('.book-tilt.is-ready', { timeout: 8000 });
    const box = await page.locator('.book-tilt--hero').boundingBox();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.1);
    await sleep(600);
    check(`[${name}/視差効果を減らす] カーソルを乗せても回らない`, isNone(await tf(page, inner('.book-tilt--hero'))));
    check(`[${name}/視差効果を減らす] 画像は、フェードなしですぐ見える`, (await page.$eval(inner('.book-tilt--hero'), (e) => getComputedStyle(e).opacity)) === '1');
  } catch (err) {
    check(`[${name}/視差効果を減らす] 途中で止まった`, false, `${err.message}`.split('\n')[0]);
  }
  await ctx.close();
  const mobile = await browser.newContext({ ...devices['iPhone 13'], reducedMotion: 'reduce' });
  const mp = await mobile.newPage();
  await routeCovers(mp);
  try {
    await mp.goto(`http://localhost:${server.address().port}/archive.html`, { waitUntil: 'load' });
    await mp.waitForSelector('.book-tilt.is-ready', { timeout: 8000 });
    await mp.evaluate(() => window.scrollTo(0, 500));
    await sleep(500);
    const all = await mp.$$eval('.book-tilt__inner', (els) => els.map((e) => getComputedStyle(e).transform));
    check(`[${name}/視差効果を減らす/スマホ] スクロールしても回らない`, all.every(isNone), all.filter((t) => !isNone(t)).slice(0, 1).join());
  } catch (err) {
    check(`[${name}/視差効果を減らす/スマホ] 途中で止まった`, false, `${err.message}`.split('\n')[0]);
  }
  await mobile.close();
  await browser.close();
}

async function mobileSuite(browserType, name, device) {
  const browser = await browserType.launch();
  const errors = [];
  const ctx = await browser.newContext({ ...devices[device] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await routeCovers(page);
  try {
    // 詳細ページ：表示されたとき一度だけ回る
    await page.goto(`http://localhost:${server.address().port}${DETAIL}`, { waitUntil: 'load' });
    await page.waitForSelector('.book-tilt--hero.is-ready', { timeout: 8000 });
    const sel = inner('.book-tilt--hero');
    let sawIntro = false;
    for (let i = 0; i < 20 && !sawIntro; i++) {
      sawIntro = await page.$eval(sel, (e) => e.classList.contains('is-intro'));
      if (!sawIntro) await sleep(40);
    }
    check(`[${name}/スマホ] 詳細ページ：メイン表紙が表示されたとき、回る演出が始まる`, sawIntro);
    await sleep(1400);
    check(`[${name}/スマホ] 演出が終わると、元の位置に戻り、will-change が外れる`, !(await page.$eval(sel, (e) => e.classList.contains('is-intro'))) && isNone(await tf(page, sel)));
    await page.evaluate(() => window.scrollTo(0, 800));
    await sleep(300);
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(700);
    check(`[${name}/スマホ] 一度再生したら、もう再生しない`, !(await page.$eval(sel, (e) => e.classList.contains('is-intro'))));
    // 一覧：スクロール連動
    await page.goto(`http://localhost:${server.address().port}/archive.html`, { waitUntil: 'load' });
    await page.waitForSelector('.book-tilt--card.is-ready', { timeout: 8000 });
    await sleep(300);
    const a = await page.$$eval('.book-tilt--card .book-tilt__inner', (els) => els.slice(0, 6).map((e) => getComputedStyle(e).transform));
    await page.evaluate(() => window.scrollBy(0, 160));
    await sleep(300);
    const b = await page.$$eval('.book-tilt--card .book-tilt__inner', (els) => els.slice(0, 6).map((e) => getComputedStyle(e).transform));
    check(`[${name}/スマホ] 一覧のカード：スクロールすると回転が変わる（画面内のカードだけ）`, a.some((t) => !isNone(t)) && JSON.stringify(a) !== JSON.stringify(b), a[0]);
    const angle = await page.$$eval('.book-tilt--card .book-tilt__inner', (els) => {
      let max = 0;
      els.forEach((e) => {
        const m = getComputedStyle(e).transform.match(/matrix3d\(([^)]+)\)/);
        if (m) max = Math.max(max, Math.abs(Math.asin(Number(m[1].split(',')[2])) * 180 / Math.PI));
      });
      return max;
    });
    check(`[${name}/スマホ] 一覧の rotateY は ±5deg 以内`, angle > 0.2 && angle <= 5.2, String(angle));
    check(`[${name}/スマホ] touchmove・ジャイロのリスナーを使っていない`, !/touchmove|deviceorientation|DeviceMotion/i.test(fs.readFileSync(path.join(ROOT, 'book-tilt.js'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
    check(`[${name}/スマホ] 画面のエラー（例外）が0件`, errors.length === 0, errors.join(' / '));
  } catch (err) {
    check(`[${name}/スマホ] 途中で止まった`, false, `${err.message}`.split('\n')[0]);
  }
  await ctx.close();
  await browser.close();
}

async function topPage(browserType, name) {
  const browser = await browserType.launch();
  const errors = [];
  const { ctx, page } = await newPage(browser, { viewport: { width: 1280, height: 900 } }, errors);
  try {
    await page.goto(`http://localhost:${server.address().port}/`, { waitUntil: 'load' });
    await page.waitForSelector('.book-tilt--hero.is-ready', { timeout: 10000 });
    check(`[${name}/トップ] メイン表紙：本物の画像が入ってから is-ready になる（ダミー画像では動かさない）`, await page.$eval('#home-book-cover', (i) => !/^data:/.test(i.currentSrc || i.src)));
    await page.waitForSelector('.archive-item .book-tilt--card', { timeout: 8000 });
    check(`[${name}/トップ] 「過去の本」のカードにも、同じ構造が付く（script.js が生成）`, (await page.locator('.archive-item .book-tilt--card .book-tilt__inner > img + .book-tilt__gloss').count()) > 0);
    check(`[${name}/トップ] 画面のエラー（例外）が0件`, errors.length === 0, errors.join(' / '));
  } catch (err) {
    check(`[${name}/トップ] 途中で止まった`, false, `${err.message}`.split('\n')[0]);
  }
  await ctx.close();
  await browser.close();
}


// ── LCP：表紙を隠さない ────────────────────────────────────────────────────────
async function lcpSuite() {
  const browser = await chromium.launch();
  const base = `http://localhost:${server.address().port}`;
  const errors = [];
  Object.assign(cover, { w: 300, h: 450, delay: 0 });

  // 読み込み前の見た目：隠れるのは「JS が動いていて、画像がまだ」のときだけ
  cover.delay = 2500;
  let { ctx, page } = await newPage(browser, { viewport: { width: 390, height: 844 } }, errors);
  try {
    await page.goto(`${base}${DETAIL}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.book-tilt--hero', { timeout: 5000 });
    await sleep(400);
    const during = await page.$eval('.book-tilt--hero', (el) => ({ loading: el.classList.contains('is-loading'), op: getComputedStyle(el.querySelector('.book-tilt__inner')).opacity, lazy: el.querySelector('img').getAttribute('loading'), fp: el.querySelector('img').getAttribute('fetchpriority') }));
    check('[LCP] 画像の読み込み中だけ、外枠に .is-loading が付いて隠れる（JS が動いたあと）', during.loading && during.op === '0', JSON.stringify(during));
    check('[LCP] メイン表紙は loading="lazy" ではなく fetchpriority="high"', during.lazy === null && during.fp === 'high', JSON.stringify(during));
    await page.waitForSelector('.book-tilt--hero.is-ready', { timeout: 8000 });
    await sleep(500);
    const after = await page.$eval('.book-tilt--hero', (el) => ({ loading: el.classList.contains('is-loading'), op: getComputedStyle(el.querySelector('.book-tilt__inner')).opacity }));
    check('[LCP] 読み込み後は .is-loading が外れ、フェードインして表示される', !after.loading && after.op === '1', JSON.stringify(after));
  } catch (err) { check('[LCP] 読み込み中の確認が止まった', false, err.message.split('\n')[0]); }
  await ctx.close();

  // すでに読み込まれている（キャッシュ）：フェードせず、すぐ表示。.is-loading は一度も付かない
  cover.delay = 0;
  ({ ctx, page } = await newPage(browser, { viewport: { width: 390, height: 844 } }, errors));
  try {
    await page.route(`${base}/__cover.svg`, (r) => r.continue()); // ローカルの表紙は、ブラウザのキャッシュを使う
    await page.addInitScript(() => {
      window.__sawLoading = false;
      new MutationObserver((ms) => ms.forEach((m) => { if (m.target.classList && m.target.classList.contains('is-loading')) window.__sawLoading = true; })).observe(document, { attributes: true, subtree: true, attributeFilter: ['class'] });
    });
    await page.goto(`${base}${DETAIL}?localcover`, { waitUntil: 'load' });
    await page.waitForSelector('.book-tilt--hero.is-ready', { timeout: 8000 });
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.book-tilt--hero.is-ready', { timeout: 8000 });
    const saw = await page.evaluate(() => window.__sawLoading);
    check('[LCP] すでに読み込まれている画像（キャッシュ）は、隠さずすぐ表示する（.is-loading が一度も付かない）', saw === false, `sawLoading=${saw}`);
  } catch (err) { check('[LCP] キャッシュの確認が止まった', false, err.message.split('\n')[0]); }
  await ctx.close();

  // トップ：本物の画像を読み込み中のあいだも、2:3 の枠を確保して隠す（.is-loading）。ダミー画像のあいだは隠さない
  cover.delay = 2000;
  for (const w of [390, 1280]) {
    ({ ctx, page } = await newPage(browser, { viewport: { width: w, height: 844 } }, errors));
    try {
      await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#home-book-cover', { state: 'attached' });
      await page.waitForFunction(() => /^https/.test(document.getElementById('home-book-cover').getAttribute('src') || ''), null, { timeout: 8000 });
      await sleep(300);
      const ld = await page.$eval('.book-tilt--hero', (el) => {
        const img = el.querySelector('img');
        const r = el.querySelector('.book-tilt__inner').getBoundingClientRect();
        return { loading: el.classList.contains('is-loading'), op: getComputedStyle(el.querySelector('.book-tilt__inner')).opacity, w: r.width, h: r.height, ready: el.classList.contains('is-ready'), fp: img.getAttribute('fetchpriority'), lazy: img.getAttribute('loading') };
      });
      check(`[LCP/トップ ${w}px] 本物の画像の読み込み中：隠し（.is-loading）、2:3 の枠（${Math.round(ld.w)}×${Math.round(ld.h)}）を確保し、まだ動かさない`, ld.loading && ld.op === '0' && !ld.ready && ld.w >= 150 && Math.abs(ld.h / ld.w - 1.5) < 0.03, JSON.stringify(ld));
      check(`[LCP/トップ ${w}px] メイン表紙は fetchpriority="high"（lazy でない）`, ld.fp === 'high' && ld.lazy === null, JSON.stringify(ld));
      await page.waitForSelector('.book-tilt--hero.is-ready', { timeout: 8000 });
      await sleep(450);
      const done = await page.$eval('.book-tilt--hero', (el) => ({ loading: el.classList.contains('is-loading'), op: getComputedStyle(el.querySelector('.book-tilt__inner')).opacity }));
      check(`[LCP/トップ ${w}px] 読み込み後は、フェードインして表示される`, !done.loading && done.op === '1', JSON.stringify(done));
    } catch (err) { check(`[LCP/トップ ${w}px] 確認が止まった`, false, err.message.split('\n')[0]); }
    await ctx.close();
  }

  // トップ：script.js が本物の画像を入れる前（1×1 のダミー画像のまま）は、隠さず・2:3 の枠を確保・動かさない
  for (const w of [390, 1280]) {
    ({ ctx, page } = await newPage(browser, { viewport: { width: w, height: 844 } }, errors));
    try {
      await page.route('**/script.js', (r) => r.abort()); // ダミー画像のままにしておく
      await page.goto(`${base}/`, { waitUntil: 'load' });
      await sleep(400);
      const ph = await page.$eval('.book-tilt--hero', (el) => {
        const inner = el.querySelector('.book-tilt__inner');
        const r = inner.getBoundingClientRect();
        return { src: el.querySelector('img').getAttribute('src').slice(0, 5), loading: el.classList.contains('is-loading'), op: getComputedStyle(inner).opacity, w: r.width, h: r.height, ready: el.classList.contains('is-ready') };
      });
      check(`[LCP/トップ ${w}px] ダミー画像のあいだ：隠さず（opacity 1・.is-loading なし）、2:3 の枠（${Math.round(ph.w)}×${Math.round(ph.h)}）を確保し、動かさない`, ph.src === 'data:' && !ph.loading && ph.op === '1' && !ph.ready && ph.w >= 150 && Math.abs(ph.h / ph.w - 1.5) < 0.03, JSON.stringify(ph));
    } catch (err) { check(`[LCP/トップ ${w}px/ダミー] 確認が止まった`, false, err.message.split('\n')[0]); }
    await ctx.close();
  }

  // バックナンバーのカードは、lazy のまま
  cover.delay = 0;
  ({ ctx, page } = await newPage(browser, { viewport: { width: 390, height: 844 } }, errors));
  try {
    await page.goto(`${base}/archive.html`, { waitUntil: 'load' });
    const lazies = await page.$$eval('.archive-card .book-tilt img', (els) => els.map((i) => i.getAttribute('loading')));
    check('[LCP] バックナンバーのカードは loading="lazy" のまま', lazies.length > 0 && lazies.every((l) => l === 'lazy'), lazies.join());
  } catch (err) { check('[LCP/archive] 確認が止まった', false, err.message.split('\n')[0]); }
  await ctx.close();
  await browser.close();
}

// ── 回る要素が、表示中の画像と同じ大きさ（影・背表紙・光沢が画像の端に揃う） ──────────
async function alignSuite(browserType, name) {
  const browser = await browserType.launch();
  const base = `http://localhost:${server.address().port}`;
  const errors = [];
  const variants = [['2:3', 300, 450], ['横長 4:3', 400, 300], ['縦長 1:3', 200, 600], ['ほぼ正方形', 320, 340]];
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  for (const [label, w, h] of variants) {
    Object.assign(cover, { w, h, delay: 0 });
    for (const vw of [390, 1280]) {
      const { ctx, page } = await newPage(browser, { viewport: { width: vw, height: 900 } }, errors);
      try {
        const pages = [['詳細', DETAIL, '.book-tilt--hero'], ['一覧(archive)', '/archive.html', '.archive-card .book-tilt--card'], ['トップ', '/', '.book-tilt--hero'], ['トップ「過去の本」', '/', '.archive-item .book-tilt--card']];
        for (const [pn, url, sel] of pages) {
          await page.goto(`${base}${url}`, { waitUntil: 'load' });
          await page.waitForSelector(`${sel}.is-ready`, { timeout: 10000 });
          await sleep(450); // フェードインが終わるまで
          const m = await page.$eval(sel, (el) => {
            const inner = el.querySelector('.book-tilt__inner').getBoundingClientRect();
            const img = el.querySelector('img');
            const ir = img.getBoundingClientRect();
            const o = el.getBoundingClientRect();
            return { inner: [inner.left, inner.top, inner.width, inner.height], img: [ir.left, ir.top, ir.width, ir.height], outer: [o.left, o.top, o.width, o.height], nat: img.naturalWidth / img.naturalHeight };
          });
          const same = m.inner.every((v, i) => Math.abs(v - m.img[i]) <= 1);
          const ratioOk = Math.abs(m.img[2] / m.img[3] - m.nat) < 0.03;
          check(`[${name}/${label}/${vw}px/${pn}] 回る要素が、表示中の画像と同じ大きさ・同じ位置（${Math.round(m.img[2])}×${Math.round(m.img[3])}）。画像は縦横比のまま`, same && ratioOk, JSON.stringify(m));
          if (pn === '一覧(archive)') {
            const centered = Math.abs((m.inner[0] + m.inner[2] / 2) - (m.outer[0] + m.outer[2] / 2)) <= 1 && Math.abs((m.inner[1] + m.inner[3] / 2) - (m.outer[1] + m.outer[3] / 2)) <= 1;
            check(`[${name}/${label}/${vw}px/一覧(archive)] 外枠は 64×92 の固定枠で、中身は中央`, Math.abs(m.outer[2] - 64) <= 0.5 && Math.abs(m.outer[3] - 92) <= 0.5 && centered, JSON.stringify(m));
          }
          if (SHOTS && name === 'Chromium' && label !== '2:3') {
            const loc = page.locator(sel).first();
            await loc.scrollIntoViewIfNeeded();
            await sleep(700); // 表示のアニメーションが終わるまで
            const card = loc.locator('xpath=ancestor::*[contains(@class,"archive-item") or contains(@class,"archive-card") or contains(@class,"book-cover-wrapper")][1]');
            await card.screenshot({ path: path.join(SHOTS, `${label.replace(/[ :]/g, '_')}-${vw}-${pn.replace(/[()「」]/g, '')}.png`) });
          }
        }
      } catch (err) { check(`[${name}/${label}/${vw}px] 大きさの確認が止まった`, false, err.message.split('\n')[0]); }
      await ctx.close();
    }
  }
  Object.assign(cover, { w: 300, h: 450, delay: 0 });
  await browser.close();
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  for (const [bt, n] of [[chromium, 'Chromium'], [webkit, 'WebKit']]) {
    await pcSuite(bt, n);
    await reduceSuite(bt, n);
    await topPage(bt, n);
  }
  await lcpSuite();
  await alignSuite(chromium, 'Chromium');
  await alignSuite(webkit, 'WebKit');
  await mobileSuite(chromium, 'Chromium/Android', 'Pixel 7');
  await mobileSuite(webkit, 'WebKit/iPhone', 'iPhone 13');
  server.close();

  let failed = 0;
  console.log('■ カバーの3D演出（book-tilt）');
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `\n        → ${r.detail}` : ''}`);
  }
  console.log(`\n  ${results.length - failed}/${results.length} 件 PASS`);
  process.exit(failed ? 1 : 0);
})();
