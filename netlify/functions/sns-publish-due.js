'use strict';

/**
 * 15分ごと（netlify.toml の cron で指定）に、期限の来た公開を起動し、止まったままの publishing を救済する
 * （Scheduled Function。netlify.toml に登録）。承認していない下書きは、起動しない。
 * 起動は callInternal('publish') で行い、公開そのものは待たない（Scheduled Function は30秒で切れるため）。
 * ルールの詳細は lib/sns-due.js。
 */

const { getSupabase } = require('./lib/supabase');
const { MissingEnvError } = require('./lib/env');
const { runDue } = require('./lib/sns-due');
const internal = require('./lib/internal');
const notify = require('./lib/notify');

exports.handler = async function () {
  try {
    const result = await runDue({ supabase: getSupabase(), deps: { callInternal: internal.callInternal } });
    console.log(`[sns-publish-due] 救済 ${result.rescued.length} 件 / 起動 ${result.started.length} 件（対象 ${result.found} 件、起動の失敗 ${result.errors.length} 件）`);
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (err) {
    console.error('[sns-publish-due] error:', err.message);
    if (err instanceof MissingEnvError) {
      await notify.sendNotification({ subject: '【週読】予約の公開を確認できませんでした', text: err.message });
    }
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
