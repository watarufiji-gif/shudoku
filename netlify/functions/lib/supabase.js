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

let cached = null;

function getSupabase() {
  if (cached) return cached;
  const env = requireEnv(['SUPABASE_URL', 'SUPABASE_SERVICE_KEY']);
  cached = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
  return cached;
}

module.exports = { getSupabase, BUCKET };
