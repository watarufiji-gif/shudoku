'use strict';

/**
 * 公開の本体。lib/publish.js の publishOne（二重投稿の防止・承認の確認・結果の保存・失敗の通知）を呼ぶ。
 * Background Function（sns-publish-background.js）は、これを呼ぶだけの薄い入口にしてある。
 * Background Functions が使えなかった場合は、起動の部分（lib/internal.js）と入口だけを差し替えれば、
 * この中身は GitHub Actions（scripts/run-sns-job.js など）からも、そのまま動かせる。
 *
 *   force … true のときだけ、再試行の上限（attempts>=3）に達した failed も取る。
 *           人が確認したうえでの再実行（sns-admin の force_republish）からだけ、内部呼び出しで渡される
 */

const { publishOne } = require('./publish');

async function runPublishJob({ supabase, publicationId, force = false, deps = {} }) {
  return publishOne({ supabase, publicationId, force: Boolean(force), deps });
}

module.exports = { runPublishJob };
