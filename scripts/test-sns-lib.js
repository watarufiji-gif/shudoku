#!/usr/bin/env node
'use strict';

/**
 * test-sns-lib.js — SNS自動投稿の共通基盤（netlify/functions/lib/）の検証。
 *
 *   node scripts/test-sns-lib.js          … オフラインの検証（DB・ネットワークに触らない）
 *   node scripts/test-sns-lib.js --db     … 加えて、Supabase に is_test=true の行だけを作る確認
 *                                           （SNS_DRY_RUN=true が必須。Meta への通信・メール送信はしない。
 *                                            作った行と画像は、最後に必ず片付ける）
 *
 * 必ず通すこと（指示書 v1.2 #25）: Phase 2〜6 のどのコミットの時点でも、
 * netlify/functions/*.js が全部 require できる（Netlifyの関数のバンドルが落ちない）。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FUNCTIONS_DIR = path.join(ROOT, 'netlify', 'functions');
const LIB = path.join(FUNCTIONS_DIR, 'lib');
const lib = (name) => require(path.join(LIB, name));

const results = [];
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ── 道具 ────────────────────────────────────────────────────────────────────
const ENV_KEYS = [
  'SNS_DRY_RUN', 'IG_USER_ID', 'THREADS_USER_ID', 'ADMIN_PASSWORD', 'INTERNAL_FUNCTION_SECRET', 'URL', 'SITE_URL',
  'RESEND_API_KEY', 'ADMIN_NOTIFY_EMAIL', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY',
];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function resetEnv(extra = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, extra);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '期待と違います');
}
function assertEq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg || '不一致'}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);
}
async function assertRejects(fn, includes, msg) {
  try {
    await fn();
  } catch (err) {
    if (includes && !String(err.message).includes(includes)) throw new Error(`${msg || 'エラー文言'}: 「${err.message}」に「${includes}」が含まれません`);
    return err;
  }
  throw new Error(`${msg || 'エラーになるはず'}が、成功しました`);
}

/** console.log / warn / error を捕まえる。 */
async function captureConsole(fn) {
  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

/** global.fetch を差し替える。handler(url, init) → { ok, status, json }。呼び出しの記録を返す。 */
async function withFetch(handler, fn) {
  const calls = [];
  const orig = global.fetch;
  global.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const call = { method: init.method || 'GET', url: String(url), path: u.pathname, params: Object.fromEntries(u.searchParams) };
    calls.push(call);
    const r = await handler(call);
    return { ok: r.status ? r.status < 400 : true, status: r.status || 200, json: async () => r.json || {} };
  };
  try {
    await fn(calls);
  } finally {
    global.fetch = orig;
  }
  return calls;
}

const { fakeSupabase } = require('./lib/fake-supabase');

const FUTURE = () => new Date(Date.now() + 30 * 86400000).toISOString();
const IMAGES = ['https://example.com/1.jpg', 'https://example.com/2.jpg', 'https://example.com/3.jpg'];

function seed({ postStatus = 'approved', platform = 'instagram', pubStatus = 'scheduled', pub = {}, tokenSet = true } = {}) {
  const supabase = fakeSupabase();
  supabase._db.sns_posts.push({
    id: 'post-1', status: postStatus, caption: 'キャプション', hashtags: ['読書', '週読'], image_urls: IMAGES,
    threads_text: 'Threadsの本文です。', threads_topic_tag: '読書', is_test: true,
  });
  supabase._db.sns_publications.push({
    id: 'pub-1', post_id: 'post-1', platform, status: pubStatus, attempts: 0, container_id: null,
    external_id: null, permalink: null, error_message: null, ...pub,
  });
  if (tokenSet) {
    supabase._db.app_settings.push(
      { key: 'ig_access_token', value: 'SECRET_IG_TOKEN_123' }, { key: 'ig_access_token_expires_at', value: FUTURE() },
      { key: 'threads_access_token', value: 'SECRET_TH_TOKEN_456' }, { key: 'threads_access_token_expires_at', value: FUTURE() }
    );
  }
  return supabase;
}

function spyDeps(overrides = {}) {
  const calls = { instagram: [], threads: [], getPermalink: [], notify: [], reply: [], replyNotify: [] };
  const deps = {
    instagram: {
      publishCarousel: async (a) => { calls.instagram.push(a); if (a.onContainer) await a.onContainer('cont-ig'); if (a.onPublished) await a.onPublished('media-ig'); return { mediaId: 'media-ig', permalink: 'https://www.instagram.com/p/XYZ/', containerId: 'cont-ig' }; },
      getPermalink: async (a) => { calls.getPermalink.push(a); return 'https://www.instagram.com/p/XYZ/'; },
    },
    threads: {
      publishCarousel: async (a) => { calls.threads.push(a); if (a.onContainer) await a.onContainer('cont-th'); if (a.onPublished) await a.onPublished('media-th'); return { mediaId: 'media-th', permalink: 'https://www.threads.com/@x/post/1', containerId: 'cont-th' }; },
      getPermalink: async (a) => { calls.getPermalink.push(a); return 'https://www.threads.com/@x/post/1'; },
      publishReply: async (a) => { calls.reply.push(a); return 'reply-th'; },
    },
    notify: {
      notifyPublishFailure: async (a) => { calls.notify.push(a); return { sent: false }; },
      notifyReplyFailure: async (a) => { calls.replyNotify.push(a); return { sent: false }; },
    },
    ...overrides,
  };
  return { deps, calls };
}

// ── 1) 全関数の require（最重要） ──────────────────────────────────────────
test('全関数（netlify/functions/*.js）が require できる ＋ lib/ の全ファイルも', async () => {
  const files = [
    ...fs.readdirSync(FUNCTIONS_DIR).filter((f) => f.endsWith('.js')).map((f) => path.join(FUNCTIONS_DIR, f)),
    ...fs.readdirSync(LIB).filter((f) => f.endsWith('.js')).map((f) => path.join(LIB, f)),
  ];
  assert(files.length >= 12, `関数ファイルが少なすぎます (${files.length})`);
  const failed = [];
  for (const file of files) {
    // 関数は、モジュールの読み込み時に Supabase などを初期化するものがあるため、ダミーの環境変数で1ファイルずつ別プロセスで読む
    try {
      execFileSync(process.execPath, ['-e', `require(${JSON.stringify(file)})`], {
        env: { ...process.env, SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'dummy', RESEND_API_KEY: 'dummy' },
        stdio: 'pipe',
      });
    } catch (err) {
      failed.push(`${path.relative(ROOT, file)}: ${String(err.stderr || err.message).split('\n').find((l) => /Error/.test(l)) || err.message}`);
    }
  }
  assert(failed.length === 0, failed.join(' / '));
  // 旧 lib/instagram-api.js は、旧関数と一緒に Phase 7 で削除した（新しい lib/instagram.js だけが残る）
  assert(!fs.existsSync(path.join(LIB, 'instagram-api.js')), 'lib/instagram-api.js が残っています');
  assert(fs.existsSync(path.join(LIB, 'instagram.js')), 'lib/instagram.js がありません');
  return `${files.length} ファイル`;
});

// ── 2) env / auth ──────────────────────────────────────────────────────────
test('env: 足りない変数の名前を示して止まる（既存と同じ文言の形式）', async () => {
  resetEnv({ IG_USER_ID: 'x' });
  const { requireEnv, missingEnvResponse } = lib('env.js');
  const err = await assertRejects(async () => requireEnv(['IG_USER_ID', 'ANTHROPIC_API_KEY', 'URL']), 'ANTHROPIC_API_KEY、URL が未設定です（Netlify環境変数を確認してください）。');
  assertEq(err.missing, ['ANTHROPIC_API_KEY', 'URL']);
  const res = missingEnvResponse(err);
  assert(res.statusCode === 500 && JSON.parse(res.body).missing.length === 2, '応答にmissingが入っていません');
});

test('auth: 管理者のBearer／内部呼び出しの秘密（32字以上）／短い秘密は常に拒否', async () => {
  const { checkAuth, checkInternal, checkAdminOrInternal } = lib('auth.js');
  const secret = 'a'.repeat(40);
  resetEnv({ ADMIN_PASSWORD: 'pw-123', INTERNAL_FUNCTION_SECRET: secret });
  assert(checkAuth({ headers: { authorization: 'Bearer pw-123' } }), '管理者Bearerが通りません');
  assert(!checkAuth({ headers: { authorization: 'Bearer wrong' } }), '間違いが通っています');
  assert(checkInternal({ headers: { 'x-internal-secret': secret } }), '内部の秘密が通りません');
  assert(checkInternal({ headers: { 'X-Internal-Secret': secret } }), 'ヘッダー名の大文字小文字を区別しています');
  assert(!checkInternal({ headers: { 'x-internal-secret': 'b'.repeat(40) } }), '間違った秘密が通っています');
  assert(!checkInternal({ headers: {} }), 'ヘッダー無しが通っています');
  assert(!checkInternal({ headers: { authorization: 'Bearer pw-123' } }), '管理者Bearerが内部扱いになっています');
  assert(checkAdminOrInternal({ headers: { 'x-internal-secret': secret } }) && checkAdminOrInternal({ headers: { authorization: 'Bearer pw-123' } }), 'どちらかで通るはず');
  assert(!checkAdminOrInternal({ headers: {} }), '認証なしが通っています');
  resetEnv({ ADMIN_PASSWORD: 'pw-123', INTERNAL_FUNCTION_SECRET: 'short' });
  assert(!checkInternal({ headers: { 'x-internal-secret': 'short' } }), '32字未満の秘密を許しています');
  resetEnv({});
  assert(!checkAuth({ headers: { authorization: 'Bearer ' } }) && !checkInternal({ headers: { 'x-internal-secret': '' } }), '未設定のとき拒否するはず');
});

