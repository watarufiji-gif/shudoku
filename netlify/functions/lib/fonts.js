'use strict';

const fs = require('fs');
const path = require('path');

const FONT_FILE = 'NotoSansJP-Bold.ttf';

/**
 * フォントの置き場所を探す。Netlify の関数は、1つのファイルにまとめられ（バンドル）、netlify.toml の included_files の
 * assets/fonts/ は、関数のルートに assets/fonts/ としてコピーされる。ソースのままの階層（テスト・ローカル）とは違うため、
 * 次の候補を順に見て、最初に見つかった場所を使う。
 *   1) バンドルのルート（このファイルのあるディレクトリの assets/fonts） 2) その1つ上
 *   3) LAMBDA_TASK_ROOT/assets/fonts（Netlify の本番）  4) 実行時のカレント/assets/fonts（リポジトリの直下）
 *   5) ソースのままの階層（netlify/functions/lib から3つ上）
 */
function fontDirCandidates({ dirname = __dirname, cwd = process.cwd(), taskRoot = process.env.LAMBDA_TASK_ROOT } = {}) {
  return [
    path.join(dirname, 'assets', 'fonts'),
    path.join(dirname, '..', 'assets', 'fonts'),
    ...(taskRoot ? [path.join(taskRoot, 'assets', 'fonts')] : []),
    path.join(cwd, 'assets', 'fonts'),
    path.join(dirname, '..', '..', '..', 'assets', 'fonts'),
  ];
}

function resolveFontDir(opts = {}) {
  const exists = opts.exists || ((dir) => fs.existsSync(path.join(dir, FONT_FILE)));
  const candidates = fontDirCandidates(opts);
  const found = candidates.find(exists);
  if (!found) throw new Error(`フォント（assets/fonts/${FONT_FILE}）が見つかりません。探した場所: ${candidates.join(' / ')}`);
  return found;
}

let cached = null;

function loadFonts() {
  if (cached) return cached;
  const dir = resolveFontDir();
  const bold = fs.readFileSync(path.join(dir, 'NotoSansJP-Bold.ttf'));
  const regular = fs.readFileSync(path.join(dir, 'NotoSansJP-Regular.ttf'));
  cached = [
    { name: 'NotoSansJP', data: regular, weight: 400, style: 'normal' },
    { name: 'NotoSansJP', data: bold, weight: 700, style: 'normal' },
  ];
  return cached;
}

module.exports = { loadFonts, resolveFontDir, fontDirCandidates };
