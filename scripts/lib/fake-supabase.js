'use strict';

/**
 * supabase-js の、テストで使う範囲だけの代役（メモリ上の表）。ネットワーク・DBには触らない。
 * 本物と同じく、失敗しても例外ではなく { data, error } を返す。
 *
 *   const sb = fakeSupabase({ sns_posts: [...] });
 *   sb._db            … 表の中身
 *   sb.failUpdates(fn) … fn(table, patch) が文字列を返したとき、その更新を { error } で失敗させる
 *   sb.storage        … Storage の代役（upload / getPublicUrl / list / remove）。sb._files に保存したものが入る
 *   sb.uniqueWeeklyAuto … true のとき、sns_posts の部分ユニークインデックス
 *                        （book_slug, origin='weekly_auto' and status<>'archived' and not is_test）を再現する
 */

function fakeSupabase(initial = {}) {
  const db = { sns_posts: [], sns_publications: [], app_settings: [], sns_insights: [], sns_account_daily: [], subscribers: [], _failUpdate: null, ...initial };
  const files = new Map(); // `${bucket}/${path}` → Buffer
  let seq = 0;

  function builder(table) {
    const st = { op: 'select', filters: [], patch: null, selectCalled: false, single: false, row: null, opts: null, orderBy: null, limit: null };
    const api = {
      select() { st.selectCalled = true; return api; },
      insert(row) { st.op = 'insert'; st.row = row; return api; },
      update(patch) { st.op = 'update'; st.patch = patch; return api; },
      upsert(row, opts) { st.op = 'upsert'; st.row = row; st.opts = opts; return api; },
      delete() { st.op = 'delete'; return api; },
      eq(k, v) { st.filters.push((r) => r[k] === v); return api; },
      neq(k, v) { st.filters.push((r) => r[k] !== v); return api; },
      in(k, vs) { st.filters.push((r) => vs.includes(r[k])); return api; },
      lt(k, v) { st.filters.push((r) => r[k] != null && r[k] < v); return api; },
      lte(k, v) { st.filters.push((r) => r[k] != null && r[k] <= v); return api; },
      gt(k, v) { st.filters.push((r) => r[k] != null && r[k] > v); return api; },
      gte(k, v) { st.filters.push((r) => r[k] != null && r[k] >= v); return api; },
      is(k, v) { st.filters.push((r) => (v === null ? r[k] == null : r[k] === v)); return api; },
      order(k, o) { st.orderBy = { k, asc: !(o && o.ascending === false) }; return api; },
      limit(n) { st.limit = n; return api; },
      maybeSingle() { st.single = true; return api; },
      single() { st.single = true; return api; },
      then(resolve, reject) { return Promise.resolve(exec()).then(resolve, reject); },
    };

    function violatesWeeklyUnique(row, ignore) {
      if (!api._unique || table !== 'sns_posts') return false;
      const hit = (r) => r !== ignore && r.origin === 'weekly_auto' && r.status !== 'archived' && !r.is_test;
      if (!hit(row)) return false;
      return db[table].some((r) => hit(r) && r.book_slug === row.book_slug);
    }

    function exec() {
      let rows = db[table].filter((r) => st.filters.every((f) => f(r)));
      if (st.orderBy) {
        const { k, asc } = st.orderBy;
        rows = rows.slice().sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (asc ? 1 : -1));
      }
      if (st.limit != null) rows = rows.slice(0, st.limit);
      const out = (list) => ({ data: st.single ? list[0] || null : list, error: null });

      if (st.op === 'insert') {
        if (table === 'sns_publications' && db[table].some((r) => r.post_id === st.row.post_id && r.platform === st.row.platform)) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "sns_publications_post_id_platform_key"' } };
        }
        const defaults = table === 'sns_publications'
          ? { status: 'scheduled', attempts: 0, container_id: null, external_id: null, permalink: null, error_message: null, published_at: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
          : table === 'sns_posts'
          ? { status: 'draft', gen_status: 'ready', origin: 'manual', is_test: false, render_warnings: [], hashtags: [], image_urls: [], created_at: new Date(Date.now() + seq).toISOString() }
          : {};
        const row = { id: `${table}-${++seq}`, ...defaults, ...st.row };
        if (violatesWeeklyUnique(row, null)) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "sns_posts_weekly_auto_book_uniq"' } };
        }
        db[table].push(row);
        return st.selectCalled ? out([row]) : { data: null, error: null };
      }
      if (st.op === 'upsert') {
        const key = st.opts && st.opts.onConflict;
        const keys = key ? key.split(',').map((k) => k.trim()) : null; // 複数の列（例: publication_id,captured_on）にも対応
        const hit = keys ? db[table].find((r) => keys.every((k) => r[k] === st.row[k])) : null;
        if (hit) Object.assign(hit, st.row); else db[table].push({ ...st.row });
        return { data: null, error: null };
      }
      if (st.op === 'update') {
        // テスト用：特定の更新だけ、supabase-js と同じく「例外ではなく { error } を返す」失敗にする
        const injected = db._failUpdate ? db._failUpdate(table, st.patch) : null;
        if (injected) return { data: null, error: { message: injected } };
        rows.forEach((r) => Object.assign(r, st.patch)); // 同期で行うので、競合しても1件しか通らない
        if (!st.selectCalled) return { data: null, error: null };
        return out(rows);
      }
      if (st.op === 'delete') {
        db[table] = db[table].filter((r) => !rows.includes(r));
        return { data: null, error: null };
      }
      return out(rows);
    }
    return api;
  }

  const client = {
    from(table) {
      const b = builder(table);
      b._unique = client.uniqueWeeklyAuto;
      return b;
    },
    _db: db,
    _files: files,
    uniqueWeeklyAuto: false,
    failUpdates(fn) { db._failUpdate = fn; },
    storage: {
      from(bucket) {
        return {
          async upload(path, buffer) { files.set(`${bucket}/${path}`, buffer); return { data: { path }, error: null }; },
          getPublicUrl(path) { return { data: { publicUrl: `https://storage.example.com/${bucket}/${path}` } }; },
          async list(prefix) {
            const base = `${bucket}/${prefix}/`;
            const names = new Map();
            for (const key of files.keys()) {
              if (!key.startsWith(base)) continue;
              const rest = key.slice(base.length);
              const [first, ...others] = rest.split('/');
              names.set(first, others.length ? { name: first, id: null } : { name: first, id: key });
            }
            return { data: [...names.values()], error: null };
          },
          async remove(paths) { paths.forEach((p) => files.delete(`${bucket}/${p}`)); return { data: [], error: null }; },
        };
      },
    },
  };
  return client;
}

module.exports = { fakeSupabase };