test('supabase: 接続先・キーが変わったら、クライアントを作り直す（古い接続情報を使い回さない）', async () => {
  const { getSupabase } = lib('supabase.js');
  resetEnv({ SUPABASE_URL: 'https://aaa.supabase.co', SUPABASE_SERVICE_KEY: 'k1' });
  const a = getSupabase();
  assert(getSupabase() === a, '同じ接続情報なら、使い回すはず');
  process.env.SUPABASE_URL = 'https://bbb.supabase.co';
  assert(getSupabase() !== a, '接続先が変わったのに、使い回しています');
  resetEnv({});
  await assertRejects(async () => getSupabase(), 'SUPABASE_URL、SUPABASE_SERVICE_KEY が未設定です');
});

// ── 3) dry-run ─────────────────────────────────────────────────────────────
test('dry-run: トークン・秘密を伏せてログに出す', async () => {
  const { redact, dryRunId, isDryRunId } = lib('dry-run.js');
  const out = redact({ access_token: 'T', nested: { password: 'P', Authorization: 'A', keep: 'ok' }, url: 'https://x/y?access_token=SECRET&a=1' });
  const s = JSON.stringify(out);
  assert(!s.includes('"T"') && !s.includes('"P"') && !s.includes('SECRET') && s.includes('"keep":"ok"'), s);
  assert(isDryRunId(dryRunId()) && dryRunId() !== dryRunId(), 'ダミーIDが正しくありません');
});

// ── 4) Instagram ───────────────────────────────────────────────────────────
test('Instagram: SNS_DRY_RUN=true では POST を送らない（通信ゼロ）／順序・内容をログに出す／トークンは出さない', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const ig = lib('instagram.js');
  let fetchCalled = 0;
  const orig = global.fetch;
  global.fetch = async () => { fetchCalled++; throw new Error('通信してはいけません'); };
  let r; let logs;
  try {
    ({ value: r, logs } = await captureConsole(() => ig.publishCarousel({ igUserId: 'IG1', accessToken: 'SECRET_TOKEN_123', imageUrls: IMAGES, caption: 'キャプション' })));
  } finally { global.fetch = orig; }
  assert(fetchCalled === 0, `通信が ${fetchCalled} 回ありました`);
  const posts = logs.filter((l) => l.includes('POST'));
  assert(posts.length === 5, `POSTのログが5件のはず（子3＋カルーセル＋公開）: ${posts.length}`);
  assert(posts[3].includes('CAROUSEL') && posts[4].includes('media_publish'), '順序が違います');
  assert(!logs.join('\n').includes('SECRET_TOKEN_123'), 'ログにトークンが出ています');
  assert(r.mediaId.startsWith('dryrun_') && r.containerId.startsWith('dryrun_') && r.permalink.startsWith('dryrun://'), 'ダミーIDが返っていません');
});

test('Instagram: 状態確認は FINISHED まで待ってから公開し、permalink は GET で取る', async () => {
  resetEnv({});
  const ig = lib('instagram.js');
  let statusPolls = 0;
  let sleeps = 0;
  let result;
  const calls = await withFetch(async (c) => {
    if (c.method === 'POST' && c.path.endsWith('/media') && c.params.media_type === 'CAROUSEL') return { json: { id: 'cc' } };
    if (c.method === 'POST' && c.path.endsWith('/media')) return { json: { id: `child${Math.random()}` } };
    if (c.method === 'GET' && c.path.includes('/child')) return { json: { status_code: 'FINISHED' } };
    if (c.method === 'GET' && c.path.endsWith('/cc')) { statusPolls++; return { json: { status_code: statusPolls < 3 ? 'IN_PROGRESS' : 'FINISHED' } }; }
    if (c.method === 'POST' && c.path.endsWith('/media_publish')) return { json: { id: '1789' } };
    if (c.method === 'GET' && c.path.endsWith('/1789')) return { json: { permalink: 'https://www.instagram.com/p/ABCdef/' } };
    return { status: 404, json: { error: { message: `想定外: ${c.method} ${c.path}` } } };
  }, async () => {
    result = await ig.publishCarousel({ igUserId: 'IG1', accessToken: 't', imageUrls: IMAGES, caption: 'c', sleep: async () => { sleeps++; } });
  });
  assert(statusPolls === 3 && sleeps === 2, `状態確認 ${statusPolls} 回／待機 ${sleeps} 回`);
  const statusCalls = calls.filter((c) => c.method === 'GET' && c.path.endsWith('/cc'));
  assert(statusCalls.every((c) => c.params.fields === 'status_code'), `Instagram の状態確認は fields=status_code のはず: ${JSON.stringify(statusCalls.map((c) => c.params.fields))}`);
  assert(result.permalink === 'https://www.instagram.com/p/ABCdef/', `permalink が GET の結果ではありません: ${result.permalink}`);
  const idxFinished = calls.findIndex((c) => c.path.endsWith('/cc') && c.method === 'GET');
  const idxPublish = calls.findIndex((c) => c.path.endsWith('/media_publish'));
  assert(idxFinished !== -1 && idxPublish > idxFinished, '状態確認の前に公開しています');
  assert(!calls.some((c) => c.path.includes('/p/')), '/p/${mediaId}/ を組み立てようとしています');
});

test('Instagram: ERROR / EXPIRED / タイムアウトはエラー。2〜10枚の画像が必要', async () => {
  resetEnv({});
  const ig = lib('instagram.js');
  await withFetch(async () => ({ json: { status_code: 'ERROR' } }), async () => {
    await assertRejects(() => ig.waitForContainer({ containerId: 'c', accessToken: 't', sleep: async () => {} }), 'ERROR');
  });
  await withFetch(async () => ({ json: { status_code: 'EXPIRED' } }), async () => {
    const err = await assertRejects(() => ig.waitForContainer({ containerId: 'c', accessToken: 't', sleep: async () => {} }), 'EXPIRED');
    assert(err.details && err.details.status_code === 'EXPIRED', 'details に状態が入っていません');
  });
  await withFetch(async () => ({ json: { status_code: 'IN_PROGRESS' } }), async () => {
    await assertRejects(() => ig.waitForContainer({ containerId: 'c', accessToken: 't', intervalMs: 10, timeoutMs: 30, sleep: async () => {} }), '秒以内に終わりません');
  });
  await assertRejects(() => ig.publishCarousel({ igUserId: 'IG1', accessToken: 't', imageUrls: ['a'], caption: 'c' }), '2〜10枚');
  await assertRejects(() => ig.publishCarousel({ igUserId: 'IG1', accessToken: 't', imageUrls: new Array(11).fill('a'), caption: 'c' }), '2〜10枚');
});

test('Instagram: コンテナ確認の既定は「10秒間隔・最大5分」（Threads は5秒間隔・最大3分のまま）', async () => {
  resetEnv({});
  const ig = lib('instagram.js');
  assert(ig.POLL_INTERVAL_MS === 10000 && ig.POLL_TIMEOUT_MS === 300000, `${ig.POLL_INTERVAL_MS}/${ig.POLL_TIMEOUT_MS}`);
  // 既定のまま、ずっと IN_PROGRESS のとき：10秒ずつ30回待ってから、300秒でタイムアウトする（待機は偽物なので一瞬）
  const waits = [];
  await withFetch(async () => ({ json: { status_code: 'IN_PROGRESS' } }), async () => {
    await assertRejects(() => ig.waitForContainer({ containerId: 'c', accessToken: 't', sleep: async (ms) => { waits.push(ms); } }), '300 秒以内に終わりません');
  });
  assert(waits.length === 30 && waits.every((w) => w === 10000), `待機: ${waits.length}回 / ${waits[0]}ms`);
  const th = lib('threads.js');
  const thWaits = [];
  await withFetch(async () => ({ json: { status: 'IN_PROGRESS' } }), async () => {
    await assertRejects(() => th.waitForContainer({ containerId: 'c', accessToken: 't', sleep: async (ms) => { thWaits.push(ms); } }), '180 秒以内に終わりません');
  });
  assert(thWaits.length === 36 && thWaits.every((w) => w === 5000), `Threads の待機: ${thWaits.length}回 / ${thWaits[0]}ms`);
});

test('Instagram: コンテナが渡されたら、子・カルーセルを作り直さない（再実行）。onContainer / onPublished が呼ばれる', async () => {
  resetEnv({});
  const ig = lib('instagram.js');
  let published = null;
  let containerSeen = null;
  const calls = await withFetch(async (c) => {
    if (c.method === 'GET' && c.path.endsWith('/cont-old')) return { json: { status_code: 'FINISHED' } };
    if (c.method === 'POST' && c.path.endsWith('/media_publish')) return { json: { id: 'm1' } };
    if (c.method === 'GET' && c.path.endsWith('/m1')) return { json: { permalink: 'https://www.instagram.com/p/Z/' } };
    return { status: 404, json: { error: { message: `想定外: ${c.method} ${c.path}` } } };
  }, async () => {
    await ig.publishCarousel({ igUserId: 'IG1', accessToken: 't', containerId: 'cont-old', onContainer: (id) => { containerSeen = id; }, onPublished: (id) => { published = id; }, sleep: async () => {} });
  });
  assert(!calls.some((c) => c.method === 'POST' && c.path.endsWith('/media')), 'コンテナを作り直しています');
  assert(published === 'm1' && containerSeen === null, 'コールバックの呼び出しが違います');
});

