'use strict';

/**
 * Instagramカルーセル画像（10枚）をサーバーサイドでレンダリングするモジュール。
 * satori（レイアウト→SVG）+ @resvg/resvg-js（SVG→PNG）+ sharp（PNG→JPEG）の組み合わせ。
 * 外部の画像生成AIは使わず、ブランドテンプレートにテキストを流し込むだけ。
 * 書影（Amazon画像など）は権利と法人スポンサー審査の観点から、画像には描かない。
 *
 * 折り返しは budoux の文節（segmentJa）を使い、禁則処理（行頭禁止・行末禁止・ぶら下げ・
 * 分離禁止）を自前で行う。1行ずつ nowrap の要素として satori に渡し、satori 側で
 * 再折り返しされないようにしている。
 *
 * config.yaml 相当のブランド設定はここでは BRAND 定数として保持する。
 * 週読サイトの管理ダッシュボード（admin.html）と同じ配色を踏襲。
 */

const satoriModule = require('satori');
const satori = satoriModule.default || satoriModule;
const { Resvg } = require('@resvg/resvg-js');
const sharp = require('sharp');
const fontkit = require('fontkit');
const path = require('path');
const { loadFonts, resolveFontDir } = require('./fonts');
const { segmentJa } = require('../../../scripts/lib/text-wrap');
const { motifDataUri, normalizeMotifs } = require('./motifs');

const WIDTH = 1080;
const HEIGHT = 1350; // 4:5 比率（Instagramフィードで最も表示面積が大きい）
const MARGIN = 96;

// 補足（subtext）の文字の大きさ（1080幅の画像で。スマホで読める大きさ）。以前は 32 / 30 / 32。2段階（4px刻みで +8px）大きくした
const SUB_HOOK = 40;
const SUB_POINT = 38;
const SUB_CTA = 40;

const BRAND = {
  name: '週読',
  handle: '@syudoku_official',
  background: '#F6F5F1',
  text: '#2C2824',
  muted: '#8A847C',
  accent: '#8B7355',
  gold: '#C9A962',
  border: '#E0DCD5',
  ctaBackground: '#8B7355',
  ctaText: '#F6F5F1',
};

let _fontkitCache = null;
function getFontkitFonts() {
  if (_fontkitCache) return _fontkitCache;
  const fontDir = resolveFontDir();
  _fontkitCache = {
    bold: fontkit.openSync(path.join(fontDir, 'NotoSansJP-Bold.ttf')),
    regular: fontkit.openSync(path.join(fontDir, 'NotoSansJP-Regular.ttf')),
  };
  return _fontkitCache;
}

function measureWidth(text, fontkitFont, fontSize) {
  if (!text) return 0;
  const run = fontkitFont.layout(text);
  return (run.advanceWidth / fontkitFont.unitsPerEm) * fontSize;
}

// ── 禁則処理 ──────────────────────────────────────────────────────────────

// ぶら下げ：行の幅を超えても、その行にとどめてよい句読点（許容は1文字分）
const HANG = '。、，．';
// 行頭禁止：行頭に来てはいけない文字（句読点・閉じ括弧・小書き仮名・長音・「…」など）
const NO_LINE_START = new Set(
  Array.from(
    HANG + 'ぁぃぅぇぉゃゅょっゎゕゖァィゥェォャュョッヮヵヶー」』）】〉》〕｝］・：；！？…‥)]},.!?:;'
  )
);
// 行末禁止：行末に残してはいけない文字（開き括弧）
const NO_LINE_END = new Set(Array.from('「『（【〈《〔｛［([{'));
// 明示の改行の前後で、前の段落の末尾へ寄せる文字（句読点と閉じ括弧）
const MOVE_TO_PREV = new Set(Array.from(HANG + '」』）】〉》〕｝］！？'));

// 分離禁止：次のものは、1行に入るかぎり途中で折らない
//  ・数字＋単位（10冊、3日、3.5倍 など）  ・英単語・数字の連なり  ・「——」「……」の連続
const UNIT =
  '(?:ヶ月|か月|ヵ月|カ月|時間|文字|ページ|冊|日|週|年|月|分|秒|人|個|枚|回|つ|倍|割|歳|件|本|章|点|位|号|階|品|名|社|万|千|百|円|％|%|度|行|匹|頭|杯|軒|台|曲)';
