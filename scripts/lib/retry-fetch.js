'use strict';

/**
 * 検証スクリプト（--db）用：一時的な通信エラー（"fetch failed"）を、数回だけ待って再試行する。
 * 本番のコード（netlify/functions）には入れない。接続の段階で失敗したものだけが対象。
 */
function installRetryFetch({ attempts = 5, baseDelayMs = 600 } = {}) {
  const original = globalThis.fetch;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  globalThis.fetch = async (...args) => {
    for (let i = 1; ; i++) {
      try {
        return await original(...args);
      } catch (err) {
        const transient = err && /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR/.test(`${err.message} ${err.cause && err.cause.code}`);
        if (!transient || i >= attempts) throw err;
        await sleep(baseDelayMs * i);
      }
    }
  };
  return () => { globalThis.fetch = original; };
}

module.exports = { installRetryFetch };
