#!/usr/bin/env node
'use strict';

/**
 * test-subscribe-source.js — Phase 8（流入経路の細分化 source_detail）の検証。Meta・メール・本物の DB には触らない。
 *
 *   node scripts/test-subscribe-source.js
 *
 *   サーバー側（subscribe.js）… @supabase/supabase-js と resend を偽物に差し替えて、handler を直接呼ぶ
 *   画面側（newsletter.js）  … 本物のページ（momo.html）をブラウザで開き、登録の送信内容を横取りして確かめる
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, cond, detail) => results.push({ name, ok: Boolean(cond), detail: detail || '' });

// ── サーバー側 ──────────────────────────────────────────────────────────────
function loadSubscribe(rows) {
  const state = { rows, upserts: [], sent: [] };
  const fakeClient = {
    from() {
      const st = { email: null };
      const api = {
        select() { return api; },
        eq(_k, v) { st.email = v; return api; },
        async maybeSingle() { return { data: state.rows.find((r) => r.email === st.email) || null, error: null }; },
        async upsert(data) { state.upserts.push(data); return { error: null }; },
      };
      return api;
    },
  };
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === '@supabase/supabase-js') return { createClient: () => fakeClient };
    if (request === 'resend') return { Resend: class { constructor() { this.emails = { send: async (m) => { state.sent.push(m); return { error: null }; } }; } } };
    return realLoad.call(this, request, ...rest);
  };
  const file = require.resolve(path.join(ROOT, 'netlify', 'functions', 'subscribe.js'));
  delete require.cache[file];
  process.env.SUPABASE_URL = 'http://x.test';
  process.env.SUPABASE_SERVICE_KEY = 'k';
  process.env.RESEND_API_KEY = 're_x';
  delete process.env.DRY_RUN;
  try { state.mod = require(file); } finally { Module._load = realLoad; }
  return state;
}
const post = (state, body) => state.mod.handler({ httpMethod: 'POST', body: JSON.stringify(body) });

async function serverTests() {
  // 新規の登録：source_detail を保存する
  let s = loadSubscribe([]);
  let r = await post(s, { email: 'new@example.com', source: 'sns', source_detail: 'threads' });
  check('新規の登録: source_detail が保存される（source は今のまま）', r.statusCode === 200 && s.upserts[0].source === 'sns' && s.upserts[0].source_detail === 'threads', JSON.stringify(s.upserts[0]));
  check('新規の登録: 確認メールは今までどおり送られる', s.sent.length === 1 && s.sent[0].to === 'new@example.com');

  // 検証：英小文字と _ - だけ、32字以内
  const valid = ['instagram', 'threads', 'ig_bio', 'a-b_c', 'a', 'x'.repeat(32)];
  for (const v of valid) {
    s = loadSubscribe([]);
    await post(s, { email: 'a@example.com', source: 'sns', source_detail: v });
    check(`検証: 「${v.length > 12 ? `${v.slice(0, 5)}…(${v.length}字)` : v}」は保存される`, s.upserts[0].source_detail === v);
  }
  const invalid = ['', 'x'.repeat(33), 'Threads', 'THREADS', 'ig2', '2ig', 'th reads', 'th.reads', '<script>', 'threads;drop', 'スレッズ', 'threads\n', ' threads', 123, true, null, ['threads'], { a: 1 }];
  for (const v of invalid) {
    s = loadSubscribe([]);
    r = await post(s, { email: 'a@example.com', source: 'sns', source_detail: v });
    check(`検証: ${JSON.stringify(v).slice(0, 24)} は保存しない（登録そのものは止めない）`, r.statusCode === 200 && !('source_detail' in s.upserts[0]) && s.upserts[0].source === 'sns' && s.sent.length === 1, JSON.stringify(s.upserts[0]));
  }
  s = loadSubscribe([]);
  await post(s, { email: 'a@example.com', source: 'sns' });
  check('source_detail なし（古い画面・直接の呼び出し）: 今までどおり登録できる', !('source_detail' in s.upserts[0]) && s.upserts[0].source === 'sns');

  // source の許可リストは変更しない
  s = loadSubscribe([]);
  await post(s, { email: 'a@example.com', source: 'threads', source_detail: 'threads' });
  check('source の許可リストは変更なし: 許可外の source は web になる（source_detail は別に保存）', s.upserts[0].source === 'web' && s.upserts[0].source_detail === 'threads');
  for (const src of ['web', 'sns', 'referral', 'company', 'search']) {
    s = loadSubscribe([]);
    await post(s, { email: 'a@example.com', source: src });
    check(`source「${src}」は、そのまま保存される`, s.upserts[0].source === src);
  }

  // 再登録：新規のときだけ
  s = loadSubscribe([{ email: 'again@example.com', confirmed: false }]);
  r = await post(s, { email: 'again@example.com', source: 'sns', source_detail: 'threads' });
  check('再登録（確認前）: source も source_detail も書き換えない（最初の接点を残す）', r.statusCode === 200 && s.upserts.length === 1 && !('source_detail' in s.upserts[0]) && !('source' in s.upserts[0]) && !('unsubscribe_token' in s.upserts[0]), JSON.stringify(s.upserts[0]));
  s = loadSubscribe([{ email: 'done@example.com', confirmed: true }]);
  r = await post(s, { email: 'done@example.com', source: 'sns', source_detail: 'threads' });
  check('登録済み（確認済み）: 何も書き込まない', r.statusCode === 200 && JSON.parse(r.body).message === 'already_confirmed' && s.upserts.length === 0 && s.sent.length === 0);

  // 不正なリクエストは今までどおり
  s = loadSubscribe([]);
  check('メールアドレスが不正なら 400（source_detail があっても）', (await post(s, { email: 'bad', source: 'sns', source_detail: 'threads' })).statusCode === 400 && s.upserts.length === 0);
  check('GET は 405', (await s.mod.handler({ httpMethod: 'GET' })).statusCode === 405);
  check('normalizeSourceDetail を内部に公開している', typeof s.mod._internal.normalizeSourceDetail === 'function' && s.mod._internal.normalizeSourceDetail('threads') === 'threads' && s.mod._internal.normalizeSourceDetail('Threads') === null);
}

// ── 画面側 ──────────────────────────────────────────────────────────────────
async function browserTests() {
  const { chromium } = require('playwright');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const file = path.join(ROOT, url.pathname.replace(/^\//, '').replace(/\.\./g, ''));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    return res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch();

  /** 新しいブラウザ（sessionStorage は空）で、ページを開いて登録し、送られた内容を返す。 */
  async function subscribe(steps) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const sent = [];
    await page.route('**/*', (route) => {
      const u = route.request().url();
      if (u.includes('/.netlify/functions/subscribe')) {
        sent.push(JSON.parse(route.request().postData()));
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"message":"ok"}' });
      }
      return u.startsWith(base) ? route.continue() : route.abort();
    });
    let lastUrl = '';
    for (const step of steps) {
      if (step.goto) { await page.goto(`${base}${step.goto}`); lastUrl = page.url(); }
      if (step.submit) {
        await page.fill('#newsletter-email', 'reader@example.com');
        await page.click('#newsletter-submit');
        await page.waitForFunction(() => document.getElementById('newsletter-status').textContent.length > 0);
      }
    }
    const info = { sent, url: page.url(), lastUrl, stored: await page.evaluate(() => ({ source: sessionStorage.getItem('shudoku_source'), detail: sessionStorage.getItem('shudoku_source_detail') })) };
    await ctx.close();
    return info;
  }
  const one = (q) => subscribe([{ goto: `/momo.html${q}` }, { submit: true }]);

  try {
    let r = await one('?utm_source=threads');
    check('?utm_source=threads: source=sns、source_detail=threads を送る。URL からパラメータは消える', r.sent.length === 1 && r.sent[0].source === 'sns' && r.sent[0].source_detail === 'threads' && !r.url.includes('utm_source'), JSON.stringify(r.sent[0]) + ' ' + r.url);
    check('sessionStorage の shudoku_source_detail に保存される（shudoku_source も今までどおり）', r.stored.detail === 'threads' && r.stored.source === 'sns', JSON.stringify(r.stored));
    r = await one('?utm_source=instagram');
    check('?utm_source=instagram: source=sns、source_detail=instagram', r.sent[0].source === 'sns' && r.sent[0].source_detail === 'instagram');
    r = await one('?source=sns');
    check('?source=sns: source=sns、source_detail=sns（source の値）', r.sent[0].source === 'sns' && r.sent[0].source_detail === 'sns', JSON.stringify(r.sent[0]));
    r = await one('?utm_source=Instagram');
    check('大文字の ?utm_source=Instagram は、小文字にして instagram（source は今までどおり sns）', r.sent[0].source === 'sns' && r.sent[0].source_detail === 'instagram', JSON.stringify(r.sent[0]));
    r = await one('?source=company&utm_source=threads');
    check('source と utm_source の両方: source（大分類）は今までどおり company、source_detail は utm_source の値', r.sent[0].source === 'company' && r.sent[0].source_detail === 'threads', JSON.stringify(r.sent[0]));
    r = await one('?utm_source=newsletter');
    check('?utm_source=newsletter: source=referral、source_detail=newsletter', r.sent[0].source === 'referral' && r.sent[0].source_detail === 'newsletter');
    r = await one('?utm_source=my_blog');
    check('対応表にない utm_source（my_blog）: source はページの既定（search）のまま、source_detail=my_blog', r.sent[0].source === 'search' && r.sent[0].source_detail === 'my_blog', JSON.stringify(r.sent[0]));

    for (const bad of ['ig2', 'th%20reads', 'a'.repeat(33), '%3Cscript%3E', 'スレッズ'.replace(/./g, (c) => encodeURIComponent(c))]) {
      r = await one(`?utm_source=${bad}`);
      check(`決まりに合わない utm_source（${decodeURIComponent(bad).slice(0, 12)}）: source_detail を送らない`, r.sent.length === 1 && !('source_detail' in r.sent[0]) && r.stored.detail === null, JSON.stringify(r.sent[0]));
    }
    r = await one('');
    check('パラメータなし: source はページの既定（search）で、source_detail は送らない', r.sent[0].source === 'search' && !('source_detail' in r.sent[0]) && r.stored.detail === null, JSON.stringify(r.sent[0]));
    r = await one('?utm_source=');
    check('空の utm_source: source_detail は送らない', !('source_detail' in r.sent[0]));

    // 別のページに移ってから登録しても、最初の値が残る（同じタブの間）
    r = await subscribe([{ goto: '/momo.html?utm_source=threads' }, { goto: '/momo.html' }, { submit: true }]);
    check('パラメータ付きで来て、パラメータなしのページに移ってから登録しても、source_detail=threads が送られる', r.sent[0].source_detail === 'threads' && r.sent[0].source === 'sns', JSON.stringify(r.sent[0]));
    // あとから別の経路で来たら、新しいほうに置き換わる
    r = await subscribe([{ goto: '/momo.html?utm_source=threads' }, { goto: '/momo.html?utm_source=instagram' }, { submit: true }]);
    check('あとから別の経路（instagram）で来たら、新しいほうに置き換わる', r.sent[0].source_detail === 'instagram' && r.sent[0].source === 'sns');
    // 決まりに合わない値は、前の値を消さない
    r = await subscribe([{ goto: '/momo.html?utm_source=threads' }, { goto: '/momo.html?utm_source=ig2' }, { submit: true }]);
    check('あとから来た値が決まりに合わないときは、前の値（threads）を消さない', r.sent[0].source_detail === 'threads', JSON.stringify(r.sent[0]));
    // 2回続けて登録しても、毎回同じ
    r = await subscribe([{ goto: '/momo.html?utm_source=threads' }, { submit: true }, { submit: true }]);
    check('同じ画面で2回登録しても、source_detail は同じ値を送る', r.sent.length === 2 && r.sent.every((b) => b.source_detail === 'threads'), JSON.stringify(r.sent));
  } finally {
    await browser.close();
    server.close();
  }
}

