'use strict';

/**
 * 15分ごと（netlify.toml の cron で指定）に、期限の来た公開を起動し、止まったままの publishing を救済する
 * （Scheduled Function。netlify.toml に登録）。承認していない下書きは、起動しない。
 * 起動は callInternal('publish') で行い、公開そのものは待たない（Scheduled Function は30秒で切れるため）。
 * ルールの詳細は lib/sns-due.js。
 *
 * 最初に、Cowork の Claude が書いた下書き（gen_status='needs_render'）を古い順に最大3件拾い、画像の作成を始める
 * （lib/sns-render-pickup.js）。ここが失敗しても、公開の起動は止めない。
 */

const { getSupabase } = require('./lib/supabase');
const { MissingEnvError } = require('./lib/env');
const { runDue } = require('./lib/sns-due');
const { pickupNeedsRender } = require('./lib/sns-render-pickup');
const internal = require('./lib/internal');
const notify = require('./lib/notify');

exports.handler = async function () {
  try {
    const supabase = getSupabase();
    let pickup = { found: 0, started: [], invalid: [], errors: [] };
    try {
      pickup = await pickupNeedsRender({ supabase, deps: { callInternal: internal.callInternal } });
      if (pickup.found) console.log(`[sns-publish-due] 画像待ち ${pickup.found} 件 / 作成を開始 ${pickup.started.length} 件 / 検証で不合格 ${pickup.invalid.length} 件 / 失敗 ${pickup.errors.length} 件`);
    } catch (err) {
      console.error('[sns-publish-due] 画像待ちの下書きを拾えませんでした:', err.message);
      pickup.errors.push({ error: err.message });
    }
    const result = { pickup, ...(await runDue({ supabase, deps: { callInternal: internal.callInternal } })) };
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
