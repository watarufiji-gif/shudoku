#!/usr/bin/env node
'use strict';
/**
 * /admin-sns の見本表示（?mock=1）のスクリーンショットを reports/admin-sns/ に保存する。
 *   前提: python3 -m http.server 8080 を起動しておく。
 *   node scripts/shoot-admin-sns.js
 */
const path = require('path');
const { chromium } = require('playwright');
const OUT = path.join(__dirname, '..', 'reports', 'admin-sns');
const BASE = process.env.BASE || 'http://localhost:8080/admin-sns.html?mock=1';

const full = [
  ['drafts', 'tab=drafts'], ['table', 'tab=table'], ['settings', 'tab=settings'], ['drafts-with-test', 'tab=drafts&test=1'],
];
const dialogs = [
  ['publish-now', 'tab=drafts&demo=publish-now'], ['resolve', 'tab=drafts&demo=resolve'], ['resolve-filled', 'tab=drafts&demo=resolve-filled'],
];

(async () => {
  const browser = await chromium.launch();
  for (const w of [375, 1280]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: w === 375 ? 812 : 900 }, deviceScaleFactor: w === 375 ? 2 : 1 });
    for (const [name, q] of full) {
      const page = await ctx.newPage();
      await page.goto(`${BASE}&${q}`);
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(OUT, `${name}-${w}.png`), fullPage: true });
      await page.close();
    }
    for (const [name, q] of dialogs) {
      const page = await ctx.newPage();
      await page.goto(`${BASE}&${q}`);
      await page.waitForTimeout(500);
      await page.screenshot({ path: path.join(OUT, `${name}-${w}.png`) });
      await page.close();
    }
    // 先頭の1画面（赤い帯・タブ・最初のカード）
    const top = await ctx.newPage();
    await top.goto(`${BASE}&tab=drafts`);
    await top.waitForTimeout(500);
    await top.screenshot({ path: path.join(OUT, `drafts-firstview-${w}.png`) });
    await ctx.close();
  }
  await browser.close();
})();