test('Instagram / Threads: トークン更新のエンドポイントとパラメータ', async () => {
  resetEnv({});
  const ig = lib('instagram.js');
  const th = lib('threads.js');
  await withFetch(async () => ({ json: { access_token: 'NEW', expires_in: 5184000 } }), async () => {});
  const igCalls = await withFetch(async () => ({ json: { access_token: 'NEW', expires_in: 5184000 } }), async () => {
    const r = await ig.refreshLongLivedToken('OLD');
    assert(r.accessToken === 'NEW' && r.expiresInSeconds === 5184000, '戻り値が違います');
  });
  assert(igCalls[0].path.endsWith('/refresh_access_token') && igCalls[0].params.grant_type === 'ig_refresh_token', JSON.stringify(igCalls[0]));
  const thCalls = await withFetch(async () => ({ json: { access_token: 'NEW', expires_in: 5184000 } }), async () => {
    await th.refreshLongLivedToken('OLD');
  });
  assert(thCalls[0].path === '/refresh_access_token' && thCalls[0].params.grant_type === 'th_refresh_token', `Threadsの更新: ${JSON.stringify(thCalls[0])}`);
});

// ── 5) Threads ─────────────────────────────────────────────────────────────
test('Threads: DRY RUN で、子コンテナ → 親（topic_tag付き）→ threads_publish の順に、POSTせずログに出す', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const th = lib('threads.js');
  let fetchCalled = 0;
  const orig = global.fetch;
  global.fetch = async () => { fetchCalled++; throw new Error('通信してはいけません'); };
  let r; let logs;
  try {
    ({ value: r, logs } = await captureConsole(() => th.publishCarousel({ userId: 'TH1', accessToken: 'SECRET_TH_TOKEN', imageUrls: IMAGES, text: '本文です。', topicTag: '読書' })));
  } finally { global.fetch = orig; }
  assert(fetchCalled === 0, `通信が ${fetchCalled} 回ありました`);
  const posts = logs.filter((l) => l.includes('POST'));
  assert(posts.length === 5, `POSTのログが5件のはず: ${posts.length}`);
  assert(posts[0].includes('IMAGE') && posts[0].includes('is_carousel_item') && posts[3].includes('CAROUSEL') && posts[3].includes('"topic_tag":"読書"') && posts[4].includes('threads_publish'), '順序・内容が違います');
  assert(!logs.join('\n').includes('SECRET_TH_TOKEN'), 'ログにトークンが出ています');
  assert(r.mediaId.startsWith('dryrun_'), 'ダミーIDが返っていません');
});

test('Threads: 子コンテナが FINISHED になってから親を作る。子が使えない（4279004）ときは待ってやり直す。失敗の全文（code・subcode・user_title・user_msg・どの段か）を残し、トークンは伏せる', async () => {
  resetEnv({});
  const th = lib('threads.js');
  const imgs = ['a', 'b', 'c'].map((x) => `https://example.com/${x}.jpg`);
  // 1) 子の状態確認が IN_PROGRESS → FINISHED になるまで、親を作らない
  let n = 0; const childPolls = {}; const order = [];
  await withFetch(async (c) => {
    if (c.method === 'POST' && c.params.media_type === 'IMAGE') { const id = `ch${++n}`; order.push(`child:${id}`); return { json: { id } }; }
    if (c.method === 'GET' && /\/ch\d$/.test(c.path)) { const id = c.path.split('/').pop(); childPolls[id] = (childPolls[id] || 0) + 1; return { json: { status: childPolls[id] < 2 ? 'IN_PROGRESS' : 'FINISHED' } }; }
    if (c.method === 'POST' && c.params.media_type === 'CAROUSEL') { order.push('parent'); assert(Object.values(childPolls).every((v) => v >= 2) && Object.keys(childPolls).length === 3, `子が FINISHED になる前に親を作りました: ${JSON.stringify(childPolls)}`); return { json: { id: 'par' } }; }
    if (c.method === 'GET' && c.path.endsWith('/par')) return { json: { status: 'FINISHED' } };
    if (c.method === 'POST' && c.path.endsWith('/threads_publish')) return { json: { id: 'm1' } };
    if (c.method === 'GET' && c.path.endsWith('/m1')) return { json: { permalink: 'https://www.threads.com/x' } };
    return { status: 404, json: { error: { message: `想定外: ${c.method} ${c.path}` } } };
  }, async () => { await th.publishCarousel({ userId: 'U', accessToken: 'SECRET_TH_TOKEN', imageUrls: imgs, text: 'x', topicTag: '読書', sleep: async () => {} }); });
  // 2) 親が 4279004 で失敗しても、待ってやり直して成功する。ほかのエラーはやり直さない
  let parentTries = 0;
  const handler = (failTimes, sub) => async (c) => {
    if (c.method === 'POST' && c.params.media_type === 'IMAGE') return { json: { id: `k${Math.random()}` } };
    if (c.method === 'GET' && /\/k/.test(c.path)) return { json: { status: 'FINISHED' } };
    if (c.method === 'POST' && c.params.media_type === 'CAROUSEL') {
      parentTries++;
      if (parentTries <= failTimes) return { status: 400, json: { error: { message: 'Invalid parameter', code: 100, error_subcode: sub, error_user_title: 'カルーセルの子アイテムが無効です', error_user_msg: 'IDが「123」の子アイテムは無効です。', is_transient: false } } };
      return { json: { id: 'par' } };
    }
    if (c.method === 'GET' && c.path.endsWith('/par')) return { json: { status: 'FINISHED' } };
    if (c.method === 'POST' && c.path.endsWith('/threads_publish')) return { json: { id: 'm1' } };
    if (c.method === 'GET') return { json: { permalink: 'https://www.threads.com/x' } };
    return { status: 404, json: {} };
  };
  let waits = 0;
  await withFetch(handler(2, 4279004), async () => { await th.publishCarousel({ userId: 'U', accessToken: 'T', imageUrls: imgs, text: 'x', sleep: async () => { waits++; } }); });
  assert(parentTries === 3 && waits >= 2, `4279004 は待ってやり直す: 試行 ${parentTries}`);
  parentTries = 0;
  let err;
  await withFetch(handler(99, 4279004), async () => { err = await assertRejects(() => th.publishCarousel({ userId: 'U', accessToken: 'T', imageUrls: imgs, text: 'x', sleep: async () => {} }), 'Invalid parameter'); });
  assert(parentTries === 4, `やり直しは3回まで: 試行 ${parentTries}`);
  for (const w of ['code 100', 'subcode 4279004', 'カルーセルの子アイテムが無効です', 'IDが「123」の子アイテムは無効です。', '[親コンテナ作成]']) assert(err.message.includes(w), `エラー文に「${w}」がありません: ${err.message}`);
  parentTries = 0;
  await withFetch(handler(99, 1), async () => { await assertRejects(() => th.publishCarousel({ userId: 'U', accessToken: 'T', imageUrls: imgs, text: 'x', sleep: async () => {} }), 'subcode 1'); });
  assert(parentTries === 1, `ほかのエラーはやり直さない: ${parentTries}`);
  // 3) トークンは伏せる
  assert(!th.describeApiError({ error: { message: 'bad access_token=SECRET_TH_TOKEN&x=1', code: 190 } }, 400).includes('SECRET_TH_TOKEN'), 'トークンが出ています');
});

test('Threads: 状態確認は status を見る。本文500字・トピックタグ・画像20枚の制限', async () => {
  resetEnv({});
  const th = lib('threads.js');
  let polls = 0;
  const thCalls = await withFetch(async (c) => {
    if (c.method === 'GET') { polls++; return { json: { status: polls < 2 ? 'IN_PROGRESS' : 'FINISHED' } }; }
    return { status: 400, json: {} };
  }, async () => {
    await th.waitForContainer({ containerId: 'c', accessToken: 't', sleep: async () => {} });
  });
  assert(polls === 2, `状態確認 ${polls} 回`);
  assert(thCalls.every((c) => c.params.fields === 'status,error_message'), `Threads の状態確認は fields=status,error_message のはず: ${JSON.stringify(thCalls.map((c) => c.params.fields))}`);
  await withFetch(async () => ({ json: { status: 'ERROR', error_message: 'bad image' } }), async () => {
    await assertRejects(() => th.waitForContainer({ containerId: 'c', accessToken: 't', sleep: async () => {} }), 'bad image');
  });

  const ok500 = 'あ'.repeat(500);
  th.validatePost({ text: ok500, topicTag: '読書' }); // 500字はOK
  await assertRejects(async () => th.validatePost({ text: ok500 + 'い' }), '500字以内');
  await assertRejects(async () => th.validatePost({ text: '' }), '空です');
  await assertRejects(async () => th.validatePost({ text: 'a', topicTag: 'a.b' }), '使えません');
  await assertRejects(async () => th.validatePost({ text: 'a', topicTag: 'a&b' }), '使えません');
  await assertRejects(async () => th.validatePost({ text: 'a', topicTag: 'あ'.repeat(51) }), '1〜50字');
  th.validatePost({ text: '😀'.repeat(500) }); // 絵文字も1文字と数える
  await assertRejects(() => th.publishCarousel({ userId: 'U', accessToken: 't', imageUrls: ['a'], text: 'x' }), '2枚以上');

  // 21枚渡しても、先頭の20枚までしか子コンテナを作らない（DRY RUN で数える）
  resetEnv({ SNS_DRY_RUN: 'true' });
  const { logs } = await captureConsole(() => th.publishCarousel({ userId: 'U', accessToken: 't', imageUrls: new Array(21).fill('https://example.com/x.jpg'), text: 'x' }));
  assert(logs.filter((l) => l.includes('is_carousel_item')).length === 20, '20枚に切られていません');
});