const NUM = '[0-9０-９]+(?:[.,][0-9０-９]+)*';
const ALNUM = '[A-Za-zＡ-Ｚａ-ｚ0-9０-９]';
const PROTECT_SOURCE = `${NUM}${UNIT}|${ALNUM}+(?:['’.\\-]${ALNUM}+)*|—{2,}|…{2,}|―{2,}|‥{2,}`;

/** フォントに無い罫線「─」（U+2500）は、「—」（U+2014）に置き換える。 */
function normalizeText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/─/g, '—');
}

/** フォントにグリフが無い文字の一覧（描画すると「豆腐」になる文字）。 */
function findMissingGlyphs(text) {
  const { regular } = getFontkitFonts();
  const missing = new Set();
  for (const ch of String(text)) {
    if (ch === '\n' || ch === ' ' || ch === ' ') continue;
    if (!regular.hasGlyphForCodePoint(ch.codePointAt(0))) missing.add(ch);
  }
  return [...missing];
}

/** 折れる位置（budoux の文節境界）と、折ってはいけない位置（分離禁止）を求める。 */
function analyze(text, chars) {
  const brk = new Set();
  let idx = 0;
  for (const seg of segmentJa(text)) {
    idx += Array.from(seg).length;
    if (idx < chars.length) brk.add(idx);
  }

  // UTF-16 のオフセットを、文字（コードポイント）の番号に変換する表
  const u16ToCp = new Array(text.length + 1).fill(0);
  let cp = 0;
  for (let i = 0; i < text.length; ) {
    const len = text.codePointAt(i) > 0xffff ? 2 : 1;
    for (let k = 0; k < len; k++) u16ToCp[i + k] = cp;
    i += len;
    cp += 1;
  }
  u16ToCp[text.length] = cp;

  const noBreak = new Set();
  const re = new RegExp(PROTECT_SOURCE, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; }
    const from = u16ToCp[m.index];
    const to = u16ToCp[m.index + m[0].length];
    for (let p = from + 1; p < to; p++) noBreak.add(p);
  }
  return { brk, noBreak };
}

/** 行頭・行末の半角スペース（英単語の区切り）は表示しない。 */
function trimSpaces(s) {
  return s.replace(/^ +| +$/g, '');
}

// 閉じ括弧（行頭に来てはいけない／文末の記号のすぐ後ろに付く）
const CLOSERS = '」』）】〉》〕｝］';
// 「最終行の文字数」を数えるときは、句読点と閉じ括弧を数えない
const NO_COUNT = new Set(Array.from(HANG + CLOSERS + ' '));
// 段落の最終行がこの文字数以下なら「孤立行」とみなして調整する
const SHORT_LAST_LINE = 4;
// 読点で折るとき、これより短い行（句読点・閉じ括弧を数えない）ができるなら、読点では折らない
const SHORT_LINE_MIN = 5;
// 文の切れ目（この記号のすぐ後ろで折ると、文の区切りで改行できる）
const SENTENCE_END = '。？！!?';

function visibleLength(line) {
  let n = 0;
  for (const ch of line) if (!NO_COUNT.has(ch)) n++;
  return n;
}

/**
 * 1つの段落（明示の改行を含まない文字列）を、幅に合わせて行に分ける。
 * opts.adjust === false のときは、孤立行の調整（下記の2つのルール）をしない（比較・検証用）。
 *
 * 基本は、入るところまで詰めて、禁則を満たす文節の境界で折る。そのうえで、行数を増やさない
 * 範囲だけ、次の2つを適用する（フォントサイズは変えない）。
 *  ルール2：文の切れ目（。？！のすぐ後ろ）で折っても行数が増えないなら、そこで折る
 *  ルール3：読点（、）のすぐ後ろで折れるなら、そちらを優先する（行数が増えず、幅と禁則を守れ、5文字未満の行ができないとき）
 *  ルール1：最終行が4文字以下（句読点・閉じ括弧は数えない）のとき、前の行の末尾の文節を
 *           最終行へ送り、幅と禁則を守れるなら採用する（文の切れ目の直後の行は、対象外）
 */
