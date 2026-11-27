/**
 * book-tilt.js — カバー画像の「少しだけ回る」3D演出（素の JS・ライブラリなし）
 *
 * 構造（style.css の「book-tilt」の節と対）:
 *   .book-tilt（外枠・イベントを受ける・回さない）
 *     └ .book-tilt__inner（実際に回る）
 *          ├ img
 *          └ .book-tilt__gloss
 *   .book-tilt--card … 一覧のカード（スマホはスクロール連動）
 *   .book-tilt--hero … メイン表紙（スマホは表示されたとき一度だけ回る）
 *
 * 動き
 *   PC（hover: hover かつ pointer: fine）… カーソルに追従（rAF の中で lerp）。離すと 600ms で戻る。
 *                                          キーボードフォーカスで rotateY -6deg に固定。
 *   スマホ・タブレット（hover: none）…… カード：画面中央からの縦のズレに比例して回る（IntersectionObserver ＋ rAF）。
 *                                          メイン表紙：50%入ったとき一度だけ回る。touchmove・ジャイロは使わない。
 *   視差効果を減らす … 回転・スクロール連動・登場をすべて止める。
 *
 * 数値はすべて style.css の :root（--tilt-*）。ここには書かない。
 * イベントリスナーは document にまとめて付ける（カードごとには付けない）。
 * アニメーションさせるのは transform と opacity（と、それを動かす CSS 変数）だけ。
 */
