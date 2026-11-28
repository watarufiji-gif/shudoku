#!/usr/bin/env node
'use strict';

/**
 * preview-motifs.js — 週読の絵柄（線画モチーフ）の確認用。
 *   node scripts/preview-motifs.js
 * reports/motifs/ に、モチーフの一覧（sheet.png）と、1枚目の見本（hook-*.png）を保存する（reports/ は .gitignore 済み）。
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { MOTIF_IDS, MOTIFS, motifSvg, COLORS } = require('../netlify/functions/lib/motifs');
const { renderCarousel } = require('../netlify/functions/lib/render-carousel');

const OUT = path.join(__dirname, '..', 'reports', 'motifs');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const cell = 300;
  const cols = 5;
  const rows = Math.ceil(MOTIF_IDS.length / cols);
  const tiles = [];
  for (const [i, id] of MOTIF_IDS.entries()) {
    const png = await sharp(Buffer.from(motifSvg(id)), { density: 72 * (cell - 40) / 240 }).resize(cell - 40, cell - 40).png().toBuffer();
    tiles.push({ input: png, left: (i % cols) * cell + 20, top: Math.floor(i / cols) * cell + 20 });
  }
  await sharp({ create: { width: cols * cell, height: rows * cell, channels: 3, background: COLORS.bg } }).composite(tiles).png().toFile(path.join(OUT, 'sheet.png'));
  const slide = (headline, subtext, motifs) => [{ index: 1, role: 'hook', headline, subtext, motifs }];
  const samples = {
    'hook-letter-camellia': slide('最後に手書きで宛名を書いたのは、誰宛てでしたか。', '', ['letter', 'camellia']),
    'hook-single': slide('読む時間は、静かに取り戻せる。', '今週の一冊', ['book']),
    'hook-none': slide('読む時間は、静かに取り戻せる。', '今週の一冊', []),
  };
  for (const [name, slides] of Object.entries(samples)) {
    const [r] = await renderCarousel([...slides, { index: 2, role: 'cta', headline: 'x', subtext: '' }]);
    fs.writeFileSync(path.join(OUT, `${name}.jpg`), r.buffer);
  }
  console.log('保存しました:', OUT, MOTIF_IDS.map((id) => `${id}=${MOTIFS[id].label}`).join(' '));
})().catch((e) => { console.error(e); process.exit(1); });