function layoutParagraph(text, fontkitFont, fontSize, maxWidth, opts = {}) {
  const chars = Array.from(text);
  const n = chars.length;
  if (n === 0) return [''];

  const { brk, noBreak } = analyze(text, chars);
  const memo = new Map();
  const width = (a, b) => {
    const key = a * 100000 + b;
    let v = memo.get(key);
    if (v === undefined) {
      v = measureWidth(chars.slice(a, b).join(''), fontkitFont, fontSize);
      memo.set(key, v);
    }
    return v;
  };
  const hang = fontSize; // ぶら下げの許容は1文字分
  const kinsokuOk = (p) => !NO_LINE_START.has(chars[p]) && !NO_LINE_END.has(chars[p - 1]);

  // 文字の範囲 [a, b) を行に分け、各行の開始位置の配列を返す
  const breakRange = (a, b) => {
    const starts = [];
    let start = a;
    while (start < b) {
      starts.push(start);
      // この行に入る最後の文字の次（＝次の行の先頭候補）を探す
      let end = start;
      while (end < b && width(start, end + 1) <= maxWidth) end++;
      // 句読点は、1文字分までなら行からぶら下げる
      if (end < b && HANG.includes(chars[end]) && width(start, end + 1) <= maxWidth + hang) end++;
      if (end >= b) break;

      // ① 文節の境界で、禁則を満たす位置を探す
      let p = end;
      while (p > start && !(kinsokuOk(p) && brk.has(p) && !noBreak.has(p))) p--;
      // ② 見つからなければ、文字単位で（分離禁止は守る）
      if (p <= start) {
        p = end;
        while (p > start && !(kinsokuOk(p) && !noBreak.has(p))) p--;
      }
      // ③ それでも無ければ、分離禁止も諦める（行より長い英単語など）
      if (p <= start) {
        p = end;
        while (p > start && !kinsokuOk(p)) p--;
      }
      if (p <= start) p = Math.max(start + 1, end);
      start = p;
    }
    return starts;
  };

  const lineEnd = (starts, i) => (i + 1 < starts.length ? starts[i + 1] : n);
  const toLines = (starts) => starts.map((s, i) => trimSpaces(chars.slice(s, lineEnd(starts, i)).join('')));
  // 全ての行が、幅（ぶら下げ分を除く）と禁則を守っているか
  const allOk = (starts) =>
    starts.every((s, i) => {
      const line = chars.slice(s, lineEnd(starts, i)).join('');
      return lineWithinWidth(trimSpaces(line), fontkitFont, fontSize, maxWidth) && (s === 0 || kinsokuOk(s));
    });

  let starts = breakRange(0, n);

  if (opts.adjust !== false && starts.length >= 1) {
    // 文の切れ目（。？！と、続く閉じ括弧の直後）
    const ends = [];
    for (let i = 0; i < n; i++) {
      if (!SENTENCE_END.includes(chars[i])) continue;
      let e = i + 1;
      while (e < n && SENTENCE_END.includes(chars[e])) e++;
      while (e < n && CLOSERS.includes(chars[e])) e++;
      if (e < n) ends.push(e);
      i = e - 1;
    }
    const sentenceStarts = new Set(ends);

    // ルール2：文の切れ目で折る（行数が増えないときだけ）
    const assemble = (splits) => {
      const out = [];
      let a = 0;
      for (const e of [...splits, n]) {
        out.push(...breakRange(a, e));
        a = e;
      }
      return out;
    };
    const balance = (st) => {
      const ws = st.map((s, i) => width(s, lineEnd(st, i)));
      const mean = ws.reduce((x, y) => x + y, 0) / ws.length;
      return ws.reduce((x, y) => x + (y - mean) * (y - mean), 0);
    };
    let usedSplits = []; // ここまでに「ここで必ず折る」と決めた位置（ルール2・3）
    if (ends.length) {
      const all = assemble(ends);
      if (all.length <= starts.length && allOk(all)) {
        starts = all; // 全ての文の切れ目で折れる
        usedSplits = ends.slice();
      } else {
        // 1か所だけ、文の切れ目で折る（もっとも行の長さがそろう位置）
        let best = null;
        for (const e of ends) {
          const cand = assemble([e]);
          if (cand.length > starts.length || !allOk(cand)) continue;
          const lastShort = visibleLength(chars.slice(cand[cand.length - 1]).join('')) <= SHORT_LAST_LINE ? 1 : 0;
          const key = [lastShort, balance(cand)];
          if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && key[1] < best.key[1])) best = { cand, key, e };
        }
        if (best) { starts = best.cand; usedSplits = [best.e]; }
      }
    }

    // ルール3：読点（、）の直後で折れるなら、そちらを優先する。「…労働も、この／甘さの背後に…」ではなく「…労働も、／この甘さの背後に…」
    const commaEnds = [];
    for (let i = 0; i < n - 1; i++) {
      if (chars[i] === '、' && !NO_LINE_START.has(chars[i + 1]) && !noBreak.has(i + 1)) commaEnds.push(i + 1);
    }
    const goodBreaks = (st) => st.filter((x) => x > 0 && '、。？！'.includes(chars[x - 1])).length; // 句読点の直後で折れている行の数
    for (let guardC = 0; commaEnds.length && guardC < 4; guardC++) {
      let best = null;
      for (const q of commaEnds) {
        if (usedSplits.includes(q)) continue;
        const cand = assemble([...usedSplits, q].sort((x, y) => x - y));
        if (cand.length > starts.length || !allOk(cand)) continue;
        if (goodBreaks(cand) <= goodBreaks(starts)) continue; // 句読点の直後で折れる行が増えないなら、変えない
        if (cand.some((x, i) => visibleLength(chars.slice(x, lineEnd(cand, i)).join('')) < SHORT_LINE_MIN)) continue; // 短すぎる行ができる
        const lastShort = visibleLength(chars.slice(cand[cand.length - 1]).join('')) <= SHORT_LAST_LINE ? 1 : 0;
        const key = [-goodBreaks(cand), lastShort, balance(cand)];
        const better = !best || key[0] < best.key[0] || (key[0] === best.key[0] && (key[1] < best.key[1] || (key[1] === best.key[1] && key[2] < best.key[2])));
        if (better) best = { cand, key, q };
      }
      if (!best) break;
      starts = best.cand;
      usedSplits.push(best.q);
    }

    // ルール1：最終行が短いとき、前の行の末尾の文節を最終行へ送る（行数は変えない）
    let guard = 0;
    while (starts.length >= 2 && guard++ < 6) {
      const last = starts.length - 1;
      const lastText = chars.slice(starts[last]).join('');
      if (visibleLength(lastText) > SHORT_LAST_LINE) break;
      if (sentenceStarts.has(starts[last])) break; // 文の切れ目の直後の短い行（「はい。」など）は、そのままにする
      let moved = false;
      for (let q = starts[last] - 1; q > starts[last - 1]; q--) {
        if (!(brk.has(q) && !noBreak.has(q) && kinsokuOk(q))) continue;
        const cand = starts.slice();
        cand[last] = q;
        if (allOk(cand)) {
          starts = cand;
          moved = true;
        }
        break; // 直前の文節だけを送る（それで駄目なら、この形のまま）
      }
      if (!moved) break;
    }
  }
  return toLines(starts);
}