// ── 6) tokens ──────────────────────────────────────────────────────────────
test('tokens: キー名（ig_access_token_expires_at / threads_access_token_expires_at）・期限・エラー文にトークンを出さない', async () => {
  const t = lib('tokens.js');
  const supabase = fakeSupabase();
  await t.saveToken(supabase, 'instagram', 'IGTOK', '2027-01-01T00:00:00Z');
  await t.saveToken(supabase, 'threads', 'THTOK', '2027-02-01T00:00:00Z');
  const keys = supabase._db.app_settings.map((r) => r.key).sort();
  assertEq(keys, ['ig_access_token', 'ig_access_token_expires_at', 'threads_access_token', 'threads_access_token_expires_at'], 'キー名');
  const got = await t.getToken(supabase, 'instagram', new Date('2026-12-02T00:00:00Z'));
  assert(got.token === 'IGTOK' && got.daysLeft === 30, `daysLeft=${got.daysLeft}`);
  assert(t.daysUntil(null) === null && t.daysUntil('不正') === null, '不明な期限はnull');
  assert(t.daysUntil('2026-01-01', new Date('2026-01-03')) < 0, '期限切れは0未満');
  // 未設定
  const e1 = await assertRejects(() => t.requireToken(fakeSupabase(), 'instagram'), 'ig_access_token を登録してください');
  assert(e1.name === 'TokenError', 'TokenError ではありません');
  // 期限切れ（トークンの値はメッセージに出さない）
  const expired = fakeSupabase();
  await t.saveToken(expired, 'threads', 'SECRET_EXPIRED_TOKEN', '2020-01-01T00:00:00Z');
  const e2 = await assertRejects(() => t.requireToken(expired, 'threads'), '有効期限が切れています');
  assert(!e2.message.includes('SECRET_EXPIRED_TOKEN'), 'メッセージにトークンが出ています');
  assert(await t.requireToken(supabase, 'threads', new Date('2026-12-01')) === 'THTOK', '有効なトークンが返りません');
});

// ── 7) notify ──────────────────────────────────────────────────────────────
test('notify: DRY RUN では送らない／環境変数が足りなくても投げない／送信失敗でも投げない', async () => {
  const n = lib('notify.js');
  let sent = [];
  const sender = async (m) => { sent.push(m); };
  resetEnv({ SNS_DRY_RUN: 'true', RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  let r = (await captureConsole(() => n.sendNotification({ subject: 's', text: 't' }, { sender }))).value;
  assert(r.reason === 'dry_run' && sent.length === 0, 'DRY RUN なのに送っています');
  resetEnv({});
  r = (await captureConsole(() => n.sendNotification({ subject: 's', text: 't' }, { sender }))).value;
  assert(r.reason === 'missing_env' && r.missing.includes('ADMIN_NOTIFY_EMAIL') && sent.length === 0, 'missing_env の扱い');
  resetEnv({ RESEND_API_KEY: 'k', ADMIN_NOTIFY_EMAIL: 'a@example.com' });
  r = await n.notifyPublishFailure({ platform: 'threads', publicationId: 'p', postId: 'q', attempts: 2, error: 'エラー' }, { sender });
  assert(r.sent === true && sent.length === 1 && sent[0].to === 'a@example.com' && sent[0].subject.includes('Threads') && sent[0].text.includes('エラー'), JSON.stringify(sent));
  r = (await captureConsole(() => n.sendNotification({ subject: 's', text: 't' }, { sender: async () => { throw new Error('boom'); } }))).value;
  assert(r.sent === false && r.reason === 'send_failed', '送信失敗で投げています');
});

// ── 8) internal ────────────────────────────────────────────────────────────
test('internal: 宛先は URL（無ければ SITE_URL）／どちらも無ければ止める／呼べるのは4つだけ／秘密が32字未満なら止める（通信はしない）', async () => {
  const i = lib('internal.js');
  const secret = 'c'.repeat(40);
  resetEnv({ URL: 'http://localhost:8888/', SITE_URL: 'https://syudoku.com', INTERNAL_FUNCTION_SECRET: secret });
  const req = i.buildInternalRequest('publish', { publication_id: 'p1' });
  assert(req.url === 'http://localhost:8888/.netlify/functions/sns-publish-background', req.url);
  assert(req.headers['X-Internal-Secret'] === secret && JSON.parse(req.body).publication_id === 'p1' && req.method === 'POST', '呼び出しの形が違います');
  assertEq(Object.values(i.INTERNAL_FUNCTIONS), ['sns-generate-background', 'sns-render-background', 'sns-publish-background', 'sns-insights-sync-background']);
  resetEnv({ SITE_URL: 'https://syudoku.com/', INTERNAL_FUNCTION_SECRET: secret });
  assert(i.buildInternalRequest('render', {}).url === 'https://syudoku.com/.netlify/functions/sns-render-background', 'URL が無いときは SITE_URL');
  resetEnv({ INTERNAL_FUNCTION_SECRET: secret });
  await assertRejects(async () => i.buildInternalRequest('publish', {}), 'URL');
  resetEnv({ URL: 'http://localhost:8888', INTERNAL_FUNCTION_SECRET: 'short' });
  await assertRejects(async () => i.buildInternalRequest('publish', {}), 'INTERNAL_FUNCTION_SECRET');
  await assertRejects(async () => i.buildInternalRequest('unknown', {}), '不明な内部関数');
});

// ── 9) publish.js ──────────────────────────────────────────────────────────
test('publish: 正常系（DRY RUN）— published になり、container_id・external_id・permalink が入る。通知なし', async () => {
  resetEnv({ SNS_DRY_RUN: 'true', IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed();
  const calls = { notify: 0 };
  const deps = { notify: { notifyPublishFailure: async () => { calls.notify++; } } };
  const { value: r } = await captureConsole(() => publishOne({ supabase, publicationId: 'pub-1', deps }));
  const row = supabase._db.sns_publications[0];
  assert(r.ok && r.dryRun === true, JSON.stringify(r));
  assert(row.status === 'published' && row.attempts === 1 && row.error_message === null, JSON.stringify(row));
  assert(String(row.external_id).startsWith('dryrun_') && String(row.container_id).startsWith('dryrun_') && row.permalink.startsWith('dryrun://') && row.published_at, JSON.stringify(row));
  assert(calls.notify === 0, '成功なのに通知しています');
});

test('publish: Threads も同じ流れで published（本文・トピックタグ・画像を渡す）', async () => {
  resetEnv({ SNS_DRY_RUN: 'true', THREADS_USER_ID: 'TH1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed({ platform: 'threads' });
  const { deps, calls } = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(r.ok && r.platform === 'threads', JSON.stringify(r));
  const a = calls.threads[0];
  assert(a.userId === 'TH1' && a.text === 'Threadsの本文です。' && a.topicTag === '読書' && a.imageUrls.length === 3 && a.accessToken === 'SECRET_TH_TOKEN_456', '渡した内容が違います');
  assert(calls.instagram.length === 0, 'Instagram を呼んでいます');
  assert(supabase._db.sns_publications[0].status === 'published', '状態が published ではありません');
});

test('フォントの場所: バンドル後（関数のルートの assets/fonts）・Netlify 本番・リポジトリ直下・ソースの階層のどれでも見つかる。無ければ、探した場所を示して失敗する', async () => {
  const { resolveFontDir, fontDirCandidates } = lib('fonts.js');
  const has = (set) => (dir) => set.includes(dir);
  // バンドル後：関数のルート（/var/task）に、エントリのファイルと assets/fonts がある
  const bundle = { dirname: '/var/task', cwd: '/var/task', taskRoot: '/var/task' };
  assert(resolveFontDir({ ...bundle, exists: has(['/var/task/assets/fonts']) }) === '/var/task/assets/fonts', 'バンドルのルート');
  // netlify dev：エントリは .netlify/functions-serve/<関数名>/ にあり、カレントはリポジトリ直下
  const dev = { dirname: '/repo/.netlify/functions-serve/sns-render-background', cwd: '/repo', taskRoot: undefined };
  assert(resolveFontDir({ ...dev, exists: has(['/repo/.netlify/functions-serve/sns-render-background/assets/fonts']) }) === '/repo/.netlify/functions-serve/sns-render-background/assets/fonts', 'dev のバンドル');
  assert(resolveFontDir({ ...dev, exists: has(['/repo/assets/fonts']) }) === '/repo/assets/fonts', 'リポジトリ直下');
  // ソースのまま（netlify/functions/lib から3つ上）
  const src = { dirname: '/repo/netlify/functions/lib', cwd: '/elsewhere', taskRoot: undefined };
  assert(resolveFontDir({ ...src, exists: has(['/repo/assets/fonts']) }) === '/repo/assets/fonts', 'ソースの階層');
  // 本番の LAMBDA_TASK_ROOT
  assert(resolveFontDir({ dirname: '/somewhere/else', cwd: '/x', taskRoot: '/var/task', exists: has(['/var/task/assets/fonts']) }) === '/var/task/assets/fonts', 'LAMBDA_TASK_ROOT');
  const err = await assertRejects(async () => resolveFontDir({ ...src, exists: () => false }), '見つかりません');
  assert(fontDirCandidates(src).every((c) => err.message.includes(c)), '探した場所が文言に無い');
  // 実際のリポジトリ（このテストを実行している場所）でも見つかる
  assert(require('fs').existsSync(path.join(resolveFontDir(), 'NotoSansJP-Bold.ttf')), '実機で見つからない');
});

test('netlify.toml: ネイティブモジュール（@resvg/resvg-js・sharp）は、[functions] 直下の external_node_modules で外部にする（無効な node_bundler_options は使わない）。本番の dependencies にある', async () => {
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  const block = (toml.match(/\n\[functions\]\n([\s\S]*?)(?=\n\[|$)/) || [])[1] || '';
  assert(/^\s*external_node_modules\s*=\s*\[[^\]]*"@resvg\/resvg-js"[^\]]*"sharp"[^\]]*\]/m.test(block) || /^\s*external_node_modules\s*=\s*\[[^\]]*"sharp"[^\]]*"@resvg\/resvg-js"[^\]]*\]/m.test(block), `[functions] 直下に external_node_modules が必要です:\n${block}`);
  assert(!toml.includes('node_bundler_options'), 'node_bundler_options は無効なキーです');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert(pkg.dependencies['@resvg/resvg-js'] && pkg.dependencies.sharp && pkg.dependencies.satori, '本番に入れるのは dependencies（devDependencies ではない）');
});

test('publish: トークンが無い環境（ローカル）でも、DRY RUN なら、ダミーで進んで published。DRY RUN でなければ、今までどおりトークンの未設定で失敗する', async () => {
  const { publishOne } = lib('publish.js');
  resetEnv({ SNS_DRY_RUN: 'true', IG_USER_ID: 'IG1' });
  let supabase = seed({ tokenSet: false });
  let spy = spyDeps();
  const { value: r } = await captureConsole(() => publishOne({ supabase, publicationId: 'pub-1', deps: spy.deps }));
  assert(r.ok && supabase._db.sns_publications[0].status === 'published', JSON.stringify(r));
  assert(spy.calls.instagram[0].accessToken === 'dryrun-token', 'ダミーのトークンを渡すはず');
  // 本番（SNS_DRY_RUN なし）では、トークンが無ければ失敗する（ダミーで進まない）
  resetEnv({ IG_USER_ID: 'IG1' });
  supabase = seed({ tokenSet: false });
  spy = spyDeps();
  const r2 = await captureConsole(() => publishOne({ supabase, publicationId: 'pub-1', deps: spy.deps }));
  assert(!r2.value.ok && r2.value.error.includes('未設定') && spy.calls.instagram.length === 0, JSON.stringify(r2.value));
  assert(supabase._db.sns_publications[0].status === 'failed', '失敗にするはず');
  // DRY RUN でも、トークンが期限切れ・別のエラーなら、ダミーにしない（TokenError だけが対象）
  resetEnv({ SNS_DRY_RUN: 'true', IG_USER_ID: 'IG1' });
  supabase = seed();
  spy = spyDeps();
  const r3 = await captureConsole(() => publishOne({ supabase, publicationId: 'pub-1', deps: { ...spy.deps, tokens: { requireToken: async () => { throw new Error('DB error'); } } } }));
  assert(!r3.value.ok && r3.value.error.includes('DB error'), JSON.stringify(r3.value));
});

test('sns-draft-weekly: ?date= で実行日を指定できるのは SNS_DRY_RUN=true のときだけ（本番では無視）', async () => {
  const { testNow } = require(path.join(FUNCTIONS_DIR, 'sns-draft-weekly.js'));
  const ev = (date) => ({ queryStringParameters: date === undefined ? null : { date } });
  resetEnv({ SNS_DRY_RUN: 'true' });
  assert(testNow(ev('2026-11-14')).toISOString() === '2026-11-14T01:05:00.000Z', '2026-11-14 10:05 JST');
  for (const bad of [undefined, '', '2026-11-14T00:00', '14-11-2026', 'abc', '2026-13-45', '2026-11-14 ']) assert(testNow(ev(bad)) === null, `不正な値 ${bad}`);
  assert(testNow({}) === null && testNow(undefined) === null, 'event なし');
  resetEnv({});
  assert(testNow(ev('2026-11-14')) === null, '本番では無視するはず');
  resetEnv({ SNS_DRY_RUN: 'false' });
  assert(testNow(ev('2026-11-14')) === null, 'false でも無視');
});

test('publish: Instagram のキャプションはハッシュタグ付き', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed();
  const { deps, calls } = spyDeps();
  await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(calls.instagram[0].caption === 'キャプション\n\n#読書 #週読', JSON.stringify(calls.instagram[0].caption));
});

