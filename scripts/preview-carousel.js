#!/usr/bin/env node
'use strict';

/**
 * preview-carousel.js — カルーセル画像テンプレート v2（禁則処理）の検証ツール。
 *
 *   node scripts/preview-carousel.js
 *
 * ・検証用の文章（5パターン）を、現行の v2 と、git の HEAD にある v1 の両方で描画し、
 *   v1 | v2 を左右に並べた PNG を reports/carousel-v2/ に保存する（reports/ は .gitignore 済み）。
 * ・折り返しの自動チェックを行い、結果を表で出力する。1つでも失敗なら終了コード 1。
 *
 * v1 は `git show` で取り出して reports/carousel-v2/.v1/ に置き、そこから読み込む
 * （比較用。リポジトリには残らない）。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const satoriModule = require('satori');
const satori = satoriModule.default || satoriModule;

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'reports', 'carousel-v2');
const V1_DIR = path.join(OUT, '.v1');

const v2 = require('../netlify/functions/lib/render-carousel');
const { loadFonts } = require('../netlify/functions/lib/fonts');

// ── 検証用の文章 ────────────────────────────────────────────────────────────
// 見出しの幅（888px）で折り返しの位置が変わるよう、フック（80px）とポイント（60px）の両方で描画する。
const CASES = [
  {
    key: '1-kuten-long',
    label: '句点で終わる長文',
    headline: '忙しい毎日のなかで、本を読む時間を取り戻すための、いちばん静かな方法。',
  },
  {
    key: '2-kagi',
    label: 'カギ括弧を含む文',
    headline: '「読む」という行為を、もう一度、自分の手に取り戻す「週に一冊」の習慣。',
  },
  {
    key: '3-alnum',
    label: '英数字が混ざる文',
    headline: 'AIの時代でも、2026年に読んだ10冊は、3日後にChatGPTでは思い出せない。',
  },
  {
    key: '4-kuten-kagi',
    label: '「。」」が連続する文',
    // 折り返しの位置が変わっても検証できるよう、先頭の文字数を変えた版（sweep）を別に自動チェックする
    headline: '先生は静かに問いかけた。「「読む」とは何か。」',
  },
  {
    key: '5-explicit-newline',
    label: '見出しに明示の改行がある文',
    headline: '「読む」とは何か。\n週に一冊。それだけでいい。\n今週は、本の読み方そのものを問い直す一冊を。',
  },
];

// ── v1（現行）の読み込み ────────────────────────────────────────────────────
// v2 より前（segmentJa を使わない版）のファイルを、git の履歴から取り出す。
// そのファイルを変更したコミットを新しい順にたどり、marker を含まない最初の版を使う。
function showFileWithout(file, marker) {
  const revs = execFileSync('git', ['log', '--format=%H', '-n', '60', '--', file], { cwd: ROOT }).toString().trim().split('\n').filter(Boolean);
  for (const ref of revs) {
    try {
      const src = execFileSync('git', ['show', `${ref}:${file}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      if (!src.includes(marker)) return { ref, src };
    } catch (_) { /* 次の候補へ */ }
  }
  throw new Error(`${file} の、${marker} を使わない版が、履歴に見つかりません。`);
}

function findV1Ref() {
  return showFileWithout('netlify/functions/lib/render-carousel.js', 'segmentJa');
}

let V1_REF = null;
function loadV1() {
  fs.mkdirSync(V1_DIR, { recursive: true });
  const found = findV1Ref();
  V1_REF = found.ref;
  const fontsPath = path.join(ROOT, 'netlify/functions/lib/fonts.js');
  const patched = found.src
    .replace("require('./fonts')", `require(${JSON.stringify(fontsPath)})`)
    .replace("path.join(__dirname, '..', '..', '..', 'assets', 'fonts')", JSON.stringify(path.join(ROOT, 'assets', 'fonts')));
  const file = path.join(V1_DIR, 'render-carousel-v1.js');
  fs.writeFileSync(file, patched);
  return require(file);
}