/** 明示の改行（\n）は必ず守る。その前後の句読点・括弧には、禁則を適用する。 */
function splitParagraphs(text) {
  const paras = String(text).split('\n');
  for (let i = 0; i < paras.length - 1; i++) {
    // 次の段落が、閉じ括弧・句読点で始まるなら、前の段落の末尾へ寄せる
    while (paras[i] !== '' && paras[i + 1] !== '' && MOVE_TO_PREV.has(Array.from(paras[i + 1])[0])) {
      const chars = Array.from(paras[i + 1]);
      paras[i] += chars.shift();
      paras[i + 1] = chars.join('');
    }
    // 前の段落が、開き括弧で終わるなら、次の段落の先頭へ寄せる
    while (paras[i] !== '' && paras[i + 1] !== '' && NO_LINE_END.has(Array.from(paras[i]).pop())) {
      const chars = Array.from(paras[i]);
      const last = chars.pop();
      paras[i] = chars.join('');
      paras[i + 1] = last + paras[i + 1];
    }
  }
  return paras;
}

/** 行の幅が許容内か（ぶら下げの句読点は、1文字分まで幅を超えてよい）。 */
function lineWithinWidth(line, fontkitFont, fontSize, maxWidth) {
  const last = Array.from(line).pop();
  const allowance = last && HANG.includes(last) ? fontSize : 0;
  return measureWidth(line, fontkitFont, fontSize) <= maxWidth + allowance + 0.5;
}

