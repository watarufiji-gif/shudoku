(function () {
  // 文言は i18n-ui.js（#i18n-data）から。読めなければ日本語の既定値
  function I(key, fallback) { return window.shudokuI18n ? window.shudokuI18n.t(key, fallback) : fallback; }
  function isJa() { return !window.shudokuI18n || window.shudokuI18n.isJa; }
  var ALLOWED_SOURCES = ['web', 'sns', 'referral', 'company', 'search'];
  var SOURCE_STORAGE_KEY = 'shudoku_source';
  var SOURCE_DETAIL_STORAGE_KEY = 'shudoku_source_detail';
  // 流入経路の細かい値（utm_source / source の元の値）。subscribe.js の検証と同じ決まり：英小文字と _ - だけ、32字以内
  var SOURCE_DETAIL_PATTERN = /^[a-z_-]{1,32}$/;
  var UTM_SOURCE_MAP = {
    instagram: 'sns', ig: 'sns', threads: 'sns', twitter: 'sns', x: 'sns',
    facebook: 'sns', line: 'sns', youtube: 'sns', tiktok: 'sns', note: 'sns',
    google: 'search', yahoo: 'search', bing: 'search',
    newsletter: 'referral', email: 'referral', mail: 'referral'
  };

  function getUrlSource() {
    var params = new URLSearchParams(window.location.search);
    var sourceParam = params.get('source');
    if (sourceParam && ALLOWED_SOURCES.indexOf(sourceParam) !== -1) {
      return sourceParam;
    }
    var utmSource = params.get('utm_source');
    if (utmSource && ALLOWED_SOURCES.indexOf(utmSource) !== -1) {
      return utmSource;
    }
    if (utmSource) {
      var mapped = UTM_SOURCE_MAP[utmSource.toLowerCase()];
      if (mapped && ALLOWED_SOURCES.indexOf(mapped) !== -1) {
        return mapped;
      }
    }
    return null;
  }

  // URLパラメータの元の値（utm_source を優先。無ければ source）。決まりに合わないものは使わない。
  function getUrlSourceDetail() {
    var params = new URLSearchParams(window.location.search);
    var names = ['utm_source', 'source'];
    for (var i = 0; i < names.length; i++) {
      var raw = params.get(names[i]);
      if (raw) {
        var value = raw.trim().toLowerCase();
        if (SOURCE_DETAIL_PATTERN.test(value)) {
          return value;
        }
      }
    }
    return null;
  }

  function getStoredSourceDetail() {
    try {
      var value = sessionStorage.getItem(SOURCE_DETAIL_STORAGE_KEY);
      if (value && SOURCE_DETAIL_PATTERN.test(value)) {
        return value;
      }
    } catch (e) {}
    return null;
  }

  function storeSourceDetail(value) {
    try {
      sessionStorage.setItem(SOURCE_DETAIL_STORAGE_KEY, value);
    } catch (e) {}
  }

  function getStoredSource() {
    try {
      var value = sessionStorage.getItem(SOURCE_STORAGE_KEY);
      if (value && ALLOWED_SOURCES.indexOf(value) !== -1) {
        return value;
      }
    } catch (e) {}
    return null;
  }

  function storeSource(value) {
    try {
      sessionStorage.setItem(SOURCE_STORAGE_KEY, value);
    } catch (e) {}
  }

  function stripSourceParamsFromUrl() {
    try {
      var url = new URL(window.location.href);
      url.searchParams.delete('source');
      url.searchParams.delete('utm_source');
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    } catch (e) {}
  }

  // stripSourceParamsFromUrl() がパラメータを消す前に、元の値を取っておく
  var urlSourceDetail = getUrlSourceDetail();
  if (urlSourceDetail) {
    storeSourceDetail(urlSourceDetail);
  }
  var urlSource = getUrlSource();
  if (urlSource) {
    storeSource(urlSource);
    stripSourceParamsFromUrl();
  }

  const form = document.getElementById('newsletter-form');
  if (!form) return;

  const emailInput = document.getElementById('newsletter-email');
  const submitBtn = document.getElementById('newsletter-submit');
  const statusEl = document.getElementById('newsletter-status');

  if (emailInput) {
    emailInput.addEventListener('invalid', function () {
      if (emailInput.validity.valueMissing) {
        emailInput.setCustomValidity(I('newsletter.invalidEmail', '素敵なメールアドレスを打ち込んじゃってください！'));
      } else {
        emailInput.setCustomValidity('');
      }
    });
    emailInput.addEventListener('input', function () {
      emailInput.setCustomValidity('');
    });
  }

  function setStatus(message, isError) {
    if (isError) {
      statusEl.textContent = message;
    } else {
      statusEl.innerHTML = message;
    }
    statusEl.className = 'newsletter-status ' + (isError ? 'newsletter-status--error' : 'newsletter-status--success');
  }

  function resolveSource() {
    var urlSource = getUrlSource();
    if (urlSource) {
      return urlSource;
    }
    var storedSource = getStoredSource();
    if (storedSource) {
      return storedSource;
    }
    return form.dataset.source || 'web';
  }

  function resolveSourceDetail() {
    return getUrlSourceDetail() || getStoredSourceDetail();
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();

    if (!emailInput.checkValidity()) {
      emailInput.reportValidity();
      return;
    }

    const email = emailInput.value.trim();

    submitBtn.disabled = true;
    submitBtn.textContent = I('newsletter.sending', '送信中…');
    statusEl.textContent = '';
    statusEl.className = 'newsletter-status';

    var source = resolveSource();
    var payload = { email: email, source: source };
    var sourceDetail = resolveSourceDetail();
    if (sourceDetail) {
      payload.source_detail = sourceDetail;
    }
    fetch('/.netlify/functions/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (res) {
        return res.json().then(function (data) {
          return { ok: res.ok, data: data };
        });
      })
      .then(function (result) {
        if (result.ok) {
          setStatus(I('newsletter.success', '一通目、さっき旅立ちました。<br>もし迷惑メールに紛れていたら、拾ってあげてください。'), false);
          form.reset();
        } else {
          // サーバーのエラー文は日本語のため、日本語ページだけそのまま出す（他言語は各言語の文言）
          var fallbackMsg = I('newsletter.error', '登録に失敗しました。もう一度お試しください。');
          var msg = (isJa() && result.data && result.data.error) ? result.data.error : fallbackMsg;
          setStatus(msg, true);
        }
      })
      .catch(function () {
        setStatus(I('newsletter.network', '通信エラーが発生しました。もう一度お試しください。'), true);
      })
      .finally(function () {
        submitBtn.disabled = false;
        submitBtn.textContent = I('newsletter.button', '購読する');
      });
  });
})();
