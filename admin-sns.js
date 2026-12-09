(function () {
  'use strict';

  const API_URL = '/.netlify/functions/sns-admin';
  const TOKEN_KEY = 'adminToken'; // admin.html と共有（ログイン済みならそのまま入れる）
  const PREF_KEY = 'snsAdminPrefs';
  const CACHE_KEY = 'snsAdminCache:v1'; // 各タブの前回の結果（sessionStorage。ログアウト・認証切れで消す。トークンなどの秘密は入れない）

  const params = new URLSearchParams(location.search);
  const MOCK = params.get('mock') === '1';

  // sns-validate.js / sns-admin-actions.js と同じ値（サーバー側が正本。画面は表示と入力補助だけ）
  const THREADS_LINK = 'https://syudoku.com/?utm_source=threads';
  const THREADS_BODY_MAX = 300;
  const HOOK_MAX = 30;
  const MAX_ATTEMPTS = 3;
  const CONFIRM_FORCE = '公開されていないことを、InstagramまたはThreadsで確認しました';
  const CONFIRM_RESOLVE = '公開されていることを確認しました';
  const PLATFORM_LABEL = { instagram: 'Instagram', threads: 'Threads' };

  const state = {
    tab: 'drafts',
    showTest: false,
    period: '4w',
    posts: [],
    alerts: [],
    rows: [],
    summary: null,
    settings: null,
    edits: {}, // 未保存の入力（post_id → 入力内容）。再描画しても消えない
    accept: {}, // 「収まらなくても承認する」のチェック
    sched: {}, // 予約日時の入力（post_id:platform → 'YYYY-MM-DDTHH:mm'）
    conn: {}, // 接続テストの結果
    loaded: { drafts: false, table: false, settings: false },
  };

  // ── 小さな道具 ─────────────────────────────────────────────────────────────
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const len = (s) => Array.from(String(s || '')).length;
  const num = (v) => (v == null ? '—' : Number(v).toLocaleString('ja-JP'));

  function prefs() {
    try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (_) { return {}; }
  }
  function savePrefs(patch) {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(Object.assign(prefs(), patch))); } catch (_) { /* 保存できなくても動く */ }
  }

  const JST = { timeZone: 'Asia/Tokyo' };
  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const p = new Intl.DateTimeFormat('ja-JP', Object.assign({ month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }, JST)).format(d);
    return p;
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ja-JP', Object.assign({ month: 'numeric', day: 'numeric' }, JST)).format(d);
  }
  function fmtFullDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ja-JP', Object.assign({ year: 'numeric', month: 'numeric', day: 'numeric' }, JST)).format(d);
  }

  /** 予約時刻の初期値（sns-admin-actions.js の defaultScheduledAt と同じ。JST の 'YYYY-MM-DDTHH:mm'）。 */
  function defaultSchedule(now) {
    const JST_MS = 9 * 3600000, DAY = 86400000;
    const jst = now.getTime() + JST_MS;
    const dayStart = Math.floor(jst / DAY) * DAY;
    const min = (jst - dayStart) / 60000;
    let t;
    if (min < 720) t = dayStart + 720 * 60000;
    else if (min < 1260) t = dayStart + (Math.floor(min / 15) + 1) * 15 * 60000;
    else t = dayStart + DAY + 720 * 60000;
    return new Date(t).toISOString().slice(0, 16);
  }
  const nowJstInput = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 16);

  let toastTimer = null;
  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = isErr ? 'err' : '';
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, isErr ? 6000 : 3000);
  }

  // ── API ────────────────────────────────────────────────────────────────────
  // ── 各タブの前回の結果（開いたらまずこれを出し、裏で最新を取って差し替える）─────
  // 入れるのは画面に出す表示用のデータだけ。パスワード・アクセストークンの値は、サーバーが返さないので入らない。
  const cacheAll = () => { try { return JSON.parse(sessionStorage.getItem(CACHE_KEY) || '{}') || {}; } catch (_) { return {}; } };
  const cacheKey = (tab) => (tab === 'drafts' ? 'drafts:' + state.showTest : tab === 'table' ? 'table:' + state.period + ':' + state.showTest : 'settings');
  function cacheSet(tab, value) {
    try { const all = cacheAll(); all[cacheKey(tab)] = value; sessionStorage.setItem(CACHE_KEY, JSON.stringify(all)); } catch (_) { /* 保存できなくても動く */ }
  }
  function cacheClear() { try { sessionStorage.removeItem(CACHE_KEY); } catch (_) { /* 何もしない */ } }
  /** 前回の結果があれば state に入れて描画し、true を返す。 */
  function showCached(tab) {
    const c = cacheAll()[cacheKey(tab)];
    if (!c || typeof c !== 'object') return false;
    try {
      if (tab === 'drafts') { state.posts = c.posts || []; state.settings = c.settings || state.settings; setAlerts(c.alerts); renderDrafts(); }
      else if (tab === 'table') { state.rows = c.rows || []; state.summary = c.summary || null; setAlerts(c.alerts); renderTable(); }
      else { state.settings = c.settings; setAlerts(c.alerts); renderSettings(); }
      return true;
    } catch (_) { return false; }
  }
  function setUpdating(on) { const el = $('#updating'); if (el) el.hidden = !on; }

  const token = () => { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) { return ''; } };

  async function api(action, body, bearer) {
    if (MOCK) return window.SNS_MOCK.call(action, body || {});
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (bearer || token()) },
      body: JSON.stringify(Object.assign({ action }, body || {})),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* 本文なし */ }
    if (res.status === 401) {
      const e = new Error('ログインの有効期限が切れました。もう一度ログインしてください。');
      e.status = 401;
      throw e;
    }
    if (!res.ok) {
      const e = new Error(data.error || ('サーバーエラー (' + res.status + ')'));
      e.status = res.status;
      e.data = data;
      throw e;
    }
    return data;
  }

  function errText(err) {
    const list = err && err.data && Array.isArray(err.data.errors) ? err.data.errors : [];
    const detail = list.map((e) => (typeof e === 'string' ? e : (e.message || ''))).filter(Boolean).join(' / ');
    return (err.message || 'エラーが発生しました') + (detail ? '（' + detail + '）' : '');
  }

  // ── 起動・ログイン ─────────────────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', async () => {
    if (MOCK) {
      await new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = '/admin-sns-mock.js';
        s.onload = resolve;
        s.onerror = resolve;
        document.head.appendChild(s);
      });
      $('#mock-bar').hidden = false;
    }
    const p = prefs();
    state.showTest = params.get('test') === '1' || Boolean(p.showTest);
    const wantTab = params.get('tab') || p.tab;
    if (['drafts', 'table', 'settings'].includes(wantTab)) state.tab = wantTab;
    if (['4w', 'month', 'all'].includes(p.period)) state.period = p.period;

    $('#login-form').addEventListener('submit', (e) => {
      e.preventDefault();
      attemptLogin($('#password-input').value);
    });
    $('#logout-btn').addEventListener('click', () => {
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* 何もしない */ }
      cacheClear();
      location.reload();
    });
    $('#tabs-bar').addEventListener('click', (e) => {
      const b = e.target.closest('[data-tab]');
      if (b) switchTab(b.dataset.tab);
    });
    $('#alert-btn').addEventListener('click', () => openResolve(state.alerts[0]));
    $('#main').addEventListener('click', onClick);
    $('#main').addEventListener('input', onInput);
    $('#main').addEventListener('change', onChange);
    window.addEventListener('resize', syncAlertHeight);

    if (MOCK || token()) {
      showDashboard();
      await start();
    }
  });

  async function attemptLogin(password) {
    $('#login-error').textContent = '';
    try {
      // パスワードの確認を兼ねて、最初に表示する下書きと接続状態を同時に取る。取れたものは、start() の読み込みでそのまま使う（同じ呼び出しを2回しない）
      if (state.tab === 'drafts' && !state.showTest) {
        const [data, settings] = await Promise.all([
          api('list_drafts', { include_test: false }, password),
          api('settings_status', {}, password).catch((e) => { if (e.status === 401) throw e; return null; }),
        ]);
        state.preload = { data, settings };
      } else {
        await api('list_drafts', { include_test: false }, password);
      }
      try { sessionStorage.setItem(TOKEN_KEY, password); } catch (_) { /* 何もしない */ }
      showDashboard();
      await start();
    } catch (err) {
      $('#login-error').textContent = err.status === 401 ? 'パスワードが正しくありません' : errText(err);
    }
  }

  function showDashboard() {
    $('#login-section').style.display = 'none';
    $('#dashboard').style.display = 'block';
  }

  async function start() {
    setTabUi();
    await loadTab(state.tab);
    scheduleNextPoll();
    if (MOCK && params.get('demo')) runDemo(params.get('demo'));
  }

  function switchTab(tab) {
    state.tab = tab;
    savePrefs({ tab: tab });
    setTabUi();
    loadTab(tab);
    scheduleNextPoll();
  }

  function setTabUi() {
    $$('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === state.tab)));
    ['drafts', 'table', 'settings'].forEach((t) => { $('#view-' + t).hidden = t !== state.tab; });
    const wide = state.tab === 'table';
    $('#main').classList.toggle('wide', wide);
  }

  async function loadTab(tab) {
    const shown = !state.loaded[tab] && showCached(tab); // 前回の結果をすぐ出し、最新が取れたら差し替える
    if (shown) setUpdating(true);
    try {
      if (tab === 'drafts') await loadDrafts();
      else if (tab === 'table') await loadTable();
      else await loadSettings();
    } catch (err) {
      if (err.status === 401) return onUnauthorized(err);
      if (shown) { toast('最新を取得できませんでした。前回の表示のままです。' + errText(err), true); return; }
      $('#view-' + tab).innerHTML = '<div class="box err"><b>読み込めませんでした</b>' + esc(errText(err)) + '</div><div style="padding:0 14px"><button class="btn secondary" data-act="reload">もう一度読み込む</button></div>';
    } finally {
      if (shown) setUpdating(false);
    }
  }

  function onUnauthorized(err) {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* 何もしない */ }
    cacheClear();
    alert(err.message);
    location.reload();
  }

  // ── 「公開済みの可能性あり」の赤い帯（どのタブでも一番上） ──────────────────
  const isStuck = (pub) => pub && pub.status === 'failed' && (pub.attempts || 0) >= MAX_ATTEMPTS && !pub.external_id;

  function setAlerts(alerts) {
    state.alerts = alerts || [];
    const band = $('#alert-band');
    if (!state.alerts.length) {
      band.hidden = true;
    } else {
      const a = state.alerts[0];
      const more = state.alerts.length > 1 ? '（ほか' + (state.alerts.length - 1) + '件）' : '';
      $('#alert-msg').textContent = '「公開済みの可能性あり」で止まっています：' + (PLATFORM_LABEL[a.platform] || a.platform) + '『' + (a.book_title || '') + '』' + more;
      band.hidden = false;
    }
    syncAlertHeight();
  }
  function syncAlertHeight() {
    const band = $('#alert-band');
    document.documentElement.style.setProperty('--alert-h', band.hidden ? '0px' : band.offsetHeight + 'px');
  }

  // ── タブ1：下書き ──────────────────────────────────────────────────────────
  async function loadDrafts() {
    // 下書きと、媒体ごとの接続状態（Instagram が未接続なら、予約ボタンを無効にする）を同時に取る。接続状態が取れなくても、下書きは出す
    const pre = state.preload && !state.showTest ? state.preload : null;
    state.preload = null;
    const [data, settings] = pre ? [pre.data, pre.settings] : await Promise.all([
      api('list_drafts', { include_test: state.showTest }),
      api('settings_status', {}).catch((e) => { if (e.status === 401) throw e; return null; }),
    ]);
    if (settings) state.settings = settings;
    state.posts = data.posts || [];
    setAlerts(data.alerts);
    state.loaded.drafts = true;
    cacheSet('drafts', { posts: state.posts, alerts: data.alerts || [], settings: state.settings });
    renderDrafts();
  }

  function pubOf(post, platform) {
    return (post.publications || []).find((p) => p.platform === platform) || null;
  }

  function currentEdit(post) {
    const e = state.edits[post.id] || {};
    const body = String(post.threads_text || '').split(THREADS_LINK).join('').trim();
    return {
      hook: e.hook !== undefined ? e.hook : (post.hook || ''),
      caption: e.caption !== undefined ? e.caption : (post.caption || ''),
      hashtags: e.hashtags !== undefined ? e.hashtags : (post.hashtags || []).map((t) => '#' + String(t).replace(/^#/, '')).join(' '),
      threads: e.threads !== undefined ? e.threads : body,
      topic: e.topic !== undefined ? e.topic : (post.threads_topic_tag || ''),
      dirty: Object.keys(e).length > 0,
    };
  }

  // 画像を作っている最中（Cowork の下書きが画像待ち＝needs_render、作成中＝generating）。ready になるまで、承認も編集もできない
  function isBuilding(post) {
    return post.gen_status === 'generating' || post.gen_status === 'needs_render';
  }

  function badgeFor(post) {
    if (isBuilding(post)) return '<span class="badge busy"><span class="spinner" style="width:10px;height:10px;margin-right:4px"></span>画像を作成中</span>';
    if (post.gen_status === 'failed') return '<span class="badge failed">画像の作成に失敗</span>';
    if (post.status === 'approved') return '<span class="badge approved">承認済み</span>';
    if (post.status === 'archived') return '<span class="badge canceled">アーカイブ</span>';
    return '<span class="badge ready">下書き・完成</span>';
  }

  function renderDrafts() {
    const el = $('#view-drafts');
    const posts = state.posts.filter((p) => state.showTest || !p.is_test);
    const count = $('#count-drafts');
    const open = posts.filter((p) => p.status === 'draft').length;
    count.hidden = !open;
    count.textContent = open;

    const bulkN = posts.filter(bulkEligible).length;
    let html = '<div class="toolbar"><label class="toggle"><input type="checkbox" data-act="toggle-test"' + (state.showTest ? ' checked' : '') + '> テスト表示（検証用の行）</label>' +
      '<button class="btn secondary sm" data-act="reload">更新</button></div>' +
      (bulkN ? '<div class="bulkbar"><button class="btn primary big block" data-act="bulk-open">まとめて承認して予約（' + bulkN + '件）</button></div>' : '');
    if (!posts.length) html += '<div class="empty">下書きはまだありません。<br>毎週土曜 10:05 に自動で下書きができます。</div>';
    html += posts.map(cardHtml).join('');
    el.innerHTML = html;
    posts.forEach((p) => updateCard(p.id));
  }

  // まとめて承認できる下書き：下書き・画像が完成・禁止語などの警告なし・画像のはみ出しなし（サーバー側でも、同じ条件を確かめる）
  function bulkEligible(post) {
    return post.status === 'draft' && post.gen_status === 'ready' && !(post.warnings || []).length && !(post.render_warnings || []).length;
  }

  function thumbsHtml(post) {
    const urls = post.image_urls || [];
    const over = new Set((post.render_warnings || []).map((w) => Number(w.slide)));
    if (isBuilding(post)) {
      return '<div class="skeleton"><span class="spinner"></span>画像を作成中です（約1分）。終わると自動で表示されます。</div>';
    }
    if (post.gen_status === 'failed') {
      return '<div class="box err"><b>画像を作成できませんでした</b>' + esc(post.gen_error || '') + '</div>';
    }
    if (!urls.length) return '<div class="skeleton">画像がありません</div>';
    return '<div class="strip" aria-label="画像' + urls.length + '枚（横にスクロール）">' + urls.map((u, i) => {
      const bad = over.has(i + 1);
      return '<div class="th' + (bad ? ' over' : '') + '"><img src="' + esc(u) + '" alt="スライド' + (i + 1) + '" loading="lazy"><span class="no">' + (i + 1) + '/' + urls.length + '</span>' + (bad ? '<span class="ov">文字がはみ出し</span>' : '') + '</div>';
    }).join('') + '</div>';
  }

  function warnHtml(post) {
    let h = '';
    const rw = post.render_warnings || [];
    if (rw.length) {
      h += '<div class="box err"><b>画像に収まらなかったスライドがあります（スライド' + rw.map((w) => esc(w.slide)).join('、') + '）</b>' +
        '文言を短くして保存するか、このまま使うならチェックを入れてください。' +
        (post.status === 'draft' && post.gen_status === 'ready'
          ? '<label><input type="checkbox" data-act="accept-warn" data-post="' + esc(post.id) + '"' + (state.accept[post.id] ? ' checked' : '') + '>収まらなくても承認する</label>' : '') + '</div>';
    }
    const ws = post.warnings || [];
    if (ws.length) {
      h += '<div class="box warn"><b>禁止語・注意（承認前に直してください）</b><ul>' + ws.map((w) => '<li>' + esc(w.message || w) + '</li>').join('') + '</ul></div>';
    }
    return h;
  }

  function cardHtml(post) {
    const e = currentEdit(post);
    const locked = isBuilding(post);
    const editable = post.status !== 'archived' && !locked;
    const id = esc(post.id);
    return '<article class="draft' + (post.is_test ? ' is-test' : '') + '" data-post="' + id + '">' +
      '<div class="d-head"><span class="book">『' + esc(post.book_title || post.source_title || '題名なし') + '』</span>' +
      '<span class="meta">' + esc(post.issue_label || '') + '・' + (post.origin === 'weekly_auto' ? '自動' : '手動') + '</span><span class="sp"></span>' +
      (post.is_test ? '<span class="badge test">テスト</span>' : '') + '<span data-slot="badge">' + badgeFor(post) + '</span></div>' +
      '<div data-slot="warn">' + warnHtml(post) + '</div>' +
      '<div class="hook" data-slot="hook">' + esc(e.hook) + '</div>' +
      thumbsHtml(post) +
      (locked ? '' : '<details class="fields"' + (post.status === 'draft' ? ' open' : '') + '><summary>内容を確認・修正する</summary>' +
        (post.status === 'approved' ? '<p class="note" style="margin-bottom:10px">直して保存すると、承認と予約が取り消されます。</p>' : '') +
        '<div class="field"><label for="hk-' + id + '"><span>見出し（1枚目）</span><span class="counter" data-c="hook"></span></label>' +
        '<input type="text" id="hk-' + id + '" data-f="hook" data-post="' + id + '" value="' + esc(e.hook) + '"' + (editable ? '' : ' disabled') + '>' +
        '<div class="note">見出しを変えると、画像を作り直します（約1分）。</div></div>' +
        '<div class="field"><label for="cp-' + id + '"><span>Instagram キャプション</span><span class="counter" data-c="caption"></span></label>' +
        '<textarea id="cp-' + id + '" data-f="caption" data-post="' + id + '"' + (editable ? '' : ' disabled') + '>' + esc(e.caption) + '</textarea></div>' +
        '<div class="field"><label for="ht-' + id + '"><span>ハッシュタグ（空白区切り）</span><span class="counter" data-c="hashtags"></span></label>' +
        '<input type="text" id="ht-' + id + '" data-f="hashtags" data-post="' + id + '" value="' + esc(e.hashtags) + '"' + (editable ? '' : ' disabled') + '></div>' +
        '<div class="field"><label for="th-' + id + '"><span>Threads 本文</span><span class="counter" data-c="threads"></span></label>' +
        '<textarea id="th-' + id + '" data-f="threads" data-post="' + id + '"' + (editable ? '' : ' disabled') + '>' + esc(e.threads) + '</textarea>' +
        '<div class="fixed">本文にリンクは入れません。公開のあと、自分の投稿への返信として自動で付きます：' + esc(THREADS_LINK) + '</div></div>' +
        '<div class="field"><label for="tp-' + id + '"><span>トピックタグ（1つ）</span></label>' +
        '<input type="text" id="tp-' + id + '" data-f="topic" data-post="' + id + '" value="' + esc(e.topic) + '"' + (editable ? '' : ' disabled') + '></div>' +
        '</details>') +
      (locked ? '' : '<div class="actions" data-slot="actions"></div>') +
      (post.status === 'approved' && !locked ? '<div class="plats" data-slot="plats"></div>' : '') +
      '</article>';
  }

  /** 入力のたびに、残り文字数・ボタンの有効/無効を更新する（再描画はしない）。 */
  function updateCard(postId) {
    const post = state.posts.find((p) => p.id === postId);
    const card = $('[data-post="' + cssId(postId) + '"].draft');
    if (!post || !card) return;
    const e = currentEdit(post);
    const over = {
      hook: len(e.hook) > HOOK_MAX,
      threads: len(e.threads.split(THREADS_LINK).join('').trim()) > THREADS_BODY_MAX,
    };
    const set = (name, text, cls) => { const c = $('[data-c="' + name + '"]', card); if (c) { c.textContent = text; c.className = 'counter ' + (cls || ''); } };
    set('hook', len(e.hook) + ' / ' + HOOK_MAX, over.hook ? 'over' : '');
    const remain = THREADS_BODY_MAX - len(e.threads.split(THREADS_LINK).join('').trim());
    set('threads', remain >= 0 ? '残り ' + remain + ' 字' : remain + ' 字オーバー', remain < 0 ? 'over' : (remain <= 30 ? 'low' : ''));
    set('caption', len(e.caption) + ' 字', '');
    set('hashtags', e.hashtags.split(/[\s,、]+/).filter(Boolean).length + ' 個', '');

    const hasOver = over.hook || over.threads;
    const hasForbidden = (post.warnings || []).length > 0;
    const needAccept = (post.render_warnings || []).length > 0 && !state.accept[post.id];
    const actions = $('[data-slot="actions"]', card);
    if (actions) {
      let h = '';
      if (e.dirty) h += '<div class="dirty-mark">未保存の変更があります' + (hasOver ? '（文字数が上限を超えています）' : '') + '</div>';
      const approvedNote = post.status === 'approved';
      h += '<button class="btn secondary big" data-act="save" data-post="' + esc(post.id) + '"' + (!e.dirty || hasOver ? ' disabled' : '') + '>保存</button>';
      if (post.status === 'draft') {
        const reason = e.dirty ? '先に保存' : hasOver ? '文字数オーバー' : post.gen_status !== 'ready' ? '画像が未完成' : hasForbidden ? '禁止語を直す' : needAccept ? '上のチェックが必要' : '';
        h += '<button class="btn primary big" data-act="approve" data-post="' + esc(post.id) + '"' + (reason ? ' disabled' : '') + '>' + (reason ? '承認（' + reason + '）' : '承認する') + '</button>';
      } else if (approvedNote) {
        h += '<button class="btn secondary big" data-act="unapprove" data-post="' + esc(post.id) + '">承認を取り消す</button>';
      }
      actions.innerHTML = h;
    }
    renderPlats(post, card, hasOver || e.dirty);
  }

  function cssId(id) { return String(id).replace(/"/g, '\\"'); }

  function renderPlats(post, card, blocked) {
    const slot = $('[data-slot="plats"]', card);
    if (!slot) return;
    const keep = {};
    $$('input[data-sched]', slot).forEach((i) => { keep[i.dataset.sched] = i.value; });
    slot.innerHTML = ['instagram', 'threads'].map((pf) => platHtml(post, pf, blocked, keep)).join('');
  }

  function platHtml(post, platform, blocked, keep) {
    const pub = pubOf(post, platform);
    const label = PLATFORM_LABEL[platform];
    const key = post.id + ':' + platform;
    let head = '<b>' + label + '</b>';
    let body = '';
    const status = pub ? pub.status : null;
    const st = state.settings && state.settings.tokens && state.settings.tokens[platform];
    const notReady = st && st.ready === false ? (st.not_ready_message || '') : '';
    if (notReady) blocked = true;
    const noteHtml = notReady ? '<div class="msg red" style="flex:1 1 100%" data-not-ready="' + platform + '">' + esc(notReady) + '</div>' : '';
    const sched = () => {
      const v = (keep && keep[key]) || state.sched[key] || defaultSchedule(new Date());
      return '<div class="field when" style="margin:0"><label for="s-' + esc(key) + '"><span>予約する日時（日本時間）</span></label>' +
        '<input type="datetime-local" id="s-' + esc(key) + '" data-sched="' + esc(key) + '" value="' + esc(v) + '" min="' + nowJstInput() + '"></div>' +
        '<button class="btn primary big" data-act="schedule" data-post="' + esc(post.id) + '" data-platform="' + platform + '"' + (blocked ? ' disabled' : '') + '>予約する</button>' +
        '<button class="btn danger big" data-act="publish-now" data-post="' + esc(post.id) + '" data-platform="' + platform + '"' + (blocked ? ' disabled' : '') + '>今すぐ投稿</button>' + noteHtml;
    };
    if (!pub || status === 'canceled') {
      head += status === 'canceled' ? ' <span class="badge canceled">予約を取り消しました</span>' : ' <span class="badge">未予約</span>';
      body = sched();
    } else if (status === 'scheduled') {
      head += ' <span class="badge scheduled">予約済み ' + esc(fmtDateTime(pub.scheduled_at)) + '</span>';
      body = '<button class="btn secondary big" data-act="cancel" data-pub="' + esc(pub.id) + '">予約を取り消す</button>' +
        '<button class="btn danger big" data-act="publish-now" data-post="' + esc(post.id) + '" data-platform="' + platform + '"' + (blocked ? ' disabled' : '') + '>今すぐ投稿</button>';
    } else if (status === 'publishing') {
      head += ' <span class="badge busy"><span class="spinner" style="width:10px;height:10px;margin-right:4px"></span>公開中</span>';
      body = '<div class="msg">公開しています。完了すると自動で切り替わります。</div>';
    } else if (status === 'published') {
      head += ' <span class="badge published">公開済み ' + esc(fmtDateTime(pub.published_at)) + '</span>' + (pub.permalink ? ' <a href="' + esc(pub.permalink) + '" target="_blank" rel="noopener">投稿を見る ↗</a>' : '');
    } else if (isStuck(pub)) {
      head += ' <span class="badge stuck">公開済みの可能性あり</span>';
      body = '<div class="msg red" style="flex:1 1 100%">自動の再試行を止めました。' + esc(platform === 'instagram' ? 'Instagram' : 'Threads') + 'を開いて、実際に投稿されているか確認してください。</div>' +
        '<button class="btn danger big" data-act="resolve" data-pub="' + esc(pub.id) + '">確認して解決する</button>';
    } else if (status === 'failed') {
      head += ' <span class="badge failed">失敗（' + (pub.attempts || 0) + '/' + MAX_ATTEMPTS + '）</span>';
      body = '<div class="msg" style="flex:1 1 100%">自動で再試行します。' + esc(pub.error_message || '') + '</div>' +
        '<button class="btn secondary big" data-act="cancel" data-pub="' + esc(pub.id) + '">予約を取り消す</button>';
    }
    return '<div class="plat" data-platform="' + platform + '"><div class="plat-h">' + head + '</div><div class="plat-body">' + body + '</div></div>';
  }

  // ── イベント ───────────────────────────────────────────────────────────────
  function onInput(e) {
    const t = e.target;
    if (t.dataset.sched) { state.sched[t.dataset.sched] = t.value; return; }
    if (!t.dataset.f) return;
    const post = state.posts.find((p) => p.id === t.dataset.post);
    if (!post) return;
    const base = currentEditBase(post);
    const ed = state.edits[post.id] || (state.edits[post.id] = {});
    ed[t.dataset.f] = t.value;
    if (ed[t.dataset.f] === base[t.dataset.f]) delete ed[t.dataset.f];
    if (!Object.keys(ed).length) delete state.edits[post.id];
    if (t.dataset.f === 'hook') {
      const h = $('[data-post="' + cssId(post.id) + '"] [data-slot="hook"]');
      if (h) h.textContent = t.value;
    }
    updateCard(post.id);
  }
  function currentEditBase(post) {
    const saved = state.edits[post.id];
    delete state.edits[post.id];
    const b = currentEdit(post);
    if (saved) state.edits[post.id] = saved;
    return b;
  }

  function onChange(e) {
    const t = e.target;
    if (t.dataset.act === 'toggle-test') {
      state.showTest = t.checked;
      savePrefs({ showTest: state.showTest });
      (state.tab === 'drafts' ? loadDrafts() : loadTable()).catch((err) => toast(errText(err), true));
    } else if (t.dataset.act === 'accept-warn') {
      state.accept[t.dataset.post] = t.checked;
      updateCard(t.dataset.post);
    }
  }

  async function onClick(e) {
    const b = e.target.closest('[data-act]');
    if (!b || b.tagName === 'INPUT') return;
    const act = b.dataset.act;
    const post = state.posts.find((p) => p.id === b.dataset.post);
    try {
      if (act === 'reload') await loadTab(state.tab);
      else if (act === 'save') await doSave(post);
      else if (act === 'approve') await doAction(b, 'approve', { post_id: post.id, accept_render_warnings: Boolean(state.accept[post.id]) }, '承認しました。');
      else if (act === 'unapprove') await doAction(b, 'unapprove', { post_id: post.id }, '承認を取り消しました。');
      else if (act === 'schedule') await doSchedule(b, post);
      else if (act === 'publish-now') openPublishNow(post, b.dataset.platform);
      else if (act === 'cancel') await doAction(b, 'cancel_schedule', { publication_id: b.dataset.pub }, '予約を取り消しました。');
      else if (act === 'resolve') openResolve(findPubAlert(b.dataset.pub));
      else if (act === 'bulk-open') openBulkSelect();
      else if (act === 'csv') downloadCsv();
      else if (act === 'period') { state.period = b.dataset.p; savePrefs({ period: state.period }); await loadTable(); }
      else if (act === 'conn') await doConnTest(b.dataset.platform);
    } catch (err) {
      if (err.status === 401) return onUnauthorized(err);
      toast(errText(err), true);
      if (b.disabled === false) loadTab(state.tab).catch(() => {});
    }
  }

  async function withBusy(btn, fn) {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '処理中…';
    try { return await fn(); } finally { btn.disabled = false; btn.textContent = label; }
  }

  async function doAction(btn, action, body, okMsg) {
    await withBusy(btn, async () => {
      const r = await api(action, body);
      toast(okMsg);
      await loadDrafts();
      return r;
    });
  }

  async function doSave(post) {
    const e = state.edits[post.id];
    if (!e) return;
    const patch = {};
    if (e.caption !== undefined) patch.caption = e.caption;
    if (e.hashtags !== undefined) patch.hashtags = e.hashtags.split(/[\s,、]+/).filter(Boolean).map((t) => t.replace(/^#/, ''));
    if (e.threads !== undefined) patch.threads_text = e.threads;
    if (e.topic !== undefined) patch.threads_topic_tag = e.topic;
    if (e.hook !== undefined) {
      patch.hook = e.hook;
      patch.slides = (post.slides || []).map((s, i) => (i === 0 ? Object.assign({}, s, { headline: e.hook }) : s));
    }
    const btn = $('[data-post="' + cssId(post.id) + '"] [data-act="save"]');
    await withBusy(btn, async () => {
      const r = await api('update_draft', { post_id: post.id, patch: patch });
      delete state.edits[post.id];
      delete state.accept[post.id];
      toast(r.approvalRevoked ? '保存しました。承認と予約を取り消しました。' : r.rendering ? '保存しました。画像を作り直しています。' : '保存しました。');
      await loadDrafts();
    });
  }

  async function doSchedule(btn, post) {
    const platform = btn.dataset.platform;
    const key = post.id + ':' + platform;
    const v = state.sched[key] || ($('input[data-sched="' + cssId(key) + '"]') || {}).value;
    if (!v) return toast('予約する日時を入れてください。', true);
    await doAction(btn, 'schedule', { post_id: post.id, platform: platform, scheduled_at: v + ':00+09:00' }, PLATFORM_LABEL[platform] + 'を予約しました。');
  }

  // ── ダイアログ ─────────────────────────────────────────────────────────────
  function openModal(html) {
    const m = $('#modal');
    m.innerHTML = '<div class="sheet" role="dialog" aria-modal="true">' + html + '</div>';
    m.hidden = false;
    m.onclick = (ev) => { if (ev.target === m) closeModal(); };
    return m;
  }
  function closeModal() { const m = $('#modal'); m.hidden = true; m.innerHTML = ''; }

  function openPublishNow(post, platform) {
    const label = PLATFORM_LABEL[platform];
    const m = openModal('<h2>' + esc(label) + 'に今すぐ公開しますか？</h2>' +
      '<p><b>' + esc(label) + 'に公開します。取り消せません。</b></p>' +
      '<p class="sub">『' + esc(post.book_title || '') + '』' + esc(post.issue_label || '') + '。公開の予約があっても、これを押すと今すぐ公開されます。</p>' +
      '<div class="err" id="m-err"></div>' +
      '<div class="btns"><button class="btn secondary big" id="m-cancel">やめる</button><button class="btn danger big" id="m-ok">公開する</button></div>');
    $('#m-cancel', m).onclick = closeModal;
    $('#m-ok', m).onclick = async (ev) => {
      try {
        await withBusy(ev.target, async () => {
          const r = await api('publish_now', { post_id: post.id, platform: platform, confirm: true });
          closeModal();
          toast(r.started === false ? (r.note || '15分以内に公開されます。') : label + 'の公開を始めました。');
          await loadDrafts();
        });
      } catch (err) { $('#m-err', m).textContent = errText(err); }
    };
  }

  // ── まとめて承認して予約（選ぶ → 確認 → 実行）。Threads を、次の空いている日の 20:00（日本時間）に1本ずつ。土曜は除く ──
  const BULK_MAX = 10;
  function openBulkSelect(checked) {
    const list = state.posts.filter((p) => (state.showTest || !p.is_test) && bulkEligible(p)).slice(0, BULK_MAX);
    if (!list.length) return toast('まとめて承認できる下書きがありません。', true);
    const on = checked || list.map((p) => p.id);
    const m = openModal('<h2>まとめて承認して予約</h2>' +
      '<p class="sub">承認できる下書き（画像が完成・禁止語の警告なし・画像のはみ出しなし）です。選んだものを承認し、Threads を予約します。</p>' +
      '<div class="bulklist">' + list.map((p) => '<label class="bulkrow"><input type="checkbox" data-bulk="' + esc(p.id) + '"' + (on.indexOf(p.id) !== -1 ? ' checked' : '') + '>' +
        '<span><b>『' + esc(p.book_title || p.source_title || '題名なし') + '』</b> ' + esc(p.issue_label || '') + (p.is_test ? ' <span class="badge test">テスト</span>' : '') + '<br><span class="sub">' + esc(p.hook || '') + '</span></span></label>').join('') + '</div>' +
      '<div class="err" id="m-err"></div>' +
      '<div class="btns"><button class="btn secondary big" id="m-cancel">やめる</button><button class="btn primary big" id="m-next">確認へ</button></div>');
    const sel = () => $$('input[data-bulk]:checked', m).map((i) => i.dataset.bulk);
    const sync = () => { const n = sel().length; const b = $('#m-next', m); b.disabled = !n; b.textContent = n ? '確認へ（' + n + '件）' : '1件以上選んでください'; };
    $$('input[data-bulk]', m).forEach((i) => i.addEventListener('change', sync));
    sync();
    $('#m-cancel', m).onclick = closeModal;
    $('#m-next', m).onclick = async (ev) => {
      const ids = sel();
      try {
        await withBusy(ev.target, async () => {
          const r = await api('bulk_plan', { post_ids: ids });
          openBulkConfirm(ids, r.plan);
        });
      } catch (err) { if (err.status === 401) return onUnauthorized(err); $('#m-err', m).textContent = errText(err); }
    };
  }

  function openBulkConfirm(ids, plan) {
    const ok = plan.filter((x) => x.eligible);
    const ng = plan.filter((x) => !x.eligible);
    const m = openModal('<h2>この内容で、承認して予約しますか？</h2>' +
      '<p><b>' + ok.length + '件を承認し、Threads を予約します。</b>（Instagram は予約しません。予約は、あとで1件ずつ取り消せます）</p>' +
      '<div class="bulklist">' + ok.map((x) => '<div class="bulkrow confirm"><span><b>『' + esc(x.book_title) + '』</b><br><span class="when">' + esc(fmtDateTime(x.scheduled_at)) + '（日本時間）</span></span></div>').join('') + '</div>' +
      (ng.length ? '<div class="box warn"><b>次の下書きは、まとめては扱えません</b><ul>' + ng.map((x) => '<li>『' + esc(x.book_title) + '』：' + esc(x.reason) + '</li>').join('') + '</ul></div>' : '') +
      '<p class="sub">ルール：次の空いている日の 20:00（日本時間）に1本ずつ。土曜は除く。すでに Threads の予約がある日は飛ばします。</p>' +
      '<div class="err" id="m-err"></div>' +
      '<div class="btns"><button class="btn secondary big" id="m-back">戻る</button><button class="btn primary big" id="m-ok"' + (ok.length ? '' : ' disabled') + '>承認して予約する（' + ok.length + '件）</button></div>');
    $('#m-back', m).onclick = () => openBulkSelect(ids);
    $('#m-ok', m).onclick = async (ev) => {
      try {
        await withBusy(ev.target, async () => {
          const r = await api('bulk_approve_schedule', { post_ids: ok.map((x) => x.post_id), confirm: true, expected: ok.map((x) => ({ post_id: x.post_id, scheduled_at: x.scheduled_at })) });
          const bad = r.results.filter((x) => !x.ok);
          if (bad.length) {
            openModal('<h2>' + r.scheduled + '件を予約しました（' + bad.length + '件は失敗）</h2>' +
              '<div class="box warn"><ul>' + bad.map((x) => '<li>『' + esc(x.book_title) + '』：' + esc(x.error) + '</li>').join('') + '</ul></div>' +
              '<div class="btns"><button class="btn primary big" id="m-cancel">閉じる</button></div>');
            $('#m-cancel').onclick = closeModal;
          } else {
            closeModal();
            toast(r.scheduled + '件を承認して、Threads を予約しました。');
          }
          await loadDrafts();
        });
      } catch (err) { if (err.status === 401) return onUnauthorized(err); $('#m-err', m).textContent = errText(err); }
    };
  }

  function findPubAlert(pubId) {
    const a = state.alerts.find((x) => x.publication_id === pubId);
    if (a) return a;
    for (const p of state.posts) {
      const pub = (p.publications || []).find((x) => x.id === pubId);
      if (pub) return { publication_id: pub.id, platform: pub.platform, post_id: p.id, book_title: p.book_title, error_message: pub.error_message, attempts: pub.attempts };
    }
    return null;
  }

  function phraseBlock(id, phrase) {
    return '<div class="phrase">' + esc(phrase) + '</div>' +
      '<input type="text" id="' + id + '" autocomplete="off" autocapitalize="off" placeholder="上の文を、そのまま入力" style="width:100%;min-height:44px;padding:10px 12px;border:1px solid var(--border);border-radius:8px">' +
      '<div class="okmark" id="' + id + '-mark">まだ一致していません</div>';
  }

  function openResolve(alert) {
    if (!alert) return;
    const label = PLATFORM_LABEL[alert.platform] || alert.platform;
    const m = openModal('<h2>「公開済みの可能性あり」を解決する</h2>' +
      '<p><b>' + esc(label) + '『' + esc(alert.book_title || '') + '』</b></p>' +
      '<p class="sub">' + esc(alert.error_message || '処理が途中で止まりました。') + '</p>' +
      '<p>まず ' + esc(label) + ' を開いて、<b>この投稿が実際に出ているか</b>を確認してください。確認する前に、どちらも押さないでください。</p>' +
      '<div class="opt"><h3>A. 投稿は出ていなかった → もう一度公開する</h3>' +
      '<p class="sub">二重投稿を防ぐため、確認した証拠として次の文を入力してください。</p>' +
      phraseBlock('m-force', CONFIRM_FORCE) +
      '<button class="btn danger big block" id="m-force-ok" disabled>もう一度公開する</button></div>' +
      '<div class="opt"><h3>B. 投稿は出ていた → 公開済みとして閉じる</h3>' +
      '<p class="sub">再投稿はしません。投稿のURLと、次の文を入力してください。</p>' +
      '<div class="field"><label for="m-url"><span>投稿のURL（' + (alert.platform === 'instagram' ? 'instagram.com' : 'threads.com / threads.net') + '）</span></label>' +
      '<input type="url" id="m-url" inputmode="url" placeholder="https://"></div>' +
      phraseBlock('m-res', CONFIRM_RESOLVE) +
      '<button class="btn primary big block" id="m-res-ok" disabled>公開済みとして閉じる</button></div>' +
      '<div class="err" id="m-err"></div>' +
      '<div class="btns"><button class="btn secondary big" id="m-cancel">あとで</button></div>');
    const bind = (inputId, phrase, btnId, extra) => {
      const inp = $('#' + inputId, m);
      const sync = () => {
        const ok = inp.value.trim() === phrase;
        const mark = $('#' + inputId + '-mark', m);
        mark.textContent = ok ? '✓ 一致しました' : (inp.value ? '一致していません（一字ずつ、そのまま）' : 'まだ一致していません');
        mark.className = 'okmark' + (ok ? ' ok' : '');
        $('#' + btnId, m).disabled = !(ok && (!extra || extra()));
      };
      inp.addEventListener('input', sync);
      return sync;
    };
    bind('m-force', CONFIRM_FORCE, 'm-force-ok');
    const syncRes = bind('m-res', CONFIRM_RESOLVE, 'm-res-ok', () => /^https:\/\//.test($('#m-url', m).value.trim()));
    $('#m-url', m).addEventListener('input', syncRes);
    $('#m-cancel', m).onclick = closeModal;
    const run = (btnId, action, body, okMsg) => {
      $('#' + btnId, m).onclick = async (ev) => {
        try {
          await withBusy(ev.target, async () => {
            await api(action, body());
            closeModal();
            toast(okMsg);
            await loadTab(state.tab);
          });
        } catch (err) { $('#m-err', m).textContent = errText(err); }
      };
    };
    run('m-force-ok', 'force_republish', () => ({ publication_id: alert.publication_id, platform: alert.platform, confirm_text: $('#m-force', m).value.trim() }), '再実行を開始しました。');
    run('m-res-ok', 'resolve_as_published', () => ({ publication_id: alert.publication_id, platform: alert.platform, confirm_text: $('#m-res', m).value.trim(), permalink: $('#m-url', m).value.trim() }), '公開済みとして閉じました。');
  }

  // ── 5秒ごとの状態の取り直し ───────────────────────────────────────────────
  let pollTimer = null;
  function scheduleNextPoll() {
    clearTimeout(pollTimer);
    if (MOCK) return;
    pollTimer = setTimeout(poll, state.tab === 'drafts' ? 5000 : 30000);
  }
  async function poll() {
    try {
      if (!document.hidden && $('#modal').hidden) {
        const data = await api('poll_status', { include_test: state.showTest });
        setAlerts(data.alerts);
        if (state.tab === 'drafts') applyPoll(data);
      }
    } catch (err) {
      if (err.status === 401) return onUnauthorized(err);
    }
    scheduleNextPoll();
  }
  function applyPoll(data) {
    let reload = false;
    (data.posts || []).forEach((np) => {
      const op = state.posts.find((p) => p.id === np.id);
      if (!op) { reload = true; return; }
      if (op.gen_status !== np.gen_status || op.status !== np.status) reload = true;
      op.publications = np.publications || op.publications;
    });
    if (reload && !Object.keys(state.edits).length) return loadDrafts().catch(() => {});
    state.posts.forEach((p) => updateCard(p.id));
  }

  // ── タブ2：投稿管理表 ──────────────────────────────────────────────────────
  async function loadTable() {
    const data = await api('list_publications', { include_test: state.showTest, period: state.period });
    state.rows = data.rows || [];
    state.summary = data.summary || null;
    setAlerts(data.alerts);
    state.loaded.table = true;
    cacheSet('table', { rows: state.rows, summary: state.summary, alerts: data.alerts || [] });
    renderTable();
  }

  const ratio = (a, b) => (a == null || !b ? null : a / b);
  const pct = (r) => (r == null ? '—' : (r * 100).toFixed(1) + '%');
  function delta(latest, prev, key) {
    if (!latest || latest[key] == null || !prev || prev[key] == null) return '';
    const d = latest[key] - prev[key];
    return '<span class="d' + (d === 0 ? ' zero' : '') + '">' + (d > 0 ? '+' : '') + d.toLocaleString('ja-JP') + '</span>';
  }
  function metric(label, latest, prev, key) {
    return '<div class="n" data-l="' + label + '"><span class="v">' + num(latest && latest[key]) + '</span>' + delta(latest, prev, key) + '</div>';
  }

  function renderTable() {
    const el = $('#view-table');
    const s = state.summary || {};
    const periodBtn = (p, l) => '<button data-act="period" data-p="' + p + '" aria-pressed="' + (state.period === p) + '">' + l + '</button>';
    const sub = s.subscribers || {};
    const subTxt = (v) => (v == null ? '—' : num(v));
    let html = '<div class="toolbar"><div class="seg">' + periodBtn('4w', '直近4週') + periodBtn('month', '今月') + periodBtn('all', '全期間') + '</div>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><label class="toggle"><input type="checkbox" data-act="toggle-test"' + (state.showTest ? ' checked' : '') + '> テスト表示</label>' +
      '<button class="btn secondary sm" data-act="csv">CSVダウンロード</button></div></div>' +
      '<div class="sum">' +
      '<div class="c"><div class="k">投稿数</div><div class="v">' + num(s.posts) + '</div><div class="s">公開済みの数</div></div>' +
      '<div class="c"><div class="k">合計リーチ</div><div class="v">' + num(s.reach) + '</div><div class="s">Instagram</div></div>' +
      '<div class="c"><div class="k">平均保存率</div><div class="v">' + pct(s.save_rate) + '</div><div class="s">保存 ÷ リーチ</div></div>' +
      '<div class="c"><div class="k">Threads → syudoku.com</div><div class="v">' + num(s.syudoku_clicks) + '</div><div class="s">クリック（期間内）</div></div>' +
      '<div class="c"><div class="k">期間内の購読数</div><div class="v">' + subTxt(sub.instagram) + ' / ' + subTxt(sub.threads) + '</div><div class="s">Instagram / Threads' + (sub.instagram == null && sub.threads == null ? '（未集計）' : '') + '</div></div>' +
      '</div>';
    const rows = state.rows.filter((r) => state.showTest || !r.is_test);
    if (!rows.length) {
      html += '<div class="empty">この期間に公開した投稿はありません。</div>';
    } else {
      html += '<div class="tbl-head"><span>投稿日</span><span>本</span><span>号</span><span>媒体</span><span>状態</span><span>リンク</span><span>閲覧</span><span>リーチ</span><span>いいね</span><span>保存</span><span>シェア</span><span>返信</span><span>クリック</span><span>プロフ遷移</span><span>保存率</span><span>プロフ遷移率</span></div>';
      html += rows.map(rowHtml).join('');
    }
    el.innerHTML = html;
  }

  function rowHtml(r) {
    const i = r.latest || {};
    const pv = r.previous || null;
    const statusBadge = isStuck(r) ? '<span class="badge stuck">公開済みの可能性あり</span>'
      : '<span class="badge ' + (r.status === 'published' ? 'published' : r.status === 'failed' ? 'failed' : r.status === 'scheduled' ? 'scheduled' : '') + '">' + esc({ published: '公開済み', scheduled: '予約済み', publishing: '公開中', failed: '失敗', canceled: '取り消し' }[r.status] || r.status) + '</span>';
    return '<div class="row' + (r.is_test ? ' is-test' : '') + '"><div class="top">' +
      '<span>' + esc(fmtDate(r.published_at || r.scheduled_at)) + '</span>' +
      '<span class="bk">' + (r.is_test ? '<span class="badge test">テスト</span> ' : '') + '『' + esc(r.book_title || '') + '』</span>' +
      '<span>' + esc(r.issue_label || '') + '</span>' +
      '<span>' + esc(PLATFORM_LABEL[r.platform]) + '</span>' +
      '<span>' + statusBadge + '</span>' +
      '<span>' + (r.permalink ? '<a href="' + esc(r.permalink) + '" target="_blank" rel="noopener">開く ↗</a>' : '—') + '</span></div>' +
      '<div class="nums">' +
      metric('閲覧', i, pv, 'views') +
      (r.platform === 'instagram' ? metric('リーチ', i, pv, 'reach') : '<div class="n na" data-l="リーチ"><span class="v">—</span></div>') +
      metric('いいね', i, pv, 'likes') + metric('保存', i, pv, 'saves') + metric('シェア', i, pv, 'shares') + metric('返信', i, pv, 'replies') +
      metric('クリック', i, pv, 'clicks') + metric('プロフ遷移', i, pv, 'profile_visits') +
      '<div class="n" data-l="保存率"><span class="v">' + pct(ratio(i.saves, i.reach)) + '</span></div>' +
      '<div class="n" data-l="プロフ遷移率"><span class="v">' + pct(ratio(i.profile_visits, i.reach)) + '</span></div>' +
      '</div></div>';
  }

  function downloadCsv() {
    const head = ['投稿日', '本', '号', '媒体', '状態', 'リンク', '閲覧', 'リーチ', 'いいね', '保存', 'シェア', '返信', 'クリック', 'プロフ遷移', '保存率', 'プロフ遷移率'];
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [head.map(q).join(',')];
    state.rows.filter((r) => state.showTest || !r.is_test).forEach((r) => {
      const i = r.latest || {};
      lines.push([fmtFullDate(r.published_at), r.book_title, r.issue_label, PLATFORM_LABEL[r.platform], r.status, r.permalink || '',
        i.views, i.reach, i.likes, i.saves, i.shares, i.replies, i.clicks, i.profile_visits, pct(ratio(i.saves, i.reach)), pct(ratio(i.profile_visits, i.reach))].map(q).join(','));
    });
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'shudoku-sns-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ── タブ3：設定 ────────────────────────────────────────────────────────────
  async function loadSettings() {
    const data = await api('settings_status', {});
    state.settings = data;
    setAlerts(data.alerts);
    state.loaded.settings = true;
    cacheSet('settings', { settings: data, alerts: data.alerts || [] });
    renderSettings();
  }

  function renderSettings() {
    const t = (state.settings && state.settings.tokens) || {};
    let html = '<div style="height:12px"></div>';
    ['instagram', 'threads'].forEach((pf) => {
      const x = t[pf] || {};
      const left = x.days_left;
      const cls = left != null && left <= 14 ? 'red' : '';
      const c = state.conn[pf];
      html += '<div class="panel"><h2>' + PLATFORM_LABEL[pf] + (x.set ? ' <span class="badge ready">トークン設定済み</span>' : ' <span class="badge failed">未設定</span>') + '</h2>' +
        '<dl class="kv"><dt>有効期限</dt><dd class="' + cls + '">' + (x.expires_at ? esc(fmtFullDate(x.expires_at)) + '（あと' + (left == null ? '?' : left) + '日）' : '—') + '</dd>' +
        '<dt>最終更新</dt><dd>' + (x.updated_at ? esc(fmtDateTime(x.updated_at)) : '—') + '</dd>' +
        '<dt>自動更新</dt><dd>毎週月曜 04:10（期限が近いときだけメール）</dd></dl>' +
        '<button class="btn secondary big block" data-act="conn" data-platform="' + pf + '"' + (x.set ? '' : ' disabled') + '>接続テスト</button>' +
        '<div class="conn' + (c ? (c.ok ? ' ok' : ' ng') : '') + '" id="conn-' + pf + '">' + (c ? esc(c.text) : '') + '</div></div>';
    });
    html += '<p class="note" style="padding:0 4px 20px">トークンの値は、この画面には表示しません。</p>';
    $('#view-settings').innerHTML = html;
  }

  async function doConnTest(platform) {
    const out = $('#conn-' + platform);
    out.className = 'conn';
    out.textContent = '確認しています…';
    try {
      const r = await api('connection_test', { platform: platform });
      state.conn[platform] = { ok: true, text: '✓ 接続できました：@' + (r.username || r.name || r.id) };
    } catch (err) {
      if (err.status === 401) return onUnauthorized(err);
      state.conn[platform] = { ok: false, text: '✗ 接続できませんでした：' + errText(err) };
    }
    renderSettings();
  }

  // ── 見本（?mock=1&demo=…）：スクリーンショット用にダイアログを開く ──────────
  function runDemo(name) {
    if (name === 'publish-now') {
      const post = state.posts.find((p) => p.status === 'approved') || state.posts[0];
      openPublishNow(post, 'threads');
    } else if (name === 'resolve') {
      openResolve(state.alerts[0]);
    } else if (name === 'resolve-filled') {
      openResolve(state.alerts[0]);
      const f = $('#m-force');
      f.value = CONFIRM_FORCE;
      f.dispatchEvent(new Event('input'));
    }
  }
})();