test('publish: 同じ公開を2回呼んでも、2回目は何もしない（公開は1回だけ）', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed();
  const { deps, calls } = spyDeps();
  const r1 = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const r2 = await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(r1.ok && r2.skipped && r2.reason === 'status_published', JSON.stringify(r2));
  assert(calls.instagram.length === 1, `公開が ${calls.instagram.length} 回呼ばれました`);
});

test('publish: 同時に2つ呼んでも、公開されるのは1つだけ', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed();
  const { deps, calls } = spyDeps();
  const [a, b] = await Promise.all([publishOne({ supabase, publicationId: 'pub-1', deps }), publishOne({ supabase, publicationId: 'pub-1', deps })]);
  assert(calls.instagram.length === 1, `公開が ${calls.instagram.length} 回呼ばれました`);
  assert([a, b].filter((x) => x.ok).length === 1 && [a, b].filter((x) => x.skipped).length === 1, JSON.stringify([a, b]));
});

test('publish: 取れない状態（publishing / canceled / 存在しない）は何もしない。failed は再試行できる（attempts が増える）', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  for (const status of ['publishing', 'canceled']) {
    const supabase = seed({ pubStatus: status });
    const { deps, calls } = spyDeps();
    const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
    assert(r.skipped && r.reason === `status_${status}` && calls.instagram.length === 0, `${status}: ${JSON.stringify(r)}`);
  }
  const none = await publishOne({ supabase: seed(), publicationId: 'nope', deps: spyDeps().deps });
  assert(none.skipped && none.reason === 'not_found', JSON.stringify(none));
  const supabase = seed({ pubStatus: 'failed', pub: { attempts: 1, error_message: '前回の失敗' } });
  const { deps } = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const row = supabase._db.sns_publications[0];
  assert(r.ok && row.attempts === 2 && row.status === 'published' && row.error_message === null, JSON.stringify(row));
});

test('publish: 承認していない下書きは公開しない（APIを呼ばず failed ＋ 通知）', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed({ postStatus: 'draft' });
  const { deps, calls } = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const row = supabase._db.sns_publications[0];
  assert(r.ok === false && row.status === 'failed' && row.error_message.includes('承認'), JSON.stringify(row));
  assert(calls.instagram.length === 0 && calls.threads.length === 0, 'APIを呼んでいます');
  assert(calls.notify.length === 1 && calls.notify[0].platform === 'instagram' && calls.notify[0].attempts === 1, '通知が1件のはず');
});

test('publish: 環境変数・トークンが無いときは、何が足りないかを示して failed（トークンの値は出さない）', async () => {
  const { publishOne } = lib('publish.js');
  resetEnv({});
  let supabase = seed();
  let r = await publishOne({ supabase, publicationId: 'pub-1', deps: spyDeps().deps });
  assert(r.ok === false && r.error.includes('IG_USER_ID が未設定です'), r.error);
  resetEnv({ IG_USER_ID: 'IG1' });
  supabase = seed({ tokenSet: false });
  r = await publishOne({ supabase, publicationId: 'pub-1', deps: spyDeps().deps });
  assert(r.ok === false && r.error.includes('ig_access_token を登録してください'), r.error);
  supabase = seed();
  supabase._db.app_settings.find((x) => x.key === 'ig_access_token_expires_at').value = '2020-01-01T00:00:00Z';
  r = await publishOne({ supabase, publicationId: 'pub-1', deps: spyDeps().deps });
  assert(r.ok === false && r.error.includes('有効期限が切れています') && !r.error.includes('SECRET_IG_TOKEN_123'), r.error);
});

test('publish: 失敗の保存と通知。API のエラー文に含まれるトークンは伏せる', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne, safeMessage } = lib('publish.js');
  const supabase = seed();
  const { deps, calls } = spyDeps({
    instagram: { publishCarousel: async () => { throw new Error('boom https://graph.instagram.com/x?access_token=SECRET_IG_TOKEN_123&a=1'); } },
  });
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const row = supabase._db.sns_publications[0];
  assert(r.ok === false && row.status === 'failed' && !row.error_message.includes('SECRET_IG_TOKEN_123') && row.error_message.includes('access_token=***'), row.error_message);
  assert(calls.notify.length === 1 && !JSON.stringify(calls.notify).includes('SECRET_IG_TOKEN_123'), '通知にトークンが出ています');
  assert(safeMessage(new Error('x'.repeat(2000))).length === 500, '長さが抑えられていません');
});

test('publish: 再実行 — container_id を引き継ぐ／EXPIRED・ERROR なら container_id を消す／公開済み（external_id あり）なら再投稿せず permalink だけ取る', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  // 引き継ぐ
  let supabase = seed({ pubStatus: 'failed', pub: { attempts: 1, container_id: 'cont-old' } });
  let s = spyDeps();
  await publishOne({ supabase, publicationId: 'pub-1', deps: s.deps });
  assert(s.calls.instagram[0].containerId === 'cont-old', 'container_id を引き継いでいません');
  // 期限切れ
  supabase = seed({ pubStatus: 'failed', pub: { attempts: 1, container_id: 'cont-old' } });
  const e = new Error('コンテナ EXPIRED'); e.details = { status_code: 'EXPIRED' };
  s = spyDeps({ instagram: { publishCarousel: async () => { throw e; } } });
  await publishOne({ supabase, publicationId: 'pub-1', deps: s.deps });
  assert(supabase._db.sns_publications[0].container_id === null && supabase._db.sns_publications[0].status === 'failed', '期限切れのコンテナが残っています');
  // 公開済み
  supabase = seed({ pubStatus: 'failed', pub: { attempts: 1, external_id: 'media-ig', container_id: 'cont-ig' } });
  s = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps: s.deps });
  assert(r.ok && s.calls.instagram.length === 0 && s.calls.getPermalink.length === 1, '公開済みなのに再投稿しています');
  assert(supabase._db.sns_publications[0].status === 'published' && supabase._db.sns_publications[0].permalink, '結果が保存されていません');
});

