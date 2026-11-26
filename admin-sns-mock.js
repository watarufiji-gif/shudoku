/* admin-sns.html?mock=1 のときだけ読み込まれる見本データ。サーバーには何も送らない。 */
(function () {
  'use strict';

  const NOW = Date.now();
  const H = 3600000;
  const D = 24 * H;
  const iso = (ms) => new Date(ms).toISOString();

  // 画像の代わりの見本（SVG の data URI。外部の読み込みは使わない）
  const COLORS = ['#2C2824', '#8B7355', '#C9A962', '#3F5A6B', '#6B4F5A', '#4F6B57', '#7A5C3E', '#35405A', '#5C4A3A', '#2C2824'];
  function slide(n, text) {
    const c = COLORS[(n - 1) % COLORS.length];
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800">' +
      '<rect width="640" height="800" fill="' + c + '"/><text x="50" y="120" font-size="34" fill="#fff" fill-opacity="0.6" font-family="sans-serif">' + n + ' / 10</text>' +
      '<text x="50" y="420" font-size="54" font-weight="700" fill="#fff" font-family="sans-serif">' + text + '</text>' +
      '<text x="50" y="740" font-size="30" fill="#fff" fill-opacity="0.6" font-family="sans-serif">週読</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  const images = (words) => words.map((w, i) => slide(i + 1, w));
  const WORDS = ['その一杯の裏側', '甘さの歴史', '砂糖が動かした世界', 'いま読む理由', '3つの要点', '要点1', '要点2', '要点3', 'この一冊で変わること', '続きは本で'];

  const BODY = '土曜の朝に、甘いものを口にしながら読みたい一冊です。砂糖がどうやって世界の距離を縮め、誰の暮らしを変えてきたのか。身近な一杯の裏側にある長い歴史を、淡々とした語り口でたどっていきます。読み終えると、いつもの台所の景色が少し違って見えます。通勤の合間に、1章ずつでも。';
  const CAPTION = '甘いものの歴史を、1冊でたどる。\n\n砂糖は、世界の距離を縮めた商品でした。身近な一杯の裏側にある物語を、10枚で紹介します。\n\n気になったら、プロフィールのリンクから。';
  const TAGS = ['読書', '読書記録', '本好きな人と繋がりたい', '週読', '本の紹介', '歴史'];

  function post(over) {
    return Object.assign({
      id: 'p-' + Math.random().toString(36).slice(2, 8),
      book_title: '', book_slug: '', issue_label: '第47週', origin: 'weekly_auto', is_test: false,
      status: 'draft', gen_status: 'ready', gen_error: null,
      hook: '', slides: [], image_urls: [], render_warnings: [], warnings: [],
      caption: CAPTION, hashtags: TAGS, threads_text: BODY + '\n\n' + 'https://syudoku.com/?utm_source=threads', threads_topic_tag: '読書',
      publications: [],
    }, over);
  }
  const pub = (over) => Object.assign({ id: 'u-' + Math.random().toString(36).slice(2, 8), platform: 'instagram', status: 'scheduled', attempts: 0, scheduled_at: null, published_at: null, permalink: null, external_id: null, error_message: null }, over);
  const slidesOf = (hook) => WORDS.map((w, i) => ({ headline: i === 0 ? hook : w, subtext: '' }));

  const posts = [
    post({ id: 'p-gen', book_title: '砂糖の世界史', issue_label: '第47週', hook: '甘さの裏に、世界の歴史がある', gen_status: 'generating', image_urls: [], slides: slidesOf('甘さの裏に、世界の歴史がある') }),
    post({ id: 'p-ready', book_title: 'チョコレートの世界史', issue_label: '第46週', origin: 'manual', hook: 'チョコの一粒が、世界を動かした', image_urls: images(WORDS), slides: slidesOf('チョコの一粒が、世界を動かした') }),
    post({
      id: 'p-warn', book_title: '生きがいについて', issue_label: '第45週', hook: '話題の一冊、生きがいを考える', image_urls: images(WORDS), slides: slidesOf('話題の一冊、生きがいを考える'),
      render_warnings: [{ slide: 4, reason: 'overflow' }, { slide: 7, reason: 'overflow' }],
      warnings: [{ field: 'hook', message: '見出しに禁止語「話題」が含まれています' }, { field: 'caption', message: 'キャプションに禁止語「書評」が含まれています' }],
      caption: '書評というより、生きる理由についての一冊です。\n\nプロフィールのリンクから。',
    }),
    post({
      id: 'p-sched', book_title: '本を読む本', issue_label: '第44週', hook: '読み方を変えると、本が変わる', status: 'approved', image_urls: images(WORDS), slides: slidesOf('読み方を変えると、本が変わる'),
      publications: [
        pub({ id: 'u-s-ig', platform: 'instagram', status: 'scheduled', scheduled_at: iso(NOW + 16 * H) }),
        pub({ id: 'u-s-th', platform: 'threads', status: 'scheduled', scheduled_at: iso(NOW + 16.25 * H) }),
      ],
    }),
    post({
      id: 'p-pub', book_title: 'ファストフードが世界を食いつくす', issue_label: '第43週', hook: '安さの代わりに、失ったもの', status: 'approved', image_urls: images(WORDS), slides: slidesOf('安さの代わりに、失ったもの'),
      publications: [
        pub({ id: 'u-p-ig', platform: 'instagram', status: 'published', published_at: iso(NOW - 6 * D), permalink: 'https://www.instagram.com/p/AAAA/', attempts: 1 }),
        pub({ id: 'u-p-th', platform: 'threads', status: 'published', published_at: iso(NOW - 6 * D + 600000), permalink: 'https://www.threads.com/@syudoku_official/post/BBBB', attempts: 1 }),
      ],
    }),
    post({
      id: 'p-stuck', book_title: 'ツバキ文具店', issue_label: '第42週', hook: '手紙を書きたくなる小説', status: 'approved', image_urls: images(WORDS), slides: slidesOf('手紙を書きたくなる小説'),
      publications: [
        pub({ id: 'u-k-ig', platform: 'instagram', status: 'published', published_at: iso(NOW - 13 * D), permalink: 'https://www.instagram.com/p/CCCC/', attempts: 1 }),
        pub({ id: 'u-k-th', platform: 'threads', status: 'failed', attempts: 3, error_message: '公開済みの可能性あり。手動で確認してください（処理が途中で止まり、コンテナの状態を確認できませんでした）。', scheduled_at: iso(NOW - 13 * D) }),
      ],
    }),
    post({ id: 'p-test', book_title: '（検証用）サンプルの本', issue_label: '第0週', is_test: true, origin: 'manual', hook: '検証用の下書きです', image_urls: images(WORDS), slides: slidesOf('検証用の下書きです') }),
  ];

  // 投稿管理表の見本（公開済みの公開と、数字）
  function insight(scale, platform) {
    const reach = Math.round(800 * scale);
    const base = platform === 'instagram'
      ? { views: Math.round(1100 * scale), reach, likes: Math.round(70 * scale), saves: Math.round(36 * scale), shares: Math.round(9 * scale), replies: null, clicks: null, profile_visits: Math.round(21 * scale) }
      : { views: Math.round(520 * scale), reach: null, likes: Math.round(31 * scale), saves: null, shares: Math.round(4 * scale), replies: Math.round(5 * scale), clicks: null, profile_visits: null };
    return base;
  }
  function row(i, book, platform, daysAgo, scale, extra) {
    const latest = insight(scale, platform);
    const previous = Object.fromEntries(Object.entries(latest).map(([k, v]) => [k, v == null ? null : Math.max(0, v - Math.round(v * 0.08))]));
    return Object.assign({
      publication_id: 'r-' + i, post_id: 'rp-' + i, book_title: book, issue_label: '第' + (46 - Math.floor(daysAgo / 7)) + '週', platform, status: 'published', is_test: false, attempts: 1,
      published_at: iso(NOW - daysAgo * D), permalink: platform === 'instagram' ? 'https://www.instagram.com/p/' + i + '/' : 'https://www.threads.com/@syudoku_official/post/' + i,
      latest, previous,
    }, extra || {});
  }
  const rows = [
    row(1, 'ファストフードが世界を食いつくす', 'instagram', 6, 1.2), row(2, 'ファストフードが世界を食いつくす', 'threads', 6, 1.2),
    row(3, 'ツバキ文具店', 'instagram', 13, 0.9),
    row(4, 'ツバキ文具店', 'threads', 13, 0.9, { status: 'failed', attempts: 3, external_id: null, published_at: null, permalink: null, latest: null, previous: null }),
    row(5, 'チョコレートの世界史', 'instagram', 20, 1.6), row(6, 'チョコレートの世界史', 'threads', 20, 1.5),
    row(7, '生きがいについて', 'instagram', 27, 0.7), row(8, '生きがいについて', 'threads', 27, 0.8),
    row(9, '本を読む本', 'instagram', 34, 1.1),
    row(10, '（検証用）サンプルの本', 'instagram', 1, 0.1, { is_test: true }),
  ];

  const summary = {
    posts: 8, reach: 6240, save_rate: 0.0447, syudoku_clicks: 37,
    subscribers: { instagram: null, threads: null }, // source_detail はまだ空
  };

  const tokenDays = { instagram: 41, threads: 9 };
  const settings = {
    alerts: [],
    tokens: {
      instagram: { set: true, ready: true, not_ready_message: null, expires_at: iso(NOW + tokenDays.instagram * D), days_left: tokenDays.instagram, updated_at: iso(NOW - 19 * D) },
      threads: { set: true, ready: true, not_ready_message: null, expires_at: iso(NOW + tokenDays.threads * D), days_left: tokenDays.threads, updated_at: iso(NOW - 51 * D) },
    },
  };

  const alertOf = () => {
    const out = [];
    posts.forEach((p) => (p.publications || []).forEach((u) => {
      if (u.status === 'failed' && (u.attempts || 0) >= 3 && !u.external_id) out.push({ publication_id: u.id, platform: u.platform, post_id: p.id, book_title: p.book_title, error_message: u.error_message, attempts: u.attempts });
    }));
    return out;
  };
  const visible = (list, inc) => list.filter((x) => inc || !x.is_test);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const find = (id) => posts.find((p) => p.id === id);
  const findPub = (id) => { for (const p of posts) { const u = p.publications.find((x) => x.id === id); if (u) return { p, u }; } return null; };
  const fail = (status, msg) => { const e = new Error(msg); e.status = status; return e; };

  window.SNS_MOCK = {
    async call(action, body) {
      await new Promise((r) => setTimeout(r, 60));
      switch (action) {
        case 'list_drafts': return { posts: clone(visible(posts, body.include_test)), alerts: alertOf() };
        case 'poll_status': return { posts: clone(visible(posts, body.include_test)), alerts: alertOf() };
        case 'list_publications': return { rows: clone(visible(rows, body.include_test)), summary: clone(summary), alerts: alertOf() };
        case 'settings_status': return Object.assign(clone(settings), { alerts: alertOf() });
        case 'connection_test': return { ok: true, username: body.platform === 'instagram' ? 'syudoku_official' : 'syudoku_official' };
        case 'approve': { const p = find(body.post_id); p.status = 'approved'; return { ok: true }; }
        case 'unapprove': { const p = find(body.post_id); p.status = 'draft'; p.publications = p.publications.filter((u) => u.status !== 'scheduled'); return { ok: true }; }
        case 'update_draft': return { ok: true, approvalRevoked: false, rendering: false };
        case 'schedule': { const p = find(body.post_id); p.publications = p.publications.filter((u) => u.platform !== body.platform); p.publications.push(pub({ platform: body.platform, status: 'scheduled', scheduled_at: body.scheduled_at })); return { ok: true }; }
        case 'publish_now': { const p = find(body.post_id); p.publications = p.publications.filter((u) => u.platform !== body.platform); p.publications.push(pub({ platform: body.platform, status: 'publishing' })); return { ok: true, started: true }; }
        case 'cancel_schedule': { const f = findPub(body.publication_id); if (f) f.u.status = 'canceled'; return { ok: true }; }
        case 'force_republish': case 'resolve_as_published': {
          const f = findPub(body.publication_id);
          if (!f) throw fail(404, '公開情報が見つかりません。');
          if (action === 'resolve_as_published') { f.u.status = 'published'; f.u.permalink = body.permalink; f.u.published_at = iso(Date.now()); } else f.u.status = 'publishing';
          return { ok: true };
        }
        default: throw fail(400, '不明な action です: ' + action);
      }
    },
  };
})();