// ── 自動チェック ────────────────────────────────────────────────────────────
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
}

function violations(lines) {
  const out = [];
  lines.forEach((line, i) => {
    const chars = Array.from(line);
    if (!chars.length) return;
    if (v2.NO_LINE_START.has(chars[0])) out.push(`行${i + 1}の行頭が禁則文字「${chars[0]}」`);
    if (v2.NO_LINE_END.has(chars[chars.length - 1])) out.push(`行${i + 1}の行末が禁則文字「${chars[chars.length - 1]}」`);
  });
  return out;
}

function layoutOf(text, weight, size, maxWidth) {
  return v2.fitText(text, weight, size, size, maxWidth, 99); // 縮めずにその大きさでの折り返しを見る
}

const MAX_WIDTH = v2.WIDTH - 96 * 2;

// v1 の折り返し（1文字ずつ詰めるだけ）の再現。v1 で禁則違反になる例を探すために使う。
const _fontkit = require('fontkit');
const _boldFont = _fontkit.openSync(path.join(ROOT, 'assets/fonts/NotoSansJP-Bold.ttf'));
function wrapV1(text, size) {
  const w = (t) => (_boldFont.layout(t).advanceWidth / _boldFont.unitsPerEm) * size;
  const maxWidth = 1080 - 96 * 2;
  const lines = [];
  for (const raw of text.split('\n')) {
    let cur = '';
    for (const ch of raw) {
      if (w(cur + ch) > maxWidth && cur) { lines.push(cur); cur = ch; } else cur += ch;
    }
    if (cur) lines.push(cur);
  }
  return lines;
}
const FILL = '今週はとても静かな朝に届く、大切な一冊の話。';

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const v1 = loadV1();
  const rows = [];

  // ── 画像（v1 | v2 の比較） ───────────────────────────────────────────────
  for (const c of CASES) {
    for (const role of ['hook', 'point']) {
      const slides = [
        { index: 1, role: 'hook', headline: role === 'hook' ? c.headline : 'ダミー' },
        { index: 2, role, headline: c.headline },
        { index: 3, role: 'cta', headline: 'ダミー' },
      ];
      // 比較したい1枚だけを使う（hook は1枚目、point は2枚目）
      const pick = role === 'hook' ? 0 : 1;
      const [r1, r2] = await Promise.all([v1.renderCarousel(slides), v2.renderCarousel(slides)]);
      const a = await sharp(r1[pick].buffer).png().toBuffer();
      const b = await sharp(r2[pick].buffer).png().toBuffer();
      const base = `${c.key}-${role}`;
      await sharp(b).toFile(path.join(OUT, `${base}-v2.png`));
      await sharp(a).toFile(path.join(OUT, `${base}-v1.png`));
      const cmp = path.join(OUT, `compare-${base}.png`);
      await sharp({ create: { width: v2.WIDTH * 2 + 40, height: v2.HEIGHT, channels: 3, background: '#cccccc' } })
        .composite([{ input: a, left: 0, top: 0 }, { input: b, left: v2.WIDTH + 40, top: 0 }])
        .png()
        .toFile(cmp);
      rows.push({ label: `${c.label}（${role === 'hook' ? 'フック' : 'ポイント'}）`, compare: cmp, lines: r2[pick].layout.headline.lines, fontSize: r2[pick].layout.headline.fontSize, overflow: r2[pick].overflow });
    }
  }

  // ── v1 で禁則違反が出る版（冒頭に文字を足して、折り返しの位置をずらす）の比較画像 ──
  for (const c of CASES) {
    let found = null;
    for (let k = 0; k <= 20 && !found; k++) {
      const text = FILL.slice(0, k) + (k ? '\n' : '') + c.headline;
      // 明示の改行は、折り返しの位置を変えないよう使わず、文字だけを足す
      const plain = FILL.slice(0, k) + c.headline;
      if (violations(wrapV1(c.headline.includes('\n') ? text : plain, 80)).length) found = c.headline.includes('\n') ? text : plain;
    }
    if (!found) { rows.push({ label: `${c.label}（v1で違反する版）`, compare: '（v1でも違反が出なかったため、省略）', lines: [], fontSize: '-', overflow: false }); continue; }
    const slides = [{ index: 1, role: 'hook', headline: found }, { index: 2, role: 'cta', headline: 'ダミー' }];
    const [r1, r2] = await Promise.all([v1.renderCarousel(slides), v2.renderCarousel(slides)]);
    const a = await sharp(r1[0].buffer).png().toBuffer();
    const b = await sharp(r2[0].buffer).png().toBuffer();
    const cmp = path.join(OUT, `compare-${c.key}-hook-v1violation.png`);
    await sharp({ create: { width: v2.WIDTH * 2 + 40, height: v2.HEIGHT, channels: 3, background: '#cccccc' } })
      .composite([{ input: a, left: 0, top: 0 }, { input: b, left: v2.WIDTH + 40, top: 0 }])
      .png()
      .toFile(cmp);
    rows.push({ label: `${c.label}（v1で違反する版）`, compare: cmp, lines: r2[0].layout.headline.lines, fontSize: r2[0].layout.headline.fontSize, overflow: r2[0].overflow });
  }

  // ── ① 全パターンで、禁則違反が無い ─────────────────────────────────────
  for (const c of CASES) {
    for (const [role, weight, size] of [['hook', 700, 80], ['point', 700, 60]]) {
      const fit = layoutOf(c.headline, weight, size, MAX_WIDTH);
      const v = violations(fit.lines);
      check(`禁則（行頭・行末）｜${c.label}｜${role}`, v.length === 0, v.join(' / '));
    }
  }

  // ── ② 各行の幅が、ぶら下げを除いて maxWidth 以下 ──────────────────────
  {
    const { layoutText } = v2;
    const fontkit = require('fontkit');
    const font = fontkit.openSync(path.join(ROOT, 'assets/fonts/NotoSansJP-Bold.ttf'));
    let bad = [];
    for (const c of CASES) {
      for (const size of [80, 64, 60, 48, 36]) {
        const { lines } = layoutText(c.headline, font, size, MAX_WIDTH);
        for (const line of lines) {
          const last = Array.from(line).pop();
          const w = (font.layout(line).advanceWidth / font.unitsPerEm) * size;
          const allow = v2.HANG.includes(last) ? size : 0;
          if (w > MAX_WIDTH + allow + 0.5) bad.push(`${c.key}@${size}: 「${line}」 ${w.toFixed(0)}px`);
        }
      }
    }
    check('各行の幅 ≦ 最大幅（ぶら下げ分を除く）｜全パターン×5サイズ', bad.length === 0, bad.slice(0, 3).join(' / '));
  }

  // ── ②' 孤立行（最終行が4文字以下）の調整（Phase 1.1） ──────────────────────
  {
    const fontkit = require('fontkit');
    const { segmentJa } = require('./lib/text-wrap');
    const font = fontkit.openSync(path.join(ROOT, 'assets/fonts/NotoSansJP-Bold.ttf'));
    const NO_COUNT = new Set(Array.from(v2.HANG + '」』）】〉》〕｝］ '));
    const visible = (l) => Array.from(l).filter((ch) => !NO_COUNT.has(ch)).length;
    const widthOf = (t, size) => (font.layout(t).advanceWidth / font.unitsPerEm) * size;

    // ⑤ の見出し：「週に一冊。／それだけでいい。」になる
    const c5 = CASES.find((c) => c.key === '5-explicit-newline');
    const l5 = v2.fitText(c5.headline, 700, 80, 44, MAX_WIDTH, 5);
    check('⑤「週に一冊。／それだけでいい。」と、文の切れ目で折れる', l5.lines.includes('週に一冊。') && l5.lines.includes('それだけでいい。') && !l5.lines.includes('いい。'), l5.lines.join(' | '));
    check('⑤ 調整しても行数が増えない（5行以内）', l5.lines.length <= 5, `${l5.lines.length}行`);

    const bases = [
      '本を読む時間を取り戻すための、いちばん静かな方法。',
      '今週は、本の読み方そのものを問い直す一冊を。',
      '忙しい毎日のなかで、一冊だけ静かに読む。',
      '週に一冊。それだけでいい。',
      '「読む」とは何か。「書く」とは何か。',
      '読書の習慣を取り戻すには、まず10冊ではなく、1冊を3日で読み切る。',
      '自分のペースで読むこと。それがいちばん長く続く。',
    ];
    let total = 0, orphanBefore = 0, orphanAfter = 0, moreLines = 0;
    const missed = [];
    for (const base of bases) {
      for (const size of [80, 72, 64, 60, 52, 44]) {
        for (let k = 0; k <= 20; k++) {
          const text = FILL.slice(0, k) + base;
          total += 1;
          const before = v2.layoutText(text, font, size, MAX_WIDTH, { adjust: false }).lines;
          const after = v2.layoutText(text, font, size, MAX_WIDTH).lines;
          if (before.length > 1 && visible(before[before.length - 1]) <= 4) orphanBefore += 1;
          if (after.length > before.length) moreLines += 1;
          if (after.length > 1 && visible(after[after.length - 1]) <= 4) {
            orphanAfter += 1;
            // 「調整できる場合」＝ 前の行の末尾の文節を送って、幅と禁則を守れる場合。調整できたのに残っていたら失敗
            const lastStart = Array.from(after.slice(0, -1).join('')).length;
            const prevStart = Array.from(after.slice(0, -2).join('')).length;
            const sentenceBreak = '。？！'.includes(Array.from(after[after.length - 2]).pop());
            if (sentenceBreak) continue;
            const all = Array.from(text);
            let idx = 0;
            const bounds = [];
            for (const seg of segmentJa(text)) { idx += Array.from(seg).length; bounds.push(idx); }
            const q = bounds.filter((b) => b > prevStart && b < lastStart).pop();
            if (q === undefined) continue;
            const newLast = all.slice(q, all.length).join('');
            const newPrev = all.slice(prevStart, q).join('');
            const first = all[q];
            const kinsokuOk = !v2.NO_LINE_START.has(first) && !v2.NO_LINE_END.has(all[q - 1]);
            const lastChar = Array.from(newLast).pop();
            const fits = widthOf(newLast, size) <= MAX_WIDTH + (v2.HANG.includes(lastChar) ? size : 0) + 0.5;
            if (kinsokuOk && fits && newPrev) missed.push(`「${text}」@${size}`);
          }
        }
      }
    }
    check(`最終行が4文字以下になっていない（調整できる場合）｜${total} 通り`, missed.length === 0, missed.slice(0, 2).join(' / '));
    check(`調整で行数が増えない｜${total} 通り`, moreLines === 0, `${moreLines}件で増加`);
    console.log(`  （参考）最終行が4文字以下の孤立行：調整なし ${orphanBefore} 通り → 調整あり ${orphanAfter} 通り（/${total}）`);
  }

  // ── ③ 「。」」が連続する文：折り返し位置を1文字ずつずらして全件チェック ───
  {
    let bad = [];
    let total = 0;
    let v1Violations = 0;
    const base = '先生は静かに問いかけた。「「読む」とは何か。」';
    for (const size of [80, 72, 60, 52]) {
      for (let k = 0; k <= 20; k++) {
        const text = 'あ'.repeat(k) + base;
        total += 1;
        const fit = layoutOf(text, 700, size, MAX_WIDTH);
        const v = violations(fit.lines);
        if (v.length) bad.push(`k=${k}@${size}: ${v[0]}`);
      }
    }
    check(`「。」」の連続｜折り返し位置を変えた ${total} 通り`, bad.length === 0, bad.slice(0, 3).join(' / '));

    // 参考：v1 の折り返し（1文字ずつ詰める）で同じ文を折ると、何通りで禁則違反になるか
    for (const size of [80, 72, 60, 52]) {
      for (let k = 0; k <= 20; k++) {
        if (violations(wrapV1('あ'.repeat(k) + base, size)).length) v1Violations += 1;
      }
    }
    console.log(`  （参考）v1 の折り返しでは、同じ ${total} 通りのうち ${v1Violations} 通りで禁則違反（v2 は ${bad.length} 通り）`);
  }

  // ── ④ 分離禁止：「——」「……」、数字＋単位、英単語は、1行に入るかぎり分けない ──
  {
    const cases = [
      { text: 'それは長い沈黙のあとに——そして彼は気づいた——世界は広いと。', protectRe: /——/g, label: '——' },
      { text: 'それは長い沈黙のあとに……そして彼は気づいた……世界は広いと。', protectRe: /……/g, label: '……' },
      { text: '読書の習慣がない人が最初の10冊を読み切るまでに必要な3日間と3.5倍の集中力。', protectRe: /10冊|3日|3\.5倍/g, label: '数字＋単位' },
      { text: 'この本は ChatGPT と Instagram と microCMS の話を、ていねいに説明している。', protectRe: /ChatGPT|Instagram|microCMS/g, label: '英単語' },
    ];
    for (const cs of cases) {
      let bad = [];
      for (const size of [80, 72, 64, 60, 52, 44]) {
        for (let k = 0; k <= 14; k++) {
          const text = 'あ'.repeat(k) + cs.text;
          const { lines } = layoutOf(text, 700, size, MAX_WIDTH);
          const joined = lines.join('\n');
          // 保護対象が、改行で分けられていないか（本文中の出現数と、行に分けたあとの出現数が一致するか）
          const plain = text.replace(/\n/g, '');
          const count = (str) => (str.match(new RegExp(cs.protectRe.source, 'g')) || []).length;
          if (count(plain) !== count(lines.join('\n'))) bad.push(`k=${k}@${size}: 保護対象が分かれた（${count(plain)}→${count(lines.join('\n'))}）`);
          void joined;
        }
      }
      check(`分離禁止｜${cs.label}｜6サイズ×15通り`, bad.length === 0, bad.slice(0, 3).join(' / '));
    }
  }

  // ── ⑤ 明示の改行を守る・前後にも禁則を適用 ────────────────────────────
  {
    const t = '「読む」とは何か。\n週に一冊。それだけでいい。\n今週は、本の読み方を問い直す一冊を。';
    const fit = layoutOf(t, 700, 60, MAX_WIDTH);
    const expectEnds = ['「読む」とは何か。', '週に一冊。それだけでいい。'];
    const okForced = expectEnds.every((e) => fit.lines.includes(e));
    check('明示の改行（\\n）が、そのまま行の区切りになる', okForced, fit.lines.join(' | '));

    const t2 = '本を読む\n」と彼は言った。';
    const f2 = layoutOf(t2, 700, 60, MAX_WIDTH);
    check('明示の改行の直後が閉じ括弧 → 前の行の末尾へ寄せる', f2.lines[0] === '本を読む」' && f2.lines[1] === 'と彼は言った。', f2.lines.join(' | '));

    const t3 = '彼は言った「\n読む」とは何か。';
    const f3 = layoutOf(t3, 700, 60, MAX_WIDTH);
    check('明示の改行の直前が開き括弧 → 次の行の先頭へ寄せる', f3.lines[0] === '彼は言った' && f3.lines[1] === '「読む」とは何か。', f3.lines.join(' | '));

    const t4 = 'ひとつ\n\nふたつ';
    const f4 = layoutOf(t4, 700, 60, MAX_WIDTH);
    check('空行（\\n\\n）も1行として残る', f4.lines.length === 3 && f4.lines[1] === '', JSON.stringify(f4.lines));

    // 文字が欠けたり増えたりしていないこと（改行と「─」の置き換えを除く）
    let lost = [];
    for (const c of CASES) {
      const fit = layoutOf(c.headline, 700, 60, MAX_WIDTH);
      if (fit.lines.join('') !== c.headline.replace(/\n/g, '').replace(/─/g, '—')) lost.push(c.key);
    }
    check('折り返しで文字が増減しない（全パターン）', lost.length === 0, lost.join(','));
  }

  // ── ⑥ 「─」（U+2500）→「—」（U+2014）／フォントに無い文字の警告 ────────
  {
    const fit = layoutOf('ほら──これが問題だ。', 700, 60, MAX_WIDTH);
    const text = fit.lines.join('');
    check('「──」→「——」に置き換わる', text.includes('——') && !text.includes('─'), text);
  }

  // ── ⑦ 最小サイズでも収まらないとき：止めずに描画し、overflow と番号を返す ──
  {
    const warn = [];
    const orig = console.warn;
    console.warn = (...a) => warn.push(a.join(' '));
    const long = '読書の習慣を取り戻すためには、まず本を手に取り、一日に数ページでもよいので静かに読み進め、読んだ内容を自分の言葉でノートに書き留め、週の終わりにそれを見返して、次の一冊を選ぶという営みを、焦らず、比べず、ただ毎週ひとつずつ重ねていくことが大切である。'.repeat(2);
    let out;
    try {
      out = await v2.renderCarousel([
        { index: 1, role: 'hook', headline: 'ふつうの見出し' },
        { index: 2, role: 'point', headline: long },
        { index: 3, role: 'cta', headline: 'ふつうの見出し' },
      ]);
    } finally {
      console.warn = orig;
    }
    const s2 = out.find((o) => o.index === 2);
    check('収まらないとき：止まらずに描画（バッファあり）', Boolean(s2 && s2.buffer && s2.buffer.length > 1000), '');
    check('収まらないとき：overflow:true とスライド番号を返す', s2.overflow === true && JSON.stringify(out.overflowSlides) === '[2]', `overflowSlides=${JSON.stringify(out.overflowSlides)} parts=${JSON.stringify(s2.overflowParts)}`);
    check('収まるスライドは overflow:false', out[0].overflow === false && out[2].overflow === false, '');
    check('収まらないとき：警告ログを出す（スライド番号つき）', warn.some((w) => w.includes('スライド2') && w.includes('最小サイズでも収まりません')), warn.join(' / ').slice(0, 120));
  }

  // ── ⑧ satori が、再折り返しをしない（1行1要素として描画される） ─────────
  {
    const fonts = loadFonts();
    const countTexts = async (slide, total) => {
      const { element, fit } = v2.buildSlide(slide, total);
      const svg = await satori(element, { width: v2.WIDTH, height: v2.HEIGHT, fonts, embedFont: false });
      // embedFont:false では1文字ごとに <text> になる。行の数は、<text> の y 座標の種類で数える
      const ys = new Set();
      for (const m of svg.matchAll(/<text[^>]*?\sy="([\d.]+)"/g)) ys.add(Math.round(parseFloat(m[1])));
      return { n: ys.size, fit };
    };
    // 固定の文字（POINT 番号・ページ番号・ブランド名）の数を、1行だけの見出しで求める
    const base = await countTexts({ index: 2, role: 'point', headline: 'あ' }, 10);
    const fixed = base.n - base.fit.headline.lines.length;
    let bad = [];
    for (const c of CASES) {
      const { n, fit } = await countTexts({ index: 2, role: 'point', headline: c.headline, subtext: '補足のテキストです。' }, 10);
      const expect = fixed + fit.headline.lines.length + fit.subtext.lines.length;
      if (n !== expect) bad.push(`${c.key}: 描画${n}行 / 期待${expect}行`);
    }
    check('satori が再折り返ししない（描画された行数 = 計算した行数）', bad.length === 0, bad.join(' / '));
  }

  // ── ⑨ 補足（subtext）にも fitText のサイズを使う ────────────────────────
  {
    const long = 'これは補足のテキストです。' .repeat(8);
    const { fit } = v2.buildSlide({ index: 2, role: 'point', headline: 'ふつう', subtext: long }, 10);
    check('補足も縮小される（固定サイズではない）', fit.subtext.fontSize < 38, `fontSize=${fit.subtext.fontSize}`);
  }

  // ── ⑨' 補足（subtext）の大きさ：2段階（+8px）大きくした（hook 40 / point 38 / cta 40。以前は 32 / 30 / 32） ──
  {
    const sub = '薬にもなった、苦い飲み物の話。';
    const f = (role) => v2.buildSlide({ index: role === 'hook' ? 1 : role === 'cta' ? 10 : 2, role, headline: 'ふつうの見出し', subtext: sub }, 10).fit.subtext.fontSize;
    check('補足の文字の大きさ（hook 40 / point 38 / cta 40）。以前より 8px（2段階）大きい', f('hook') === 40 && f('point') === 38 && f('cta') === 40 && f('hook') >= 32 + 8 && f('point') >= 30 + 8, `hook=${f('hook')} point=${f('point')} cta=${f('cta')}`);
    // 長い補足でも、3行以内に収まる（収まらなければ縮む。最小は 8px 下まで）
    const fit30 = v2.buildSlide({ index: 2, role: 'point', headline: 'ふつう', subtext: '補足は全角三十字程度までに収めたい、そういう長さの一文です。' }, 10).fit;
    check('全角30字程度の補足が、3行以内に収まる（はみ出しなし）', fit30.subtext.lines.length <= 3 && !fit30.subtext.overflow, `${fit30.subtext.lines.length}行 ${fit30.subtext.fontSize}px`);
  }

  // ── ⑪ 読点（、）の直後で折れるなら、そちらを優先する（Phase 9 の指摘：「…労働も、この／甘さの背後に…」） ──
  {
    const font = require('fontkit').openSync(path.join(ROOT, 'assets/fonts/NotoSansJP-Bold.ttf'));
    const visible = (l) => Array.from(l).filter((ch) => !'。、，．」』）】〉》〕｝］ '.includes(ch)).length;
    const t8 = '産業革命の工場と労働も、この甘さの背後にある。';
    const l8 = v2.layoutText(t8, font, 60, MAX_WIDTH).lines;
    const l8old = v2.layoutText(t8, font, 60, MAX_WIDTH, { adjust: false }).lines;
    check('スライド8の例: 「…労働も、／この甘さの背後にある。」と、読点のあとで折れる', l8.length === 2 && l8[0].endsWith('、') && l8[1].startsWith('この甘さ') && l8old[0].endsWith('この'), JSON.stringify(l8) + ' / 調整前 ' + JSON.stringify(l8old));
    // 行数が増えない・短すぎる行（5文字未満）ができない・幅と禁則を守る（多様な文×サイズ×先頭の足し方）
    const sentences = [t8, '背後には、奴隷貿易と大西洋の三角貿易があった。', 'イギリスの小さな食料品店が、キットカットで世界企業へ。', '本を読む時間を取り戻すための、いちばん静かな方法。', '忙しい毎日のなかで、一冊だけ静かに読む。', '読書の習慣を取り戻すには、まず10冊ではなく、1冊を3日で読み切る。', '大航海時代に渡り、砂糖と出会ってココアになった。', '広まったのは、チョコレートひとりの力ではない。'];
    let total = 0, more = 0, improved = 0, brokenShort = 0, bad = [];
    for (const base of sentences) {
      for (const size of [80, 66, 60, 52, 44]) {
        for (let k = 0; k <= 12; k++) {
          const text = FILL.slice(0, k) + base;
          total += 1;
          const before = v2.layoutText(text, font, size, MAX_WIDTH, { adjust: false });
          const after = v2.layoutText(text, font, size, MAX_WIDTH);
          if (after.lines.length > before.lines.length) more += 1;
          if (!after.widthsOk) bad.push(`幅: ${text}@${size}`);
          if (violations(after.lines).length) bad.push(`禁則: ${text}@${size}`);
          const afterCommaBreaks = after.lines.slice(0, -1).filter((l) => l.endsWith('、')).length;
          const beforeCommaBreaks = before.lines.slice(0, -1).filter((l) => l.endsWith('、')).length;
          if (afterCommaBreaks > beforeCommaBreaks) {
            improved += 1;
            // 孤立行（最終行が4文字以下）の調整（ルール1）が働いた例は、その規則の結果なので、ここでは数えない
            const orphanFixed = visible(before.lines[before.lines.length - 1]) <= 4;
            if (!orphanFixed && after.lines.some((l) => visible(l) < 5 && l !== after.lines[after.lines.length - 1])) brokenShort += 1;
          }
        }
      }
    }
    check(`読点の規則: 行数は増えない・幅と禁則を守る（${total}通り）`, more === 0 && bad.length === 0, `行が増えた ${more} 件 / ${bad.slice(0, 2).join(' / ')}`);
    check('読点の規則: 読点のあとで折れる行が増えた例がある（規則が働いている）。そのとき5文字未満の途中の行はできない', improved > 0 && brokenShort === 0, `改善 ${improved} 件 / 短すぎる行 ${brokenShort} 件`);
  }

  // ── ⑩ escWithWbr の出力が、変更前（HEAD）から変わらない ────────────────
  {
    const headSrc = showFileWithout('scripts/lib/text-wrap.js', 'segmentJa').src;
    const headFile = path.join(V1_DIR, 'text-wrap-head.js');
    fs.writeFileSync(headFile, headSrc);
    const head = require(headFile);
    const now = require('./lib/text-wrap');

    const samples = CASES.map((c) => c.headline);
    // 既存の詳細ページから、本のタイトルと引用（生成済みHTMLのうち、<wbr>を取り除いたもの）も使う
    const htmls = fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'));
    const unesc = (s) => s.replace(/<wbr>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    for (const f of htmls) {
      const h = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const t = h.match(/<h1 class="book-title">([\s\S]*?)<\/h1>/);
      const q = h.match(/<blockquote class="book-quote">\s*<p>([\s\S]*?)<\/p>/);
      if (t) samples.push(unesc(t[1]));
      if (q) samples.push(unesc(q[1]));
    }
    samples.push('', 'a', '＜タグ＞&"引用"', '「ゃゅょ」ー、。！？');
    let diff = 0;
    for (const s of samples) if (head.escWithWbr(s) !== now.escWithWbr(s)) diff++;
    check(`escWithWbr の出力が変更前と一致（${samples.length} 件）`, diff === 0, diff ? `${diff}件が不一致` : '');
    check('segmentJa が文節の配列を返す', Array.isArray(now.segmentJa('今週は本を読む')) && now.segmentJa('今週は本を読む').join('') === '今週は本を読む', JSON.stringify(now.segmentJa('今週は本を読む')));
  }

  // ── ⑪ ハンドル ──────────────────────────────────────────────────────────
  check('CTA のハンドルが @syudoku_official', v2.BRAND.handle === '@syudoku_official', v2.BRAND.handle);

  // ── 出力 ────────────────────────────────────────────────────────────────
  console.log('\n■ 比較画像（左: v1 ／ 右: v2）');
  for (const r of rows) console.log(`  ${r.label}\n    ${r.compare}\n    v2: ${r.fontSize}px / ${r.lines.length}行 ${r.overflow ? '（収まらず警告）' : ''}`);

  console.log('\n■ 自動チェック');
  const w = Math.max(...results.map((r) => Array.from(r.name).length)) + 2;
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail && !r.ok ? `\n        → ${r.detail}` : ''}`);
  }
  void w;
  console.log(`\n  ${results.length - failed}/${results.length} 件 PASS${failed ? `、${failed} 件 FAIL` : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