test('publish: onPublished（公開直後のIDの保存）に失敗 → failed・attempts を上限に・「公開済みの可能性あり」・通知。再実行しても公開は呼ばれない', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne, MAX_ATTEMPTS } = lib('publish.js');
  const supabase = seed();
  // external_id だけを保存する更新（onPublished）を、{ error } で失敗させる
  supabase.failUpdates((table, patch) => (table === 'sns_publications' && patch.external_id !== undefined && patch.status === undefined ? 'connection lost' : null));
  const { deps, calls } = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const row = supabase._db.sns_publications[0];
  assert(r.ok === false && row.status === 'failed', JSON.stringify(row));
  assert(row.error_message.includes('公開済みの可能性あり。手動で確認'), row.error_message);
  assert(row.attempts === MAX_ATTEMPTS && row.external_id === null, `attempts=${row.attempts} external_id=${row.external_id}`);
  assert(calls.notify.length === 1 && calls.notify[0].error.includes('公開済みの可能性あり'), '通知が1件のはず');
  // 再実行（自動）：上限に達した failed は取らない。公開（publishCarousel）は呼ばれない
  supabase.failUpdates(null);
  const again = await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(again.skipped && again.reason === 'max_attempts', JSON.stringify(again));
  assert(calls.instagram.length === 1, `公開が ${calls.instagram.length} 回呼ばれました（再投稿）`);
  // 自動の再試行の対象（attempts < MAX_ATTEMPTS）から外れている
  assert(!(row.status === 'failed' && row.attempts < MAX_ATTEMPTS), '再試行の対象に残っています');
  // 人が確認したうえでの force のときだけ、取れる
  const forced = await publishOne({ supabase, publicationId: 'pub-1', deps, force: true });
  assert(forced.ok && calls.instagram.length === 2, 'force なら再実行できるはず');
});

test('publish: onContainer（コンテナIDの保存）に失敗 → 公開せずに failed（再試行できる）', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne, MAX_ATTEMPTS } = lib('publish.js');
  const supabase = seed();
  supabase.failUpdates((table, patch) => (patch.container_id !== undefined && patch.status === undefined ? 'connection lost' : null));
  const published = [];
  const { deps, calls } = spyDeps({
    instagram: { publishCarousel: async (a) => { await a.onContainer('cont-x'); published.push('公開'); return { mediaId: 'm', permalink: 'p', containerId: 'cont-x' }; }, getPermalink: async () => 'p' },
  });
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const row = supabase._db.sns_publications[0];
  assert(r.ok === false && row.status === 'failed' && row.error_message.includes('コンテナIDの保存に失敗'), JSON.stringify(row));
  assert(published.length === 0, 'コンテナIDを保存できないのに公開しています');
  assert(row.attempts === 1 && row.attempts < MAX_ATTEMPTS, '通常の失敗（再試行できる）のはず');
  void calls;
});

test('publish: 失敗の保存そのものが失敗しても、例外にならずログに出す（公開は二重にならない）', async () => {
  resetEnv({ IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed({ postStatus: 'draft' });
  supabase.failUpdates((table, patch) => (patch.status === 'failed' ? 'db down' : null));
  const { deps } = spyDeps();
  const { value: r, logs } = await captureConsole(() => publishOne({ supabase, publicationId: 'pub-1', deps }));
  assert(r.ok === false && logs.some((l) => l.includes('失敗の保存に失敗しました')), JSON.stringify(logs));
});

test('ハッシュタグ: 先頭の # を取り除いてから付ける（「##読書」にならない）。空白・空文字は除く', async () => {
  const { normalizeHashtags, buildInstagramCaption } = lib('publish.js');
  assertEq(normalizeHashtags(['#読書', '＃週読', ' 本 ', ' ', '', 'a b', '##x', null, undefined, '#']), ['読書', '週読', '本', 'ab', 'x'], '整形');
  assertEq(buildInstagramCaption({ caption: 'キャプション', hashtags: ['#読書', '週読', ' ', ''] }), 'キャプション\n\n#読書 #週読', '#付き・無しが混在');
  assert(!buildInstagramCaption({ caption: 'c', hashtags: ['#a', '#b'] }).includes('##'), '## が残っています');
  assertEq(buildInstagramCaption({ caption: 'キャプションだけ', hashtags: [] }), 'キャプションだけ', 'タグが無いとき');
  assertEq(buildInstagramCaption({ caption: 'c', hashtags: ['#', ' ', ''] }), 'c', 'タグが全部空のとき');
});

// ── 実行 ────────────────────────────────────────────────────────────────────
async function runDbSmoke() {
  if (process.env.SNS_DRY_RUN !== 'true') {
    throw new Error('--db は SNS_DRY_RUN=true が必須です（Meta への通信・メール送信を止めるため）。例: SNS_DRY_RUN=true node scripts/test-sns-lib.js --db');
  }
  try {
    fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n').forEach((line) => {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    });
  } catch (_) { /* .env が無くても、環境変数があれば動く */ }
  require('./lib/retry-fetch').installRetryFetch(); // 一時的な通信エラーは、数回だけ再試行する（この検証だけ）
  process.env.IG_USER_ID = process.env.IG_USER_ID || 'smoke-ig';
  process.env.THREADS_USER_ID = process.env.THREADS_USER_ID || 'smoke-th';

  const { randomUUID } = require('node:crypto');
  const { getSupabase, BUCKET } = lib('supabase.js');
  const { publishOne } = lib('publish.js');
  const { cleanup } = require('./cleanup-sns-test');
  const supabase = getSupabase();
  const steps = [];
  const ok = (name, cond, detail) => { steps.push({ name, ok: Boolean(cond), detail: detail || '' }); };

  const count = async (table) => {
    const { count: c, error } = await supabase.from(table).select('*', { count: 'exact', head: true });
    if (error) throw new Error(`${table}: ${error.message}`);
    return c;
  };
  const subsBefore = await count('subscribers');
  const testBefore = (await supabase.from('sns_posts').select('id').eq('is_test', true)).data.length;
  ok('開始前に、is_test の行が残っていない', testBefore === 0, `${testBefore}件`);

  const postId = randomUUID();
  const path1 = `dryrun/${postId}/slide_01.jpg`;
  const tinyJpeg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
  const up = await supabase.storage.from(BUCKET).upload(path1, tinyJpeg, { contentType: 'image/jpeg', upsert: true });
  const bucketOk = !up.error;
  ok(`Storage（${BUCKET}/dryrun/）に画像を置ける`, bucketOk, up.error ? up.error.message : '');

  const ins = await supabase.from('sns_posts').insert({
    id: postId, source_title: 'SMOKE TEST', book_title: 'SMOKE TEST', slides: [], caption: 'smoke', hashtags: ['smoke'],
    image_urls: ['https://example.com/1.jpg', 'https://example.com/2.jpg'], status: 'approved', threads_text: 'smoke', origin: 'manual', is_test: true,
  });
  ok('sns_posts に is_test=true の行を作れる', !ins.error, ins.error ? ins.error.message : '');
  const pubIds = {};
  for (const platform of ['instagram', 'threads']) {
    const r = await supabase.from('sns_publications').insert({ post_id: postId, platform, status: 'scheduled', scheduled_at: new Date(Date.now() - 60000).toISOString() }).select().maybeSingle();
    ok(`sns_publications（${platform}）の行を作れる`, !r.error && r.data, r.error ? r.error.message : '');
    pubIds[platform] = r.data && r.data.id;
  }
  const dupe = await supabase.from('sns_publications').insert({ post_id: postId, platform: 'instagram', status: 'scheduled' });
  ok('同じ（post_id, platform）は二重に作れない（unique）', Boolean(dupe.error), '');
  const badStatus = await supabase.from('sns_posts').update({ status: 'published' }).eq('id', postId);
  ok('sns_posts.status は draft / approved / archived 以外を拒否する（check）', Boolean(badStatus.error), '');

  // トークンは、本物を使わず、代役を渡す（app_settings には何も書かない）
  const deps = { tokens: { requireToken: async () => 'smoke-token' } };
  for (const platform of ['instagram', 'threads']) {
    if (!pubIds[platform]) continue;
    const [a, b] = await Promise.all([publishOne({ supabase, publicationId: pubIds[platform], deps }), publishOne({ supabase, publicationId: pubIds[platform], deps })]);
    ok(`${platform}: DRY RUN で published になる（同時に2回呼んでも1回だけ）`, [a, b].filter((x) => x.ok).length === 1 && [a, b].filter((x) => x.skipped).length === 1, JSON.stringify([a.ok, a.skipped, b.ok, b.skipped]));
    const row = (await supabase.from('sns_publications').select('*').eq('id', pubIds[platform]).maybeSingle()).data;
    ok(`${platform}: 状態・external_id（dryrun_）・permalink が保存されている`, row && row.status === 'published' && String(row.external_id).startsWith('dryrun_') && row.permalink && row.attempts === 1, row ? `${row.status}/${row.attempts}` : '行なし');
  }

  // 片付け：まず、何を消すかを確認（--yes なし）→ 消す
  const plan = await cleanup({ supabase, yes: false, log: () => {} });
  ok('片付けの対象は、今作ったテスト行だけ', plan.posts.length === 1 && plan.posts[0].id === postId, `${plan.posts.length}件`);
  await cleanup({ supabase, yes: true, log: () => {} });
  const left = (await supabase.from('sns_posts').select('id').eq('is_test', true)).data.length;
  const pubsLeft = (await supabase.from('sns_publications').select('id').eq('post_id', postId)).data.length;
  ok('片付け後、is_test の行と、紐づく公開（CASCADE）が残っていない', left === 0 && pubsLeft === 0, `posts=${left}, publications=${pubsLeft}`);
  const { listDryrunFiles } = require('./cleanup-sns-test');
  const filesLeft = bucketOk ? (await listDryrunFiles(supabase)).length : 0;
  ok('片付け後、Storage の dryrun/ に画像が残っていない', filesLeft === 0, `${filesLeft}ファイル`);
  const subsAfter = await count('subscribers');
  ok('subscribers の件数が変わっていない', subsBefore === subsAfter, `${subsBefore}→${subsAfter}`);
  return steps;
}

// ── Threads：公開のあと、自分の投稿への返信としてリンクを付ける ───────────────────
test('publish(Threads): 公開が成功したら、本体の投稿IDへの返信として https://syudoku.com/?utm_source=threads を付ける。Instagram には付けない', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1', IG_USER_ID: 'IG1' });
  const { publishOne } = lib('publish.js');
  const { THREADS_LINK } = lib('sns-validate.js');
  const supabase = seed({ platform: 'threads' });
  const { deps, calls } = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(r.ok && r.reply && r.reply.ok === true, JSON.stringify(r));
  assert(calls.reply.length === 1 && calls.reply[0].replyToId === 'media-th' && calls.reply[0].text === THREADS_LINK && calls.reply[0].userId === 'TH1', JSON.stringify(calls.reply));
  assert(!calls.threads[0].text.includes('http'), '本体の本文にリンクは入らない');
  assert(supabase._db.sns_publications[0].status === 'published' && supabase._db.sns_publications[0].error_message === null, '本体は published・エラーなし');
  // Instagram は返信しない
  const ig = seed({ platform: 'instagram' });
  const s2 = spyDeps();
  const r2 = await publishOne({ supabase: ig, publicationId: 'pub-1', deps: s2.deps });
  assert(r2.ok && !r2.reply && s2.calls.reply.length === 0, 'Instagram に返信は付けない');
});

test('publish(Threads): 返信が失敗しても、本体は published のまま。エラーを保存し、メールで知らせる。自動の再試行はしない', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed({ platform: 'threads' });
  const { deps, calls } = spyDeps();
  deps.threads.publishReply = async () => { throw new Error('reply boom https://graph.threads.net/x?access_token=SECRET_TH_TOKEN_456&a=1'); };
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  const row = supabase._db.sns_publications[0];
  assert(r.ok === true && r.reply && r.reply.ok === false, JSON.stringify(r));
  assert(row.status === 'published' && row.external_id === 'media-th' && row.permalink, `本体は published: ${JSON.stringify(row)}`);
  assert(row.error_message.includes('返信') && row.error_message.includes('reply boom') && !row.error_message.includes('SECRET_TH_TOKEN_456'), `エラーの保存（トークンは伏せる）: ${row.error_message}`);
  assert(calls.replyNotify.length === 1 && calls.replyNotify[0].publicationId === 'pub-1' && calls.replyNotify[0].permalink && !calls.replyNotify[0].error.includes('SECRET_TH_TOKEN_456'), '通知');
  assert(calls.notify.length === 0, '公開の失敗の通知は出さない');
  // 通知が失敗しても、公開は成功のまま
  const s3 = seed({ platform: 'threads' });
  const d3 = spyDeps();
  d3.deps.threads.publishReply = async () => { throw new Error('x'); };
  d3.deps.notify.notifyReplyFailure = async () => { throw new Error('mail down'); };
  const { value: r3 } = await captureConsole(() => publishOne({ supabase: s3, publicationId: 'pub-1', deps: d3.deps }));
  assert(r3.ok && s3._db.sns_publications[0].status === 'published', '通知が失敗しても published');
  // 公開済みの行は、もう一度実行しても取られない（返信の再試行・二重投稿をしない）
  const again = await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(again.skipped && calls.replyNotify.length === 1, '再実行されない（返信も通知も増えない）');
});

