/**
 * i18n-ui.js — 多言語化のブラウザ側（外部ファイル。CSP が inline script を許さないため）
 *  1) window.shudokuI18n … ページに埋め込まれた #i18n-data（文言）を読む。script.js などが使う
 *  2) 言語切替メニューの開閉（リンク自体はビルド時に決まっているので、JS が無くても移動できる）
 *  3) 日本語ページだけ：初回訪問で navigator.language が ja 以外のとき、閉じられる案内バナーを出す
 *     （言語の自動リダイレクトはしない。閉じた状態は localStorage に保存。失敗しても動作は続ける）
 */
(function () {
  'use strict';

  var data = { locale: 'ja', lang: 'ja', strings: {}, banner: null };
  try {
    var el = document.getElementById('i18n-data');
    if (el) data = JSON.parse(el.textContent) || data;
  } catch (e) { /* 文言が読めなくても、日本語の既定値で動く */ }

  function format(str, vars) {
    if (!vars) return str;
    Object.keys(vars).forEach(function (k) { str = str.split('{' + k + '}').join(String(vars[k])); });
    return str;
  }

  window.shudokuI18n = {
    locale: data.locale,
    lang: data.lang,
    isJa: data.locale === 'ja',
    // t(キー, 既定の日本語, 差し込み)。キーが無ければ既定の日本語を返す
    t: function (key, fallback, vars) {
      var s = data.strings && data.strings[key];
      return format(typeof s === 'string' ? s : fallback, vars);
    }
  };

  // ── 言語切替メニュー ──────────────────────────────────────────────────────
  function initSwitcher() {
    var btn = document.getElementById('lang-switch-btn');
    var menu = document.getElementById('lang-switch-menu');
    if (!btn || !menu) return;

    function open() {
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    }
    function close() {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (menu.hidden) { open(); } else { close(); }
    });
    document.addEventListener('click', function (e) {
      if (!e.target.closest('#lang-switch')) close();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !menu.hidden) { close(); btn.focus(); }
    });
  }

  // ── 初回訪問の案内バナー（日本語ページのみ） ──────────────────────────────
  var BANNER_KEY = 'shudoku_lang_banner_closed';

  function pickLocale(lang) {
    var l = String(lang || '').toLowerCase();
    if (!l || l.indexOf('ja') === 0) return null;
    if (l.indexOf('zh') === 0) {
      return /^zh-(tw|hk|mo|hant)/.test(l) ? 'zh-Hant' : 'zh-Hans';
    }
    if (l.indexOf('ko') === 0) return 'ko';
    return 'en'; // ja・zh・ko 以外は英語を案内する
  }

  function initBanner() {
    if (!data.banner || document.documentElement.lang !== 'ja') return;
    try { if (localStorage.getItem(BANNER_KEY) === '1') return; } catch (e) { /* 読めなければ表示する */ }

    var langs = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language];
    var target = null;
    for (var i = 0; i < langs.length; i++) {
      var l = String(langs[i] || '').toLowerCase();
      if (l.indexOf('ja') === 0) return; // 一番優先の言語が日本語なら出さない
      target = pickLocale(langs[i]);
      if (target) break;
    }
    if (!target || !data.banner[target]) return;
    var info = data.banner[target];

    var bar = document.createElement('div');
    bar.className = 'lang-banner';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', info.question);
    bar.setAttribute('lang', target === 'zh-Hant' ? 'zh-Hant' : target === 'zh-Hans' ? 'zh-Hans' : target);

    var text = document.createElement('span');
    text.className = 'lang-banner__text';
    text.textContent = info.question;

    var link = document.createElement('a');
    link.className = 'lang-banner__go';
    link.href = info.href;
    link.textContent = info.go;

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'lang-banner__close';
    closeBtn.setAttribute('aria-label', info.close);
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', function () {
      try { localStorage.setItem(BANNER_KEY, '1'); } catch (e) { /* 保存できなくても閉じる */ }
      if (bar.parentNode) bar.parentNode.removeChild(bar);
    });

    bar.appendChild(text);
    bar.appendChild(link);
    bar.appendChild(closeBtn);
    document.body.appendChild(bar);
  }

  function start() {
    initSwitcher();
    initBanner();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