function layoutText(text, fontkitFont, fontSize, maxWidth, opts) {
  const lines = [];
  for (const para of splitParagraphs(normalizeText(text))) {
    lines.push(...layoutParagraph(para, fontkitFont, fontSize, maxWidth, opts));
  }
  const widthsOk = lines.every((l) => lineWithinWidth(l, fontkitFont, fontSize, maxWidth));
  return { lines, widthsOk };
}

/**
 * 行数と幅が収まるまでフォントサイズを段階的（4px刻み）に縮小し、折り返し済みの行と
 * 実際に使うフォントサイズを返す。最小サイズまで縮めても収まらないときは、止めずに
 * そのサイズで返し、overflow: true を付ける。
 */
function fitText(text, weight, startSize, minSize, maxWidth, maxLines) {
  const { bold, regular } = getFontkitFonts();
  const fontkitFont = weight === 700 ? bold : regular;
  let size = startSize;
  for (;;) {
    const { lines, widthsOk } = layoutText(text, fontkitFont, size, maxWidth);
    const fits = lines.length <= maxLines && widthsOk;
    if (fits || size <= minSize) {
      return {
        lines,
        text: lines.join('\n'),
        fontSize: size,
        overflow: !fits,
        overflowReason: fits ? null : lines.length > maxLines ? 'lines' : 'width',
      };
    }
    size = Math.max(minSize, size - 4);
  }
}

// ── 描画 ──────────────────────────────────────────────────────────────────

/** 折り返し済みの行を、1行1要素（nowrap）の縦並びにする。satori に再折り返しさせない。 */
function textBlock(block, { fontWeight, color, lineHeight, marginTop, opacity }) {
  const lineHeightPx = Math.round(block.fontSize * lineHeight);
  return {
    type: 'div',
    props: {
      style: {
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        fontSize: block.fontSize, fontWeight, color, lineHeight,
        ...(marginTop ? { marginTop } : {}),
        ...(opacity ? { opacity } : {}),
      },
      children: block.lines.map((line) => ({
        type: 'div',
        props: {
          style: {
            display: 'flex', justifyContent: 'center', whiteSpace: 'nowrap',
            height: lineHeightPx, lineHeight: `${lineHeightPx}px`,
          },
          children: line === '' ? ' ' : line,
        },
      })),
    },
  };
}

/** 各スライドの見出し・補足を fitText にかけ、使うサイズ・折り返し済みの行・警告をまとめる。 */
function fitBlocks(slide, h, s, maxWidth) {
  const headline = fitText(slide.headline, 700, h.start, h.min, maxWidth, h.maxLines);
  const subtext = slide.subtext ? fitText(slide.subtext, 400, s.start, s.min, maxWidth, s.maxLines) : null;
  const overflow = [];
  if (headline.overflow) overflow.push('headline');
  if (subtext && subtext.overflow) overflow.push('subtext');
  const missing = findMissingGlyphs(normalizeText(`${slide.headline || ''}${slide.subtext || ''}`));
  return { headline, subtext, overflow, missing };
}

function footer(index, total, showBrand = true, color = BRAND.muted) {
  return {
    type: 'div',
    props: {
      style: {
        display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        fontSize: 26, color,
      },
      children: [
        { type: 'div', props: { children: `${String(index).padStart(2, '0')} / ${String(total).padStart(2, '0')}` } },
        showBrand ? { type: 'div', props: { children: BRAND.name } } : { type: 'div', props: { children: '' } },
      ],
    },
  };
}

/** 1枚目のモチーフ（線画）の並び。1個なら中央に、2個なら横に並べる。 */
function motifRow(motifs, size) {
  return {
    type: 'div',
    props: {
      style: { display: 'flex', justifyContent: 'center', alignItems: 'center', marginBottom: 48 },
      children: motifs.map((id, i) => ({
        type: 'img',
        props: { src: motifDataUri(id), width: size, height: size, style: { width: size, height: size, ...(i > 0 ? { marginLeft: 16 } : {}) } },
      })),
    },
  };
}

