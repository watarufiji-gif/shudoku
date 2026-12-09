#!/usr/bin/env node
'use strict';

/**
 * test-admin-sns-ui.js — /admin-sns の画面を、本物の sns-admin（偽の DB・偽の公開 API）につないで、
 * ブラウザ（Playwright の Chromium、幅375px）で操作して確かめる。Meta・メール・本物の DB には触らない。
 *
 *   node scripts/test-admin-sns-ui.js
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright');
const { fakeSupabase } = require('./lib/fake-supabase');
const { BOOK, makePlan } = require('./lib/sns-fixtures');

const ROOT = path.join(__dirname, '..');
process.env.ADMIN_PASSWORD = 'pw-admin';
process.env.SNS_DRY_RUN = 'true';
const { handle } = require(path.join(ROOT, 'netlify', 'functions', 'sns-admin.js'));
const { CONFIRM_FORCE, CONFIRM_RESOLVE } = require(path.join(ROOT, 'netlify', 'functions', 'lib', 'sns-admin-actions.js'));

const DAY = 86400000;
const IMAGES = Array.from({ length: 10 }, (_, i) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="80"><rect width="64" height="80" fill="#8B7355"/><text x="8" y="44" fill="#fff">${i + 1}</text></svg>`)}`);
const LINK = 'https://syudoku.com/?utm_source=threads';

function post(over) {
  const plan = makePlan();
  return {
    id: 'post-1', book_title: BOOK.title, book_slug: BOOK.slug, issue_label: '第44週', origin: 'weekly_auto', is_test: false, status: 'draft', gen_status: 'ready', gen_error: null,
    render_warnings: [], image_urls: IMAGES, slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags,
    threads_text: plan.threads_text, threads_topic_tag: '読書', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over,
  };
}

const results = [];
const check = (name, cond, detail) => results.push({ name, ok: Boolean(cond), detail: detail || '' });

(async () => {
  const sb = fakeSupabase();
  sb._db.sns_posts.push(
    post({ id: 'post-1', created_at: new Date(Date.now() - 1000).toISOString() }),
    post({ id: 'post-stuck', status: 'approved', book_title: '止まった本', created_at: new Date(Date.now() - 5000).toISOString() }),
    post({ id: 'post-test', is_test: true, book_title: '検証用の本', created_at: new Date(Date.now() - 9000).toISOString() }),
  );
  sb._db.sns_publications.push({ id: 'pub-stuck', post_id: 'post-stuck', platform: 'threads', status: 'failed', attempts: 3, container_id: 'c1', external_id: null, permalink: null, error_message: '公開済みの可能性あり。手動で確認してください。', scheduled_at: new Date(Date.now() - DAY).toISOString(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() });

  sb._db.sns_posts.push(post({ id: 'post-nr', gen_status: 'needs_render', image_urls: [], book_title: '画像待ちの本', created_at: new Date(Date.now() - 8000).toISOString() }));
  sb._db.sns_posts.push(post({ id: 'post-pub', status: 'approved', book_title: '公開済みの本', created_at: new Date(Date.now() - 7000).toISOString() }));
  sb._db.sns_publications.push({ id: 'pub-ig', post_id: 'post-pub', platform: 'instagram', status: 'published', attempts: 1, container_id: null, external_id: 'ig-1', permalink: 'https://www.instagram.com/p/AAA/', published_at: new Date(Date.now() - DAY).toISOString(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  sb._db.sns_insights.push(
    { id: 'i1', publication_id: 'pub-ig', captured_on: '2026-11-22', views: 1000, reach: 900, likes: 80, saves: 40, shares: 5, replies: null, clicks: null, profile_visits: 20 },
    { id: 'i2', publication_id: 'pub-ig', captured_on: '2026-11-23', views: 1320, reach: 960, likes: 84, saves: 43, shares: 6, replies: null, clicks: null, profile_visits: 25 },
  );

  const internalCalls = [];
  const actionDeps = {
    books: { fetchBookBySlug: async () => BOOK },
    callInternal: async (name, payload) => { internalCalls.push({ name, payload }); },
    notify: { notifyForceRepublish: async () => {} },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/.netlify/functions/sns-admin') {
      let body = '';
      for await (const c of req) body += c;
      const out = await handle({ httpMethod: 'POST', headers: Object.fromEntries(Object.entries(req.headers)), body }, { getSupabase: () => sb, now: new Date(), actionDeps });
      res.writeHead(out.statusCode, out.headers || {});
      return res.end(out.body);
    }
    const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '').replace(/\.\./g, ''));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    return res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  const visible = (sel) => page.locator(sel).first().isVisible();
  const text = (sel) => page.locator(sel).first().innerText();

  try {
    // ── ログイン ──
    await page.goto(`${base}/admin-sns.html`);
    check('ログイン前は、ログイン画面だけが見える', (await visible('#login-section')) && !(await visible('#dashboard')));
    await page.fill('#password-input', 'wrong');
    await page.click('#login-form button');
    await page.waitForFunction(() => document.getElementById('login-error').textContent.length > 0);
    check('違うパスワードは、エラーを出して入れない', (await text('#login-error')).includes('パスワードが正しくありません') && !(await visible('#dashboard')));
    await page.fill('#password-input', 'pw-admin');
    await page.click('#login-form button');
    await page.waitForSelector('.draft');
    check('正しいパスワードで、下書きの一覧が出る（テスト用の行は隠れる）', (await page.locator('.draft').count()) === 4 && !(await page.content()).includes('検証用の本'));
    const nr = page.locator('[data-post="post-nr"].draft');
    check('画像待ち（needs_render）の下書きは「画像を作成中」と表示され、承認・編集のボタンも入力欄も出ない', (await nr.locator('.badge.busy').innerText()).includes('画像を作成中') && (await nr.locator('.skeleton').innerText()).includes('画像を作成中') && (await nr.locator('[data-act="approve"]').count()) === 0 && (await nr.locator('[data-f]').count()) === 0);

    // ── 赤い帯：どのタブでも一番上 ──
    const bandOk = async () => (await visible('#alert-band')) && (await text('#alert-msg')).includes('公開済みの可能性あり') && (await text('#alert-msg')).includes('止まった本');
    const bandTop = async () => page.evaluate(() => { const b = document.getElementById('alert-band').getBoundingClientRect(); return b.top <= 1; });
    check('「公開済みの可能性あり」の赤い帯が、一番上に出る（下書きタブ）', (await bandOk()) && (await bandTop()));
    await page.click('[data-tab="table"]');
    await page.waitForSelector('.sum');
    check('投稿管理表タブでも、赤い帯が出る。スクロールしても貼りついている', (await bandOk()) && await (async () => { await page.evaluate(() => window.scrollTo(0, 400)); return bandTop(); })());
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('.panel');
    check('設定タブでも、赤い帯が出る', await bandOk());
    check('設定タブ: トークン未設定が表示され、接続テストのボタンは押せない（トークンの値は出ない）', (await page.locator('.panel .badge.failed').count()) === 2 && (await page.locator('[data-act="conn"]:disabled').count()) === 2);
    await page.click('[data-tab="drafts"]');
    await page.waitForSelector('.draft');

    // ── 下書きカード：入力・文字数・保存・承認 ──
    const card = page.locator('[data-post="post-1"].draft');
    const th = card.locator('[data-f="threads"]');
    const counter = card.locator('[data-c="threads"]');
    const start = await counter.innerText();
    check('Threads 本文の残り文字数は、300字を基準に表示される', /^残り \d+ 字$/.test(start) && Number(start.match(/\d+/)[0]) === 300 - Array.from(makePlan().threads_text).length, start);
    check('承認ボタンは、変更がなく問題もなければ押せる', await card.locator('[data-act="approve"]').isEnabled());
    await th.fill('あ'.repeat(301));
    check('301字にすると「1 字オーバー」の赤字になり、保存と承認が押せなくなる', (await counter.innerText()) === '-1 字オーバー' && (await counter.getAttribute('class')).includes('over') && (await card.locator('[data-act="save"]').isDisabled()) && (await card.locator('[data-act="approve"]').isDisabled()));
    await th.fill(makePlan().threads_text + 'です。');
    check('直したあと、承認は「先に保存」になる', (await card.locator('[data-act="approve"]').innerText()).includes('先に保存') && await card.locator('[data-act="save"]').isEnabled());
    await card.locator('[data-act="save"]').click();
    await page.waitForFunction(() => document.querySelector('#toast') && !document.querySelector('#toast').hidden);
    const saved = sb._db.sns_posts.find((p) => p.id === 'post-1');
    check('保存すると、サーバー側の下書きが更新される（本文にリンクは付かない）', !saved.threads_text.includes('http') && saved.threads_text.includes('です。'), saved.threads_text.slice(-80));
    await card.locator('[data-act="approve"]').click();
    await page.waitForSelector('[data-post="post-1"] .plat');
    check('承認すると、媒体ごとの予約の欄が出る', (await card.locator('.plat').count()) === 2 && sb._db.sns_posts.find((p) => p.id === 'post-1').status === 'approved');

    // ── Instagram が未接続のとき（トークン無し・IG_USER_ID 無し）は、予約の行を作れない ──
    const igPlat = card.locator('.plat[data-platform="instagram"]');
    const IG_MSG = 'Instagram はまだ接続されていません。設定タブで接続してから予約してください。';
    check('Instagram 未接続: 「予約する」「今すぐ投稿」が無効で、同じ文言が出る。Threads のボタンは有効',
      (await igPlat.locator('[data-act="schedule"]').isDisabled()) && (await igPlat.locator('[data-act="publish-now"]').isDisabled()) &&
      (await igPlat.locator('[data-not-ready="instagram"]').innerText()).trim() === IG_MSG &&
      (await card.locator('.plat[data-platform="threads"] [data-act="schedule"]').isEnabled()) && (await card.locator('.plat[data-platform="threads"] [data-not-ready]').count()) === 0);
    const igApi = await page.evaluate(async (pw) => {
      const r = await fetch('/.netlify/functions/sns-admin', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + pw }, body: JSON.stringify({ action: 'schedule', post_id: 'post-1', platform: 'instagram' }) });
      return { status: r.status, body: await r.json() };
    }, 'pw-admin');
    check('Instagram 未接続: 画面を通さずサーバーに直接頼んでも 409 で、公開の行ができない', igApi.status === 409 && igApi.body.error === IG_MSG && !sb._db.sns_publications.some((p) => p.post_id === 'post-1' && p.platform === 'instagram'), JSON.stringify(igApi));

    // ── 予約・取り消し・今すぐ投稿 ──
    const thPlat = card.locator('.plat[data-platform="threads"]');
    const dt = thPlat.locator('input[data-sched]');
    const initial = await dt.inputValue();
    check('予約の日時の初期値が入っている（日本時間・15分刻みか12:00）', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(initial) && (initial.endsWith('12:00') || /:(00|15|30|45)$/.test(initial)), initial);
    await dt.fill('2099-01-01T12:00');
    await thPlat.locator('[data-act="schedule"]').click();
    await page.waitForSelector('[data-post="post-1"] .plat[data-platform="threads"] .badge.scheduled');
    const pubTh = sb._db.sns_publications.find((p) => p.post_id === 'post-1' && p.platform === 'threads');
    check('予約すると、サーバーに +09:00 として保存される（2099-01-01 12:00 JST = 03:00Z）', pubTh && pubTh.status === 'scheduled' && pubTh.scheduled_at === '2099-01-01T03:00:00.000Z', pubTh && pubTh.scheduled_at);
    await thPlat.locator('[data-act="cancel"]').click();
    await page.waitForSelector('[data-post="post-1"] .plat[data-platform="threads"] .badge.canceled');
    check('予約を取り消すと、「予約を取り消しました」に変わる', sb._db.sns_publications.find((p) => p.id === pubTh.id).status === 'canceled');

    await thPlat.locator('[data-act="publish-now"]').click();
    await page.waitForSelector('#modal:not([hidden])');
    const dialog = await text('#modal');
    check('「今すぐ投稿」は確認ダイアログが出る（「Threadsに公開します。取り消せません。」）。押す前は、何も起動していない', dialog.includes('Threadsに公開します。取り消せません。') && internalCalls.length === 0);
    await page.click('#m-cancel');
    check('「やめる」で閉じ、何も起動しない', !(await visible('#modal')) && internalCalls.length === 0);
    await thPlat.locator('[data-act="publish-now"]').click();
    await page.click('#m-ok');
    await page.waitForFunction(() => document.querySelector('#modal').hidden);
    check('「公開する」で、公開が起動される（publish の内部呼び出し）', internalCalls.some((c) => c.name === 'publish' && c.payload.publication_id === pubTh.id && !c.payload.force), JSON.stringify(internalCalls));

    // ── 承認の取り消し ──
    await card.locator('[data-act="unapprove"]').click().catch(() => {});

    // ── 「公開済みの可能性あり」の解決 ──
    await page.click('#alert-btn');
    await page.waitForSelector('#modal:not([hidden])');
    check('赤い帯の「確認する」で、解決画面が開く。確認の文言を入れるまで、どちらのボタンも押せない', (await page.locator('#m-force-ok').isDisabled()) && (await page.locator('#m-res-ok').isDisabled()));
    await page.fill('#m-force', CONFIRM_FORCE.slice(0, -1));
    check('文言が1字足りないと、押せない', await page.locator('#m-force-ok').isDisabled());
    await page.fill('#m-force', ` ${CONFIRM_FORCE} `);
    check('前後の空白は無視して、一致すれば押せる', await page.locator('#m-force-ok').isEnabled());
    await page.fill('#m-res', CONFIRM_RESOLVE);
    check('B：URL が無いと、文言が合っていても押せない。https のURLを入れると押せる', (await page.locator('#m-res-ok').isDisabled()) && await (async () => { await page.fill('#m-url', 'https://www.threads.com/@syudoku_official/post/ABC'); return page.locator('#m-res-ok').isEnabled(); })());
    await page.fill('#m-url', 'https://example.com/not-threads');
    await page.click('#m-res-ok');
    await page.waitForFunction(() => document.querySelector('#m-err').textContent.length > 0);
    check('違うサイトのURLは、サーバーが断り、画面にエラーが出る（閉じない）', (await text('#m-err')).includes('threads') && (await visible('#modal')) && sb._db.sns_publications.find((p) => p.id === 'pub-stuck').status === 'failed', await text('#m-err'));
    await page.fill('#m-url', 'https://www.threads.com/@syudoku_official/post/ABC');
    await page.click('#m-res-ok');
    await page.waitForFunction(() => document.querySelector('#modal').hidden);
    const closed = sb._db.sns_publications.find((p) => p.id === 'pub-stuck');
    check('正しい文言とURLで「公開済みとして閉じる」と、published になり、赤い帯が消える', closed.status === 'published' && closed.permalink.includes('threads.com') && !(await visible('#alert-band')));

    // ── テスト表示 ──
    await page.locator('[data-act="toggle-test"]').first().check();
    await page.waitForFunction(() => document.querySelectorAll(".draft").length === 5);
    check('「テスト表示」をオンにすると、テスト用の行が出る（点線の枠）', (await page.locator('.draft.is-test').count()) === 1);

    // ── まとめて承認して予約（スマホ幅375px）──
    sb._db.sns_posts.push(
      post({ id: 'bulk-1', book_title: 'まとめ本1', hook: 'まとめの見出し1', created_at: new Date(Date.now() - 20000).toISOString() }),
      post({ id: 'bulk-2', book_title: 'まとめ本2', hook: 'まとめの見出し2', created_at: new Date(Date.now() - 21000).toISOString() }),
      post({ id: 'bulk-warn', book_title: 'はみ出しの本', render_warnings: [{ slide: 4 }], created_at: new Date(Date.now() - 22000).toISOString() }),
    );
    await page.click('[data-tab="drafts"]');
    await page.click('[data-act="reload"]');
    await page.waitForSelector('[data-act="bulk-open"]');
    const bulkBtn = page.locator('[data-act="bulk-open"]');
    const bulkBox = await bulkBtn.boundingBox();
    check('「まとめて承認して予約」ボタンが出る（件数つき・44px以上・画面幅に収まる）。はみ出しのある下書きは数えない', /（\d+件）/.test(await bulkBtn.innerText()) && bulkBox.height >= 44 && bulkBox.x >= 0 && bulkBox.x + bulkBox.width <= 375, `${await bulkBtn.innerText()} ${JSON.stringify(bulkBox)}`);
    await bulkBtn.click();
    await page.waitForSelector('#modal .bulkrow');
    const nAll = await page.locator('#modal input[data-bulk]').count();
    check('選択画面: 承認できる下書き（bulk-1・bulk-2 を含む）だけが一覧に出て、最初は全部チェック済み。はみ出しの本は出ない', nAll >= 2 && (await page.locator('#modal input[data-bulk]:checked').count()) === nAll && (await page.locator('#modal input[data-bulk="bulk-1"]').count()) === 1 && !(await page.locator('#modal').innerText()).includes('はみ出しの本'));
    for (const id of await page.locator('#modal input[data-bulk]').evaluateAll((els) => els.map((e) => e.dataset.bulk).filter((i) => !/^bulk-[12]$/.test(i)))) await page.locator('#modal input[data-bulk="' + id + '"]').uncheck();
    const nextLabel = await page.locator('#m-next').innerText();
    check('チェックを外すと、件数が変わる（確認へ（2件））', nextLabel === '確認へ（2件）', nextLabel);
    const modalFit = await page.evaluate(() => { const s = document.querySelector('#modal .sheet').getBoundingClientRect(); return { l: s.left, r: s.right, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, small: [...document.querySelectorAll('#modal button')].filter((e) => e.getBoundingClientRect().height < 43).length, rows: [...document.querySelectorAll('#modal .bulkrow')].every((r) => r.getBoundingClientRect().height >= 44) }; });
    check('選択画面（375px）: 横はみ出しなし・ボタン／行は44px以上', modalFit.l >= 0 && modalFit.r <= 375 && modalFit.sw === modalFit.cw && modalFit.small === 0 && modalFit.rows, JSON.stringify(modalFit));
    await page.click('#m-next');
    await page.waitForSelector('#m-ok');
    const confirmText = await page.locator('#modal').innerText();
    const whens = await page.locator('#modal .when').allInnerTexts();
    check('確認画面: 件数・予約日時（20:00 JST）が出る。Instagram は予約しないと書いてある。まだ何も変わっていない', confirmText.includes('2件を承認し、Threads を予約します') && whens.length === 2 && whens.every((w) => w.includes('20:00') && w.includes('日本時間')) && confirmText.includes('Instagram は予約しません') && sb._db.sns_posts.filter((p) => p.id.startsWith('bulk-')).every((p) => p.status === 'draft'), JSON.stringify(whens));
    check('確認画面（375px）: 横はみ出しなし', await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth && document.querySelector('#modal .sheet').getBoundingClientRect().right <= 375));
    await page.click('#m-back');
    await page.waitForSelector('#modal input[data-bulk]');
    check('「戻る」で選択画面に戻り、選んだ内容が残っている', (await page.locator('#modal input[data-bulk]:checked').count()) === 2);
    await page.click('#m-next');
    await page.waitForSelector('#m-ok');
    await page.click('#m-ok');
    await page.waitForFunction(() => document.getElementById('modal').hidden);
    const bulkRows = sb._db.sns_posts.filter((p) => p.id.startsWith('bulk-'));
    const ths = sb._db.sns_publications.filter((p) => p.post_id.startsWith('bulk-'));
    const jst = (iso) => new Date(new Date(iso).getTime() + 9 * 3600000);
    check('実行すると、2件が承認され、Threads だけが別々の日の 20:00 JST（土曜以外）で予約される', bulkRows.filter((p) => p.status === 'approved').length === 2 && ths.length === 2 && ths.every((p) => p.platform === 'threads' && p.status === 'scheduled' && jst(p.scheduled_at).getUTCHours() === 20 && jst(p.scheduled_at).getUTCMinutes() === 0 && jst(p.scheduled_at).getUTCDay() !== 6) && new Set(ths.map((p) => jst(p.scheduled_at).toISOString().slice(0, 10))).size === 2, JSON.stringify(ths.map((p) => p.scheduled_at)));
    check('実行後: 公開は起動していない（publish の呼び出しなし）', !internalCalls.some((c) => c.name === 'publish' && String(c.payload.post_id || '').startsWith('bulk-')), JSON.stringify(internalCalls.slice(-2)));

    // ── 投稿管理表 ──
    await page.click('[data-tab="table"]');
    await page.waitForSelector('.sum');
    check('投稿管理表: 集計と、期間の切り替えが出る。購読数は未集計', (await page.locator('.sum .c').count()) === 5 && (await text('.sum')).includes('未集計') && (await page.locator('.seg button').count()) === 3);
    const igRow = page.locator('.row', { hasText: '公開済みの本' });
    const thRow = page.locator('.row', { hasText: '止まった本' });
    check('投稿管理表: Instagram の行は、閲覧・リーチが別の欄で、前回からの増え方（+n）が付く', (await igRow.locator('.n[data-l="閲覧"] .v').innerText()) === '1,320' && (await igRow.locator('.n[data-l="閲覧"] .d').innerText()) === '+320' && (await igRow.locator('.n[data-l="リーチ"] .v').innerText()) === '960' && (await igRow.locator('.n[data-l="リーチ"] .d').innerText()) === '+60' && (await igRow.locator('.n[data-l="保存率"] .v').innerText()) === '4.5%');
    check('投稿管理表: Threads の行（スマホ）は、リーチの欄を出さず、閲覧だけ', (await thRow.count()) === 1 && !(await thRow.locator('.n.na').isVisible()) && (await thRow.locator('.n[data-l="リーチ"]:not(.na)').count()) === 0);

    // ── 横はみ出し・タップの大きさ ──
    for (const tab of ['drafts', 'table', 'settings']) {
      await page.click(`[data-tab="${tab}"]`);
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
        small: [...document.querySelectorAll('button, .btn, .tab, input:not([type=checkbox]), textarea')].filter((e) => e.offsetParent && e.getBoundingClientRect().height > 0 && e.getBoundingClientRect().height < 43).map((e) => e.dataset.act || e.className || e.tagName),
      }));
      check(`${tab}（375px）: 横はみ出しなし、ボタン・入力欄は44px以上`, m.sw === m.cw && m.small.length === 0, JSON.stringify(m));
    }
    // ── 前回の結果の表示（sessionStorage）──
    await page.click('[data-tab="table"]');
    await page.waitForSelector('.sum');
    await page.click('[data-tab="settings"]');
    await page.waitForSelector('.panel');
    const cached = await page.evaluate(() => sessionStorage.getItem('snsAdminCache:v1') || '');
    check('各タブの前回の結果が sessionStorage に入る。パスワードは入らない', /drafts:false/.test(cached) && /table:4w:false/.test(cached) && /settings/.test(cached) && !cached.includes('pw-admin'));
    await page.click('[data-tab="drafts"]');
    await page.waitForSelector('.draft');
    // 再読み込み：サーバーの応答を2秒遅らせても、前回の下書きと「更新中…」が先に出る
    await page.route('**/.netlify/functions/sns-admin', async (route) => { await new Promise((r) => setTimeout(r, 2000)); route.continue(); });
    await page.reload();
    await page.waitForSelector('.draft', { timeout: 1500 });
    check('再読み込み：応答を待たずに前回の下書きが出て、「更新中…」が見える', await visible('#updating'));
    await page.waitForFunction(() => document.getElementById('updating').hidden, null, { timeout: 8000 });
    check('最新が取れたら「更新中…」が消え、下書きは出たまま', (await page.locator('.draft').count()) >= 1);
    await page.unroute('**/.netlify/functions/sns-admin');
    await page.click('#logout-btn');
    await page.waitForSelector('#login-section');
    check('ログアウトで、前回の結果とトークンが消える', await page.evaluate(() => !sessionStorage.getItem('snsAdminCache:v1') && !sessionStorage.getItem('adminToken')));

    check('画面のエラー（コンソール・例外）が0件', errors.length === 0, errors.join(' / '));
  } catch (err) {
    check('E2E が途中で止まった', false, `${err.message}\n${(err.stack || '').split('\n').slice(1, 3).join(' / ')}`);
  } finally {
    await browser.close();
    server.close();
  }

  let failed = 0;
  console.log('■ /admin-sns 画面の操作確認（本物の sns-admin ＋ 偽の DB・偽の公開 API。幅375px）');
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `\n        → ${r.detail}` : ''}`);
  }
  console.log(`\n  ${results.filter((r) => r.ok).length}/${results.length} 件 PASS`);
  process.exit(failed ? 1 : 0);
})();