test('publish(Threads): permalink の取得だけをやり直す経路（external_id あり）でも、公開の成功のあとに返信を付ける（再投稿はしない）', async () => {
  resetEnv({ THREADS_USER_ID: 'TH1' });
  const { publishOne } = lib('publish.js');
  const supabase = seed({ platform: 'threads', pubStatus: 'failed', pub: { external_id: 'media-old', container_id: 'cont-old', attempts: 1 } });
  const { deps, calls } = spyDeps();
  const r = await publishOne({ supabase, publicationId: 'pub-1', deps });
  assert(r.ok && calls.threads.length === 0 && calls.reply.length === 1 && calls.reply[0].replyToId === 'media-old', JSON.stringify({ r, reply: calls.reply }));
});

test('threads.publishReply: DRY RUN は通信せず、TEXT コンテナ（reply_to_id）→ threads_publish の順にログへ。本番は TEXT コンテナ → 処理待ち → 公開。返信先が無い・本文が空は不可', async () => {
  const th = lib('threads.js');
  resetEnv({ SNS_DRY_RUN: 'true' });
  const orig = global.fetch;
  global.fetch = async () => { throw new Error('通信してはいけません'); };
  let r; let logs;
  try { ({ value: r, logs } = await captureConsole(() => th.publishReply({ userId: 'TH1', accessToken: 'SECRET_TH_TOKEN', replyToId: 'dryrun_1', text: 'https://syudoku.com/?utm_source=threads' }))); } finally { global.fetch = orig; }
  const posts = logs.filter((l) => l.includes('POST'));
  assert(posts.length === 2 && posts[0].includes('"media_type":"TEXT"') && posts[0].includes('"reply_to_id":"dryrun_1"') && posts[1].includes('threads_publish'), JSON.stringify(posts));
  assert(!logs.join('\n').includes('SECRET_TH_TOKEN') && String(r).startsWith('dryrun_'), 'トークンを出さない・ダミーID');
  resetEnv({});
  const order = [];
  await withFetch(async (c) => {
    if (c.method === 'POST' && c.params.media_type === 'TEXT') { order.push('text'); assert(c.params.reply_to_id === 'm1' && c.params.text === 'リンク' && !c.params.children, JSON.stringify(c.params)); return { json: { id: 'rc' } }; }
    if (c.method === 'GET' && c.path.endsWith('/rc')) { order.push('wait'); return { json: { status: 'FINISHED' } }; }
    if (c.method === 'POST' && c.path.endsWith('/threads_publish')) { order.push('publish'); assert(c.params.creation_id === 'rc'); return { json: { id: 'reply-1' } }; }
    return { status: 404, json: { error: { message: `想定外: ${c.method} ${c.path}` } } };
  }, async () => { assert((await th.publishReply({ userId: 'U', accessToken: 'T', replyToId: 'm1', text: 'リンク', sleep: async () => {} })) === 'reply-1', '返信のID'); });
  assertEq(order, ['text', 'wait', 'publish'], '順序');
  await assertRejects(() => th.publishReply({ userId: 'U', accessToken: 'T', replyToId: '', text: 'x' }), '返信先');
  await assertRejects(() => th.publishReply({ userId: 'U', accessToken: 'T', replyToId: 'm1', text: '' }), '空');
});

// ── Cowork の下書き（needs_render）を拾って、画像の作成を始める ─────────────────────
test('sns-render-pickup: needs_render を古い順に最大3件。検証 → 条件付きで generating にして render を起動。不合格は failed＋理由', async () => {
  resetEnv({});
  const { pickupNeedsRender } = lib('sns-render-pickup.js');
  const { BOOK, makePlan } = require('./lib/sns-fixtures');
  const plan = makePlan();
  const row = (id, at, over = {}) => ({ id, status: 'draft', gen_status: 'needs_render', origin: 'weekly_auto', is_test: false, book_title: BOOK.title, book_slug: BOOK.slug, issue_label: '第46週', slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags, threads_text: plan.threads_text, threads_topic_tag: '読書', image_urls: [], created_at: at, updated_at: at, ...over });
  const supabase = fakeSupabase();
  supabase._db.sns_posts.push(
    row('p4', '2026-12-04T00:00:00Z'), row('p1', '2026-12-01T00:00:00Z'), row('p3', '2026-12-03T00:00:00Z'), row('p2', '2026-12-02T00:00:00Z'),
    row('ready', '2026-11-01T00:00:00Z', { gen_status: 'ready' }), row('gen', '2026-11-01T00:00:00Z', { gen_status: 'generating' }), row('arch', '2026-11-01T00:00:00Z', { status: 'archived' }),
  );
  const started = []; const failures = [];
  const deps = { books: { fetchBookBySlug: async () => BOOK }, callInternal: async (name, payload) => { started.push([name, payload.post_id]); }, notify: { notifyGenerateFailure: async (a) => { failures.push(a); } } };
  const r = await pickupNeedsRender({ supabase, deps });
  assertEq(started, [['render', 'p1'], ['render', 'p2'], ['render', 'p3']], '古い順に最大3件');
  const get = (id) => supabase._db.sns_posts.find((p) => p.id === id);
  assert(['p1', 'p2', 'p3'].every((id) => get(id).gen_status === 'generating' && get(id).gen_error === null), '起動した行は generating');
  assert(get('p4').gen_status === 'needs_render' && get('ready').gen_status === 'ready' && get('arch').gen_status === 'needs_render', '4件目・対象外の行は触らない');
  assert(r.found === 3 && r.started.length === 3, JSON.stringify(r));
  assert(get('p1').threads_text === plan.threads_text && get('p1').slides.length === 10 && get('p1').status === 'draft', '検証後の内容が保存され、draft のまま');
  // 次の実行で4件目
  started.length = 0;
  await pickupNeedsRender({ supabase, deps });
  assertEq(started, [['render', 'p4']], '次の実行で4件目');
  // 2回目の実行では、generating の行を再び起動しない（二重起動の防止）
  started.length = 0;
  const r3 = await pickupNeedsRender({ supabase, deps });
  assert(r3.found === 0 && started.length === 0, '二重起動なし');
  void failures;
});