/** 購読フォーム（newsletter-form）があるページは、すべて newsletter.js を、フォームより後で読み込んでいる。 */
function staticFormTests() {
  const pages = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'));
  const withForm = pages.filter((f) => /id="newsletter-form"/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  check('購読フォームのあるページが見つかる（index.html を含む）', withForm.length >= 10 && withForm.includes('index.html'), `${withForm.length} ページ`);
  const missing = [];
  const before = [];
  const dup = [];
  for (const f of withForm) {
    const html = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const form = html.indexOf('id="newsletter-form"');
    const script = html.search(/<script[^>]+src="\/?newsletter\.js(\?[^"]*)?"/);
    if (script === -1) missing.push(f);
    else if (script < form) before.push(f);
    if ((html.match(/id="newsletter-form"/g) || []).length !== 1) dup.push(f);
  }
  check('フォームがあるのに newsletter.js を読み込んでいないページが無い', missing.length === 0, missing.join(', '));
  check('newsletter.js は、フォームより後に読み込まれている', before.length === 0, before.join(', '));
  check('フォームの id が、1ページに1つだけ', dup.length === 0, dup.join(', '));
  const tpl = fs.readFileSync(path.join(ROOT, 'scripts', 'generate-pages.js'), 'utf8');
  check('生成のテンプレート（generate-pages.js）の本のページにも、フォームと newsletter.js がある', /id="newsletter-form"/.test(tpl) && /src="\/newsletter\.js"/.test(tpl) && tpl.indexOf('id="newsletter-form"') < tpl.indexOf('src="/newsletter.js"'));
}

test_main();
async function test_main() {
  try { staticFormTests(); } catch (err) { check('フォームの読み込みの確認が途中で止まった', false, err.message); }
  try { await serverTests(); } catch (err) { check('サーバー側の確認が途中で止まった', false, `${err.message}\n${(err.stack || '').split('\n').slice(1, 3).join(' / ')}`); }
  try { await browserTests(); } catch (err) { check('画面側の確認が途中で止まった', false, `${err.message}\n${(err.stack || '').split('\n').slice(1, 3).join(' / ')}`); }

  let failed = 0;
  console.log('■ Phase 8 流入経路（source_detail）の検証');
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `\n        → ${r.detail}` : ''}`);
  }
  console.log(`\n  ${results.filter((r) => r.ok).length}/${results.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);
  process.exit(failed ? 1 : 0);
}
