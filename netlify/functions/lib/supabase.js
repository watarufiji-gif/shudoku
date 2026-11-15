'use strict';

/**
 * service role の Supabase クライアント。既存の関数と同じ環境変数名
 * （SUPABASE_URL / SUPABASE_SERVICE_KEY）を使い、足りないときは MissingEnvError。
 * RLS はポリシー無し（service role からのみ読み書き）の方針のため、このキーはサーバー側だけで使う。
 */

const { createClient } = require('@supabase/supabase-js');
const { requireEnv } = require('./env');

// カルーセル画像を置く Storage バケット（既存の instagram-render と同じ名前・同じ上書き用の変数）
const BUCKET = process.env.SUPABASE_INSTAGRAM_BUCKET || 'instagram-carousels';

let cached = null; // { url, key, client }

function getSupabase() {
  const env = requireEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_KEY']);
  // 接続先・キーが変わったときは、作り直す（古い接続情報のクライアントを使い回さない）
  if (cached && cached.url === env.SUPABASE_URL && cached.key === env.SUPABASE_SERVICE_KEY) return cached.client;
  cached = { url: env.SUPABASE_URL, key: env.SUPABASE_SERVICE_KEY, client: createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY) };
  return cached.client;
}

module.exports = { getSupabase, BUCKET };