test('sns-render-pickup: 検証に通らない行は failed＋gen_error（render は起動しない・メールで知らせる）。禁止語は警告なので通す。起動に失敗したら failed', async () => {
  resetEnv({});
  const { pickupNeedsRender } = lib('sns-render-pickup.js');
  const { BOOK, makePlan } = require('./lib/sns-fixtures');
  const plan = makePlan();
  const base = { status: 'draft', gen_status: 'needs_render', origin: 'weekly_auto', is_test: false, book_title: BOOK.title, book_slug: BOOK.slug, slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags, threads_text: plan.threads_text, threads_topic_tag: '読書', image_urls: [], updated_at: '2026-12-01T00:00:00Z' };
  const supabase = fakeSupabase();
  supabase._db.sns_posts.push(
    { ...base, id: 'long', created_at: '2026-12-01T00:00:00Z', threads_text: 'あ'.repeat(301) },
    { ...base, id: 'nine', created_at: '2026-12-02T00:00:00Z', slides: plan.slides.slice(0, 9) },
    { ...base, id: 'forbidden', created_at: '2026-12-03T00:00:00Z', caption: `${plan.caption}絶対に読んでください。` },
  );
  const started = []; const failures = [];
  const deps = { books: { fetchBookBySlug: async () => BOOK }, callInternal: async (n, p) => { started.push(p.post_id); }, notify: { notifyGenerateFailure: async (a) => { failures.push(a); } } };
  const r = await pickupNeedsRender({ supabase, deps });
  const get = (id) => supabase._db.sns_posts.find((p) => p.id === id);
  assert(get('long').gen_status === 'failed' && get('long').gen_error.includes('300字以内'), get('long').gen_error);
  assert(get('nine').gen_status === 'failed' && get('nine').gen_error.includes('10枚'), get('nine').gen_error);
  assert(get('forbidden').gen_status === 'generating' && started.join() === 'forbidden', '禁止語は警告：画像は作る（承認のときに止まる）');
  assert(r.invalid.length === 2 && failures.length === 2 && failures[0].postId === 'long', JSON.stringify(r));
  // 起動に失敗
  const s2 = fakeSupabase();
  s2._db.sns_posts.push({ ...base, id: 'x', created_at: '2026-12-01T00:00:00Z' });
  const f2 = [];
  const r2 = await captureConsole(() => pickupNeedsRender({ supabase: s2, deps: { ...deps, callInternal: async () => { throw new Error('HTTP 500'); }, notify: { notifyGenerateFailure: async (a) => { f2.push(a); } } } }));
  assert(s2._db.sns_posts[0].gen_status === 'failed' && s2._db.sns_posts[0].gen_error.includes('画像の作成を開始できませんでした') && f2.length === 1 && r2.value.errors.length === 1, JSON.stringify(s2._db.sns_posts[0]));
});

test('sns-render-pickup: 同時に2つ動いても、起動は1回（条件付き更新で generating を取れた方だけ）', async () => {
  resetEnv({});
  const { pickupNeedsRender } = lib('sns-render-pickup.js');
  const { BOOK, makePlan } = require('./lib/sns-fixtures');
  const plan = makePlan();
  const supabase = fakeSupabase();
  supabase._db.sns_posts.push({ id: 'z', status: 'draft', gen_status: 'needs_render', origin: 'manual', is_test: false, book_title: BOOK.title, book_slug: BOOK.slug, slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags, threads_text: plan.threads_text, threads_topic_tag: '読書', image_urls: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
  const started = [];
  const deps = { books: { fetchBookBySlug: async () => BOOK }, callInternal: async (n, p) => { started.push(p.post_id); }, notify: { notifyGenerateFailure: async () => {} } };
  await Promise.all([pickupNeedsRender({ supabase, deps }), pickupNeedsRender({ supabase, deps })]);
  assertEq(started, ['z'], '起動は1回');
});

test('sns-render-job: pickup が generating にした行を、そのまま受け取って画像を作り ready にする（Cowork の行 → ready まで）', async () => {
  resetEnv({ SNS_DRY_RUN: 'true' });
  const { pickupNeedsRender } = lib('sns-render-pickup.js');
  const { runRenderJob } = lib('sns-render-job.js');
  const { BOOK, makePlan } = require('./lib/sns-fixtures');
  const plan = makePlan();
  const supabase = fakeSupabase();
  supabase._db.sns_posts.push({ id: 'cw', status: 'draft', gen_status: 'needs_render', origin: 'weekly_auto', is_test: true, book_title: BOOK.title, book_slug: BOOK.slug, slides: plan.slides, hook: plan.hook, caption: plan.caption, hashtags: plan.hashtags, threads_text: plan.threads_text, threads_topic_tag: '読書', image_urls: [], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
  let job;
  const deps = { books: { fetchBookBySlug: async () => BOOK }, callInternal: async (n, p) => { job = p.post_id; }, notify: { notifyGenerateFailure: async () => {} } };
  await captureConsole(() => pickupNeedsRender({ supabase, deps }));
  assert(job === 'cw', '起動');
  const { value: res } = await captureConsole(() => runRenderJob({ supabase, postId: job }));
  const row = supabase._db.sns_posts[0];
  assert(res.ok && row.gen_status === 'ready' && row.image_urls.length === 10 && row.status === 'draft', JSON.stringify({ res, gen: row.gen_status, n: row.image_urls.length }));
});

test('sns-publish-due: 最初に needs_render を拾い、拾うのに失敗しても公開の起動は続ける。netlify.toml は15分ごとのまま', async () => {
  const src = fs.readFileSync(path.join(FUNCTIONS_DIR, 'sns-publish-due.js'), 'utf8');
  assert(src.indexOf('pickupNeedsRender({') > 0 && src.indexOf('pickupNeedsRender({') < src.indexOf('runDue({'), '最初に拾う');
  assert(/try \{\s*pickup = await pickupNeedsRender/.test(src), '失敗しても公開の起動は続ける');
  assert(!/threads_publish/.test(src), 'ここから threads_publish は呼ばない');
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  assert(/\[functions\."sns-publish-due"\]\s*\n\s*schedule = "\*\/15 \* \* \* \*"/.test(toml), '15分ごと');
});


// ── 登録フォーム・migration の記録 ──────────────────────────────────────────
test('登録フォーム: トップの script.js に、デモ用の送信処理（擬似的な「登録完了」）が残っていない。送信は newsletter.js だけが行う', async () => {
  const script = fs.readFileSync(path.join(ROOT, 'script.js'), 'utf8');
  assert(!/initNewsletterForm/.test(script) && !script.includes('✓ 登録完了') && !/getElementById\('newsletter-form'\)/.test(script), 'script.js が newsletter-form に触っています（newsletter.js と二重に動き、ボタンが「送信中…」のまま戻らなくなる）');
  const nl = fs.readFileSync(path.join(ROOT, 'newsletter.js'), 'utf8');
  assert(nl.includes('/.netlify/functions/subscribe') && /newsletter-form/.test(nl), 'newsletter.js が subscribe に送る');
  const index = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert(/<form[^>]*id="newsletter-form"/.test(index) && index.includes('newsletter.js'), 'トップの登録フォーム');
  const gen = fs.readFileSync(path.join(ROOT, 'scripts', 'generate-pages.js'), 'utf8');
  assert(/id="newsletter-form"/.test(gen) && gen.includes('/newsletter.js'), '記事ページの登録フォーム');
});

test('migration（記録用）: gen_status に needs_render を足した変更が supabase/migrations/ にある。許される値は4つ', async () => {
  const dir = path.join(ROOT, 'supabase', 'migrations');
  const f = fs.readdirSync(dir).find((x) => /needs_render/.test(x));
  assert(f, 'needs_render の migration が見つかりません');
  const sql = fs.readFileSync(path.join(dir, f), 'utf8');
  assert(/drop constraint sns_posts_gen_status_check/i.test(sql) && /add constraint sns_posts_gen_status_check/i.test(sql), '制約の付け替え');
  assert(/check \(gen_status in \('generating','ready','failed','needs_render'\)\)/i.test(sql), '値の一覧');
  assert(/実行しない/.test(sql), '「実行しない」の記録用であること');
});


(async () => {
  let failed = 0;
  console.log('■ オフライン検証');
  for (const t of tests) {
    try {
      const detail = await t.fn();
      results.push({ name: t.name, ok: true });
      console.log(`  PASS  ${t.name}${detail ? `（${detail}）` : ''}`);
    } catch (err) {
      failed++;
      results.push({ name: t.name, ok: false });
      console.log(`  FAIL  ${t.name}\n        → ${err.message}`);
    } finally {
      resetEnv(Object.fromEntries(Object.entries(ORIGINAL_ENV).filter(([, v]) => v !== undefined)));
    }
  }
  console.log(`\n  ${tests.length - failed}/${tests.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);

  if (process.argv.includes('--db')) {
    console.log('\n■ DB の確認（SNS_DRY_RUN=true。is_test=true の行だけを作り、最後に片付ける）');
    try {
      const steps = await runDbSmoke();
      for (const s of steps) {
        if (!s.ok) failed++;
        console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}${!s.ok && s.detail ? `\n        → ${s.detail}` : ''}`);
      }
      console.log(`\n  ${steps.filter((s) => s.ok).length}/${steps.length} 件 PASS`);
    } catch (err) {
      failed++;
      console.log(`  FAIL  DBの確認が途中で止まりました\n        → ${err.message}\n        （残った行は、node scripts/cleanup-sns-test.js --yes で片付けられます）`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