(function () {
  'use strict';

  if (!window.matchMedia || !window.requestAnimationFrame) return;

  var root = document.documentElement;
  var mqHover = window.matchMedia('(hover: hover) and (pointer: fine)');
  var mqTouch = window.matchMedia('(hover: none)');
  var mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');

  // ── 設定（CSS 変数から読む） ──────────────────────────────────────────────
  var cfg = {};
  function readConfig() {
    var cs = window.getComputedStyle(root);
    var n = function (name, fallback) {
      var v = parseFloat(cs.getPropertyValue(name));
      return isNaN(v) ? fallback : v;
    };
    cfg = {
      rotY: n('--tilt-pc-rotate-y', 8),
      rotX: n('--tilt-pc-rotate-x', 5),
      scale: n('--tilt-pc-scale', 1.03),
      lift: n('--tilt-pc-lift', 10),
      lerp: n('--tilt-pc-lerp', 0.12),
      release: n('--tilt-release-duration', 600),
      focusRotY: n('--tilt-focus-rotate-y', -6),
      scrollRotY: n('--tilt-scroll-rotate-y', 5),
      scrollRotX: n('--tilt-scroll-rotate-x', 2),
      glossShift: n('--tilt-gloss-shift', 25),
      shadowShift: n('--tilt-shadow-shift', 10)
    };
  }
  readConfig();

  // ── 状態 ─────────────────────────────────────────────────────────────────
  var items = new WeakMap();          // .book-tilt → 状態
  var active = new Set();             // 動いている状態（follow / release）
  var visibleCards = new Set();       // 画面内のカード（スマホのスクロール連動）
  var hovered = null;                 // いまカーソルが乗っている状態
  var raf = 0;
  var scrollRaf = 0;
  var movingTimer = 0;

  function zero() { return { ry: 0, rx: 0, s: 1, z: 0, gx: 0, gy: 0 }; }

  function register(el) {
    if (items.has(el)) return items.get(el);
    var inner = el.querySelector('.book-tilt__inner');
    var img = inner && inner.querySelector('img');
    if (!inner || !img) return null;
    var s = {
      el: el,
      inner: inner,
      gloss: inner.querySelector('.book-tilt__gloss'),
      img: img,
      ready: false,
      kind: el.classList.contains('book-tilt--hero') ? 'hero' : 'card',
      mode: 'idle',                 // idle | follow | release
      cur: zero(),
      tgt: zero(),
      from: zero(),
      relStart: 0,
      focused: false,
      inView: false,
      introDone: false
    };
    items.set(el, s);
    if (s.kind === 'card') cardObserver.observe(el);
    else heroObserver.observe(el);
    checkLoaded(img);
    markLoading(s);
    return s;
  }

  // ── 画像の読み込み（読み込まれるまでは動かさない） ───────────────────────────
  // 画像がまだ読み込まれていないときだけ、隠して、読み込み後にフェードインする。
  // すでに読み込み済み（キャッシュなど）なら何もせず、すぐ表示する。1×1 のダミー画像は隠さない
  function markLoading(s) {
    var img = s.img;
    if (s.ready || isPlaceholder(img)) return;
    if (img.complete && img.naturalWidth === 0 && img.src) return; // 壊れた画像
    s.el.classList.add('is-loading');
  }
  function isPlaceholder(img) {
    // currentSrc は、新しい画像を読み込み終わるまで古い（ダミーの）ままなので、src 属性を見る
    return /^data:/i.test(img.getAttribute('src') || '');
  }
  function isLoaded(img) {
    return img.complete && img.naturalWidth > 0 && !/^data:/i.test(img.currentSrc || img.src || '');
  }
  function checkLoaded(img) {
    var el = img.closest && img.closest('.book-tilt');
    var s = el && items.get(el);
    if (!s || s.ready || !isLoaded(img)) return;
    s.ready = true;
    el.classList.add('is-ready');
    el.classList.remove('is-loading');
    if (s.kind === 'card') scheduleScroll();
    else maybeIntro(s);
  }
  document.addEventListener('load', function (e) {
    if (e.target && e.target.tagName === 'IMG') checkLoaded(e.target);
  }, true);
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.closest) return;
    var el = img.closest('.book-tilt');
    if (el) { el.classList.remove('is-loading'); el.classList.add('is-ready'); } // 壊れた画像は動かさず、そのまま見せる（s.ready は false のまま）
  }, true);

  // ── 描画 ─────────────────────────────────────────────────────────────────
  function apply(s) {
    var c = s.cur;
    s.inner.style.transform = 'rotateX(' + c.rx.toFixed(3) + 'deg) rotateY(' + c.ry.toFixed(3) + 'deg) translateZ(' + c.z.toFixed(2) + 'px) scale(' + c.s.toFixed(4) + ')';
    setVars(s, c.gx, c.gy);
  }

  // 光沢と影を、傾きに合わせて動かす（gx/gy は -1〜1。transform と opacity だけを動かす）
  function setVars(s, gx, gy) {
    var mag = Math.min(1, Math.sqrt(gx * gx + gy * gy));
    if (s.gloss) {
      s.gloss.style.setProperty('--tilt-gx', (gx * cfg.glossShift).toFixed(2) + '%');
      s.gloss.style.setProperty('--tilt-gy', (gy * cfg.glossShift).toFixed(2) + '%');
      s.gloss.style.setProperty('--tilt-go', (0.5 + 0.5 * mag).toFixed(3));
    }
    // 光は上から：影は、傾きと逆方向に少しずれて、深くなる
    var st = s.inner.style;
    st.setProperty('--tilt-sx', (-gx * cfg.shadowShift).toFixed(2) + 'px');
    st.setProperty('--tilt-sy', (cfg.shadowShift * 0.4 + (-gy) * cfg.shadowShift * 0.6).toFixed(2) + 'px');
    st.setProperty('--tilt-so', (0.35 + 0.65 * mag).toFixed(3));
  }

  function clear(s) {
    s.inner.style.transform = '';
    s.inner.style.removeProperty('--tilt-sx');
    s.inner.style.removeProperty('--tilt-sy');
    s.inner.style.removeProperty('--tilt-so');
    if (s.gloss) {
      s.gloss.style.removeProperty('--tilt-gx');
      s.gloss.style.removeProperty('--tilt-gy');
      s.gloss.style.removeProperty('--tilt-go');
    }
    s.inner.classList.remove('is-moving'); // 止まったら will-change を外す
    s.cur = zero();
  }

  function stop(s) {
    s.mode = 'idle';
    active.delete(s);
    clear(s);
  }

  // 少しだけ行き過ぎて戻るイージング（easeOutBack・控えめ）
  function easeOutBack(t) {
    var c1 = 1.2, c3 = c1 + 1;
    var u = t - 1;
    return 1 + c3 * u * u * u + c1 * u * u;
  }

  var last = 0;
  function tick(now) {
    raf = 0;
    var dt = last ? Math.min(64, now - last) : 16.7;
    last = now;
    var again = false;
    // 係数は 60fps 基準。フレーム間隔に合わせて補正し、120Hz の画面でも同じ追いつき方にする
    var k = 1 - Math.pow(1 - cfg.lerp, dt / 16.7);
    active.forEach(function (s) {
      var c = s.cur;
      if (s.mode === 'follow') {
        var t = s.tgt;
        var diff = 0;
        ['ry', 'rx', 's', 'z', 'gx', 'gy'].forEach(function (key) {
          c[key] += (t[key] - c[key]) * k;
          diff = Math.max(diff, Math.abs(t[key] - c[key]));
        });
        if (diff > 0.002) again = true;
        apply(s);
      } else if (s.mode === 'release') {
        var p = (now - s.relStart) / cfg.release;
        if (p >= 1) {
          stop(s);
        } else {
          var e = easeOutBack(Math.max(0, p));
          ['ry', 'rx', 's', 'z', 'gx', 'gy'].forEach(function (key) {
            var to = key === 's' ? 1 : 0;
            c[key] = s.from[key] + (to - s.from[key]) * e;
          });
          apply(s);
          again = true;
        }
      }
    });
    if (again && !document.hidden) raf = requestAnimationFrame(tick);
    else last = 0;
  }
  function startLoop() {
    if (!raf && !document.hidden) raf = requestAnimationFrame(tick);
  }

  // ── PC：カーソル追従・フォーカス ──────────────────────────────────────────
  function readerOpen() {
    return !!document.querySelector('.book-reader-overlay.is-open'); // ページめくり中は止める
  }
  function canTilt() {
    return mqHover.matches && !mqReduce.matches && !document.hidden && !readerOpen();
  }

  function follow(s, pose) {
    s.tgt = pose;
    s.mode = 'follow';
    s.inner.classList.add('is-moving');
    active.add(s);
    startLoop();
  }

  function release(s) {
    if (s.mode === 'idle') return;
    s.from = { ry: s.cur.ry, rx: s.cur.rx, s: s.cur.s, z: s.cur.z, gx: s.cur.gx, gy: s.cur.gy };
    s.mode = 'release';
    s.relStart = performance.now();
    active.add(s);
    startLoop();
  }

  function focusPose() {
    return { ry: cfg.focusRotY, rx: 0, s: 1, z: 0, gx: cfg.focusRotY / cfg.rotY * -0.5, gy: 0 };
  }

  function leave(s) {
    if (s.focused) follow(s, focusPose());
    else release(s);
  }

  function releaseAll() {
    hovered = null;
    active.forEach(function (s) { release(s); });
    visibleCards.forEach(function (s) { if (s.mode === 'idle') clear(s); });
  }

  document.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch') return; // 指では傾けない（縦スクロールの邪魔になるため）
    if (!canTilt()) {
      if (hovered) { release(hovered); hovered = null; }
      return;
    }
    var el = e.target && e.target.closest ? e.target.closest('.book-tilt') : null;
    var s = el ? items.get(el) : null;
    if (hovered && hovered !== s) { leave(hovered); hovered = null; }
    if (!s || !s.ready) return;
    hovered = s;
    var r = el.getBoundingClientRect(); // 外枠は回らないので、端でカーソルが外れてチラつかない
    if (!r.width || !r.height) return;
    var nx = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
    var ny = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
    follow(s, { ry: nx * cfg.rotY, rx: -ny * cfg.rotX, s: cfg.scale, z: cfg.lift, gx: nx, gy: ny });
  }, { passive: true });

  // カーソルがページの外へ出た・別のウィンドウへ移った
  root.addEventListener('pointerleave', function () {
    if (hovered) { leave(hovered); hovered = null; }
  });
  window.addEventListener('blur', function () {
    if (hovered) { leave(hovered); hovered = null; }
  });

  function tiltOf(target) {
    if (!target || !target.closest) return null;
    var el = target.closest('.book-tilt') || (target.querySelector ? target.querySelector('.book-tilt') : null);
    return el ? items.get(el) || null : null;
  }

  // キーボード：:focus-visible のときだけ、固定の角度で傾ける
  document.addEventListener('focusin', function (e) {
    var s = tiltOf(e.target);
    if (!s || !s.ready || !canTilt()) return;
    var visible = false;
    try { visible = e.target.matches(':focus-visible'); } catch (err) { visible = false; }
    if (!visible) return;
    s.focused = true;
    if (hovered !== s) follow(s, focusPose());
  });
  document.addEventListener('focusout', function (e) {
    var s = tiltOf(e.target);
    if (!s || !s.focused) return;
    s.focused = false;
    if (hovered !== s) release(s);
  });

  // ── スマホ・タブレット：一覧のカードはスクロール連動 ────────────────────────
  var cardObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (en) {
      var s = items.get(en.target);
      if (!s) return;
      if (en.isIntersecting) visibleCards.add(s);
      else { visibleCards.delete(s); clear(s); }
    });
    scheduleScroll();
  }, { rootMargin: '60px 0px' });

  function scheduleScroll() {
    if (!scrollRaf && !document.hidden) scrollRaf = requestAnimationFrame(updateScroll);
  }

  function updateScroll() {
    scrollRaf = 0;
    if (!visibleCards.size) return;
    if (!mqTouch.matches) return; // PC では、スクロール連動しない（カーソル追従だけ）
    if (mqReduce.matches || readerOpen()) {
      visibleCards.forEach(function (s) { if (s.mode === 'idle') clear(s); });
      return;
    }
    var vh = window.innerHeight || root.clientHeight || 1;
    var list = [];
    // 読み取りをまとめてから、書き込む（レイアウトの再計算を繰り返さない）
    visibleCards.forEach(function (s) {
      if (!s.ready) return;
      var r = s.el.getBoundingClientRect();
      var d = ((r.top + r.height / 2) - vh / 2) / (vh / 2);
      list.push([s, Math.max(-1, Math.min(1, d))]);
    });
    list.forEach(function (pair) {
      var s = pair[0], d = pair[1];
      s.cur = { ry: d * cfg.scrollRotY, rx: -d * cfg.scrollRotX, s: 1, z: 0, gx: 0, gy: -d };
      s.inner.classList.add('is-moving');
      apply(s);
    });
    // スクロールが止まったら will-change を外す
    clearTimeout(movingTimer);
    movingTimer = setTimeout(function () {
      visibleCards.forEach(function (s) { s.inner.classList.remove('is-moving'); });
    }, 160);
  }

  window.addEventListener('scroll', scheduleScroll, { passive: true });
  window.addEventListener('resize', scheduleScroll, { passive: true });

  // ── スマホ・タブレット：メイン表紙は、50% 入ったとき一度だけ回る ──────────────
  var heroObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (en) {
      var s = items.get(en.target);
      if (!s) return;
      s.inView = en.isIntersecting && en.intersectionRatio >= 0.5;
      maybeIntro(s);
    });
  }, { threshold: [0, 0.5, 1] });

  function maybeIntro(s) {
    if (s.kind !== 'hero' || s.introDone || !s.ready || !s.inView) return;
    s.introDone = true; // 一度きり（再生しなくても、もう再生しない）
    heroObserver.unobserve(s.el);
    if (!mqTouch.matches || mqReduce.matches || readerOpen()) return;
    var inner = s.inner;
    inner.classList.add('is-moving', 'is-intro');
    var finish = function () {
      inner.classList.remove('is-intro', 'is-moving');
      inner.removeEventListener('animationend', finish);
    };
    inner.addEventListener('animationend', finish);
  }

  // ── 全体の管理 ───────────────────────────────────────────────────────────
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
      last = 0;
    } else {
      if (active.size) startLoop();
      scheduleScroll();
    }
  });

  function onMediaChange() {
    readConfig();
    releaseAll();
    scheduleScroll();
  }
  [mqHover, mqTouch, mqReduce].forEach(function (mq) {
    if (mq.addEventListener) mq.addEventListener('change', onMediaChange);
    else if (mq.addListener) mq.addListener(onMediaChange);
  });

  // ページめくり（本を開く）が始まったら、カバーの演出を止める
  function watchReader() {
    var overlay = document.querySelector('.book-reader-overlay');
    if (!overlay || !window.MutationObserver) return;
    new MutationObserver(function () {
      if (overlay.classList.contains('is-open')) releaseAll();
      else scheduleScroll();
    }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
  }

  function scan(node) {
    if (node.nodeType !== 1) return;
    if (node.classList && node.classList.contains('book-tilt')) register(node);
    if (node.querySelectorAll) {
      var found = node.querySelectorAll('.book-tilt');
      for (var i = 0; i < found.length; i++) register(found[i]);
    }
  }

  function init() {
    scan(document.body);
    watchReader();
    // script.js が、ダミー画像を本物の画像に差し替えたとき（トップ）：読み込み中のあいだ隠し、読み込み後にフェードインする
    if (window.MutationObserver) {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          var el = m.target.closest && m.target.closest('.book-tilt');
          var s = el && items.get(el);
          if (!s || s.ready || m.target !== s.img) return;
          checkLoaded(s.img);
          markLoading(s);
        });
      }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['src'] });
    }
    // script.js が後から作るカード（トップの「過去の本」）も拾う
    if (window.MutationObserver) {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) {
          for (var i = 0; i < m.addedNodes.length; i++) scan(m.addedNodes[i]);
        });
      }).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
