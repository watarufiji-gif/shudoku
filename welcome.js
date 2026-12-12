// welcome.html: ?status=error のとき、失敗の表示に切り替える。
// （以前は HTML 内の inline script だった。_headers の CSP が inline script を許さないため外部ファイルにした）
(function () {
  var status = new URLSearchParams(location.search).get('status');
  if (status === 'error') {
    document.getElementById('state-success').hidden = true;
    document.getElementById('state-error').hidden = false;
  }
})();
