'use strict';

/**
 * 毎週月曜 04:10 JST（UTC 10 19 * * 0）に、Instagram と Threads の長期アクセストークンを更新する
 * （Scheduled Function。netlify.toml に登録）。旧 instagram-token-refresh.js（月1回）は、Phase 7 で消すまで、そのまま残す。
 * 更新の方針（未設定は何もしない・24時間たっていないものはスキップ・失敗して期限が近ければメール・トークンの値は出さない）は
 * lib/token-refresh.js。
 */

const { getSupabase } = require('./lib/supabase');
const { MissingEnvError } = require('./lib/env');
const { refreshAll } = require('./lib/token-refresh');
const notify = require('./lib/notify');

exports.handler = async function () {
  try {
    const results = await refreshAll({ supabase: getSupabase() });
    console.log(`[sns-token-refresh] ${results.map((r) => `${r.platform}=${r.outcome}`).join(' / ')}`);
    return { statusCode: 200, body: JSON.stringify({ results }) };
  } catch (err) {
    console.error('[sns-token-refresh] error:', err.message);
    if (err instanceof MissingEnvError) {
      await notify.sendNotification({ subject: '【週読】アクセストークンの更新を始められませんでした', text: err.message });
    }
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
