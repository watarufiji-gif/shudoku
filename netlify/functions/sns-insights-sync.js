'use strict';

/**
 * 毎日 04:30 JST（UTC 30 19 * * *）に、投稿ごと・アカウント単位の数字を取得して保存する
 * （Scheduled Function。netlify.toml に登録）。
 * まず20秒の期限つきで直接処理し、終わらなかった分だけを、10件ずつ sns-insights-sync-background に渡す。
 * 取得の方針（30日以内・dryrun_ はスキップ・取れなかった指標は raw に残す・認証エラーの通知）は lib/sns-insights.js。
 */

const { getSupabase } = require('./lib/supabase');
const { MissingEnvError } = require('./lib/env');
const { runInsightsSync } = require('./lib/sns-insights');
const internal = require('./lib/internal');
const notify = require('./lib/notify');

exports.handler = async function () {
  try {
    const result = await runInsightsSync({ supabase: getSupabase(), deps: { callInternal: internal.callInternal } });
    const line = Object.entries(result.platforms).map(([p, i]) => `${p}=${i.status}(${i.processed}件${i.deferred ? `・持ち越し${i.deferred}` : ''})`).join(' / ');
    console.log(`[sns-insights-sync] ${line}`);
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (err) {
    console.error('[sns-insights-sync] error:', err.message);
    if (err instanceof MissingEnvError) {
      await notify.sendNotification({ subject: '【週読】数字の自動取得を始められませんでした', text: err.message });
    }
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