function hookSlide(slide, total) {
  const maxWidth = WIDTH - MARGIN * 2;
  const motifs = normalizeMotifs(slide.motifs); // 無ければ、従来どおり（文字だけ）の1枚目
  // モチーフがあるときは、見出しの行数を1行減らして、上に絵の場所を空ける（禁則処理・fitText は、そのまま）
  const fit = fitBlocks(slide, { start: 80, min: 44, maxLines: motifs.length ? 4 : 5 }, { start: SUB_HOOK, min: SUB_HOOK - 8, maxLines: 3 }, maxWidth);
  const motifSize = motifs.length ? (fit.headline.lines.length >= 4 || fit.subtext ? 240 : 280) : 0;
  const element = {
    type: 'div',
    props: {
      style: {
        width: WIDTH, height: HEIGHT, display: 'flex', flexDirection: 'column',
        backgroundColor: BRAND.background, padding: MARGIN, fontFamily: 'NotoSansJP',
      },
      children: [
        { type: 'div', props: { style: { width: 90, height: 8, backgroundColor: BRAND.gold } } },
        {
          type: 'div',
          props: {
            style: {
              flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center',
              alignItems: 'center', textAlign: 'center',
            },
            children: [
              motifs.length ? motifRow(motifs, motifSize) : null,
              textBlock(fit.headline, { fontWeight: 700, color: BRAND.text, lineHeight: 1.35 }),
              fit.subtext ? textBlock(fit.subtext, { fontWeight: 400, color: BRAND.muted, lineHeight: 1.4, marginTop: 28 }) : null,
            ].filter(Boolean),
          },
        },
        {
          type: 'div',
          props: {
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
            children: [
              { type: 'div', props: { style: { fontSize: 26, color: BRAND.muted }, children: `01 / ${total}` } },
              { type: 'div', props: { style: { fontSize: 26, color: BRAND.accent }, children: 'スワイプ →' } },
            ],
          },
        },
      ],
    },
  };
  return { element, fit };
}

function pointSlide(slide, total) {
  const maxWidth = WIDTH - MARGIN * 2;
  const fit = fitBlocks(slide, { start: 60, min: 36, maxLines: 6 }, { start: SUB_POINT, min: SUB_POINT - 8, maxLines: 3 }, maxWidth);
  const element = {
    type: 'div',
    props: {
      style: {
        width: WIDTH, height: HEIGHT, display: 'flex', flexDirection: 'column',
        backgroundColor: BRAND.background, padding: MARGIN, fontFamily: 'NotoSansJP',
      },
      children: [
        {
          type: 'div',
          props: {
            style: { display: 'flex', flexDirection: 'column' },
            children: [
              { type: 'div', props: { style: { fontSize: 30, fontWeight: 700, color: BRAND.accent }, children: `POINT ${slide.index - 1}` } },
              { type: 'div', props: { style: { width: 60, height: 6, backgroundColor: BRAND.gold, marginTop: 12 } } },
            ],
          },
        },
        {
          type: 'div',
          props: {
            style: {
              flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center',
              alignItems: 'center', textAlign: 'center',
            },
            children: [
              textBlock(fit.headline, { fontWeight: 700, color: BRAND.text, lineHeight: 1.4 }),
              fit.subtext ? textBlock(fit.subtext, { fontWeight: 400, color: BRAND.muted, lineHeight: 1.4, marginTop: 26 }) : null,
            ].filter(Boolean),
          },
        },
        footer(slide.index, total),
      ],
    },
  };
  return { element, fit };
}

function ctaSlide(slide, total) {
  const maxWidth = WIDTH - MARGIN * 2;
  const fit = fitBlocks(slide, { start: 66, min: 40, maxLines: 5 }, { start: SUB_CTA, min: SUB_CTA - 8, maxLines: 3 }, maxWidth);
  const element = {
    type: 'div',
    props: {
      style: {
        width: WIDTH, height: HEIGHT, display: 'flex', flexDirection: 'column',
        backgroundColor: BRAND.ctaBackground, padding: MARGIN, fontFamily: 'NotoSansJP',
      },
      children: [
        { type: 'div', props: { style: { flex: 0.4 } } },
        {
          type: 'div',
          props: {
            style: { display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' },
            children: [
              textBlock(fit.headline, { fontWeight: 700, color: BRAND.ctaText, lineHeight: 1.35 }),
              fit.subtext
                ? textBlock(fit.subtext, { fontWeight: 400, color: BRAND.ctaText, lineHeight: 1.4, marginTop: 28, opacity: 0.85 })
                : null,
            ].filter(Boolean),
          },
        },
        { type: 'div', props: { style: { flex: 1 } } },
        {
          type: 'div',
          props: {
            style: { display: 'flex', flexDirection: 'column', alignItems: 'center' },
            children: [
              { type: 'div', props: { style: { fontSize: 30, fontWeight: 700, color: BRAND.ctaText }, children: BRAND.handle } },
            ],
          },
        },
        footer(slide.index, total, false, BRAND.ctaText),
      ],
    },
  };
  return { element, fit };
}

/** スライド1枚の要素と、折り返し結果（fit）を返す。 */
function buildSlide(slide, total) {
  if (slide.role === 'hook') return hookSlide(slide, total);
  if (slide.role === 'cta') return ctaSlide(slide, total);
  return pointSlide(slide, total);
}

function buildSlideElement(slide, total) {
  return buildSlide(slide, total).element;
}

/**
 * slides: [{ index, role: 'hook'|'point'|'cta', headline, subtext }]
 * 戻り値: [{ index, buffer, overflow, overflowParts, layout }] の配列（indexの昇順）。
 *   ・buffer: JPEGバッファ
 *   ・overflow: 最小サイズまで縮めても行数・幅が収まらなかったスライドは true
 *     （止めずにそのまま描画する。管理画面で警告を出すために、スライド番号 index と一緒に返す）
 *   ・overflowParts: 収まらなかった部分（'headline' / 'subtext'）
 *   ・layout: 実際に使ったフォントサイズと折り返し済みの行
 * 配列自体にも overflowSlides（収まらなかったスライド番号の一覧）を付ける。
 */
async function renderCarousel(slides) {
  const fonts = loadFonts();
  const sorted = [...slides].sort((a, b) => a.index - b.index);
  const total = sorted.length;

  const buffers = [];
  for (const slide of sorted) {
    const { element, fit } = buildSlide(slide, total);

    if (fit.missing.length) {
      console.warn(`[render-carousel] スライド${slide.index}: フォントに無い文字があります: ${fit.missing.join(' ')}`);
    }
    if (fit.overflow.length) {
      console.warn(
        `[render-carousel] スライド${slide.index}: 最小サイズでも収まりません（${fit.overflow.join('・')}）。そのまま描画します。`
      );
    }

    const svg = await satori(element, { width: WIDTH, height: HEIGHT, fonts });
    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: WIDTH } });
    const png = resvg.render().asPng();
    const jpeg = await sharp(png).jpeg({ quality: 92 }).toBuffer();
    buffers.push({
      index: slide.index,
      buffer: jpeg,
      overflow: fit.overflow.length > 0,
      overflowParts: fit.overflow,
      layout: {
        headline: { fontSize: fit.headline.fontSize, lines: fit.headline.lines },
        subtext: fit.subtext ? { fontSize: fit.subtext.fontSize, lines: fit.subtext.lines } : null,
      },
    });
  }
  buffers.overflowSlides = buffers.filter((b) => b.overflow).map((b) => b.index);
  return buffers;
}

/** スライド1枚を PNG で返す（確認・保存用。JPEG に変換する前の画像）。 */
async function renderSlidePng(slides, index) {
  const fonts = loadFonts();
  const sorted = [...slides].sort((a, b) => a.index - b.index);
  const slide = sorted.find((x) => x.index === index);
  if (!slide) throw new Error(`スライド${index}がありません。`);
  const { element } = buildSlide(slide, sorted.length);
  const svg = await satori(element, { width: WIDTH, height: HEIGHT, fonts });
  return new Resvg(svg, { fitTo: { mode: 'width', value: WIDTH } }).render().asPng();
}

module.exports = {
  renderCarousel,
  renderSlidePng,
  WIDTH,
  HEIGHT,
  BRAND,
  // 検証用（scripts/preview-carousel.js）
  fitText,
  layoutText,
  normalizeText,
  buildSlide,
  buildSlideElement,
  HANG,
  NO_LINE_START,
  NO_LINE_END,
  PROTECT_SOURCE,
};
