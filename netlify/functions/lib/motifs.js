'use strict';

/**
 * 「週読の絵柄」：手で設計した線画のモチーフ（カルーセルの1枚目に使う）。
 *
 * 決まり（すべてのモチーフで同じ）:
 *   ・描画領域は 240 × 240。外側 24 は余白（線は 24〜216 の中に収める）
 *   ・線の太さは 5（STROKE）、端と角は丸め。塗りは、重なりを隠すための地色（背景色）だけ
 *   ・色は、ブランドの 4 色だけ：#2C2824（墨）/ #8B7355（茶）/ #C9A962（金）/ #F6F5F1（地）
 *     墨 = 輪郭、茶 = 補助の線、金 = 小さな差し色（1モチーフにつき1か所ほど）
 *   ・表紙・書影・実在のデザインは描かない。本の「中身」を表す、ありふれた物の絵だけ
 *
 * 使い方:
 *   MOTIF_IDS … 選べる id の一覧（AI にこの中から1〜2個選ばせる）
 *   motifSvg(id) … 単体の SVG 文字列（viewBox 0 0 240 240）
 *   motifDataUri(id) … <img src> に使える data URI
 */

const COLORS = { ink: '#2C2824', accent: '#8B7355', gold: '#C9A962', bg: '#F6F5F1' };
const STROKE = 5;
const VIEW = 240;

const C = COLORS;
/** 線だけの要素の属性（色だけ変える） */
const ln = (color = C.ink, extra = '') => `fill="none" stroke="${color}" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round"${extra ? ` ${extra}` : ''}`;
/** 地色で塗る（後ろの線を隠すため） */
const solid = (color = C.ink) => `fill="${C.bg}" stroke="${color}" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round"`;

const MOTIFS = {
  letter: {
    label: '手紙',
    draw: () => [
      `<rect x="36" y="66" width="168" height="116" rx="8" ${solid()}/>`,
      `<path d="M38 72 L120 132 L202 72" ${ln()}/>`,
      `<path d="M38 178 L96 118 M202 178 L144 118" ${ln(C.accent)}/>`,
      `<circle cx="120" cy="132" r="10" ${solid(C.gold)}/>`,
    ].join(''),
  },
  pen: {
    label: '万年筆',
    draw: () => `<g transform="rotate(38 120 120)">${[
      `<rect x="102" y="26" width="36" height="104" rx="14" ${solid()}/>`,
      `<path d="M102 62 H138" ${ln(C.gold)}/>`,
      `<path d="M104 130 H136 L120 202 Z" ${solid()}/>`,
      `<path d="M120 162 V192" ${ln(C.accent)}/>`,
      `<circle cx="120" cy="156" r="5" ${ln(C.accent)}/>`,
    ].join('')}</g>`,
  },
  flower: {
    label: '花',
    draw: () => [
      ...[0, 72, 144, 216, 288].map((a) => `<ellipse cx="120" cy="62" rx="20" ry="32" transform="rotate(${a} 120 100)" ${solid()}/>`),
      `<circle cx="120" cy="100" r="12" ${solid(C.gold)}/>`,
      `<path d="M120 148 C120 178 112 198 112 216" ${ln()}/>`,
      `<path d="M117 188 C94 184 82 170 80 158 C100 158 114 168 117 188 Z" ${solid(C.accent)}/>`,
    ].join(''),
  },
  camellia: {
    label: '椿',
    draw: () => {
      const petal = 'M120 100 C94 88 88 48 120 38 C152 48 146 88 120 100 Z';
      const inner = 'M120 100 C106 92 103 68 120 62 C137 68 134 92 120 100 Z';
      return [
        // 葉（花の後ろ）
        `<path d="M124 160 C150 144 190 152 206 180 C176 202 140 194 124 160 Z" ${solid(C.accent)}/>`,
        `<path d="M132 166 L194 184" ${ln(C.accent)}/>`,
        `<path d="M116 160 C90 144 50 152 34 180 C64 202 100 194 116 160 Z" ${solid(C.accent)}/>`,
        `<path d="M108 166 L46 184" ${ln(C.accent)}/>`,
        // 花（少し大きく見せるため、中心（120,100）から1.18倍）
        `<g transform="translate(120 98) scale(1.18) translate(-120 -100)">${[
          ...[0, 72, 144, 216, 288].map((a) => `<path d="${petal}" transform="rotate(${a} 120 100)" ${solid()}/>`), // 外側の花びら
          ...[36, 108, 180, 252, 324].map((a) => `<path d="${inner}" transform="rotate(${a} 120 100)" ${solid()}/>`), // 内側の花びら
          `<circle cx="120" cy="100" r="11" ${solid(C.gold)}/>`, // しべ
          ...[0, 60, 120, 180, 240, 300].map((a) => `<circle cx="120" cy="82" r="3" ${solid(C.gold)} transform="rotate(${a} 120 100)"/>`),
        ].join('')}</g>`,
      ].join('');
    },
  },
  book: {
    label: '本（開いたページ）',
    draw: () => [
      `<path d="M120 68 C96 54 62 54 34 62 V176 C62 168 96 168 120 182 Z" ${solid()}/>`,
      `<path d="M120 68 C144 54 178 54 206 62 V176 C178 168 144 168 120 182 Z" ${solid()}/>`,
      `<path d="M52 88 H98 M52 108 H98 M52 128 H86" ${ln(C.accent)}/>`,
      `<path d="M142 88 H188 M142 108 H188" ${ln(C.accent)}/>`,
      `<path d="M158 62 V104 L167 95 L176 104 V60" ${ln(C.gold)}/>`,
    ].join(''),
  },
  cup: {
    label: 'カップ',
    draw: () => [
      `<path d="M96 76 C86 62 106 52 96 38 M126 76 C116 62 136 52 126 38" ${ln(C.gold)}/>`,
      `<path d="M52 98 H172 C172 148 148 180 112 180 C76 180 52 148 52 98 Z" ${solid()}/>`,
      `<path d="M172 112 C204 108 204 152 164 154" ${ln()}/>`,
      `<path d="M30 196 C60 208 164 208 194 196" ${ln(C.accent)}/>`,
      `<path d="M64 118 H160" ${ln(C.accent)}/>`,
    ].join(''),
  },
  window: {
    label: '窓',
    draw: () => [
      `<path d="M56 204 V92 A64 64 0 0 1 184 92 V204 Z" ${solid()}/>`,
      `<path d="M120 28 V204 M56 118 H184" ${ln()}/>`,
      `<path d="M40 204 H200" ${ln()}/>`,
      `<circle cx="154" cy="76" r="9" ${solid(C.gold)}/>`,
      `<path d="M72 150 C86 142 100 158 106 150" ${ln(C.accent)}/>`,
    ].join(''),
  },
  key: {
    label: '鍵',
    draw: () => `<g transform="rotate(-35 120 120)">${[
      `<circle cx="64" cy="120" r="34" ${solid()}/>`,
      `<circle cx="64" cy="120" r="11" ${solid(C.gold)}/>`,
      `<path d="M98 120 H204" ${ln()}/>`,
      `<path d="M178 120 V150 M196 120 V142" ${ln()}/>`,
      `<path d="M112 108 H140" ${ln(C.accent)}/>`,
    ].join('')}</g>`,
  },
  clock: {
    label: '時計',
    draw: () => [
      `<path d="M108 38 V24 H132 V38" ${ln()}/>`,
      `<circle cx="120" cy="124" r="86" ${solid()}/>`,
      `<path d="M120 52 V64 M120 184 V196 M48 124 H60 M180 124 H192" ${ln(C.accent)}/>`,
      `<path d="M120 124 V76" ${ln()}/>`,
      `<path d="M120 124 L152 142" ${ln(C.gold)}/>`,
      `<circle cx="120" cy="124" r="6" ${solid()}/>`,
    ].join(''),
  },
  umbrella: {
    label: '傘',
    draw: () => [
      `<path d="M120 28 V40" ${ln(C.gold)}/>`,
      `<path d="M28 124 C28 70 68 40 120 40 C172 40 212 70 212 124 C196 112 182 112 166 124 C150 112 136 112 120 124 C104 112 90 112 74 124 C58 112 44 112 28 124 Z" ${solid()}/>`,
      `<path d="M120 40 C100 64 80 92 74 124 M120 40 C140 64 160 92 166 124" ${ln(C.accent)}/>`,
      `<path d="M120 124 V190 C120 210 96 210 96 190" ${ln()}/>`,
    ].join(''),
  },
  lamp: {
    label: '灯り',
    draw: () => [
      `<path d="M120 24 V62" ${ln()}/>`,
      `<path d="M72 132 L92 62 H148 L168 132 Z" ${solid()}/>`,
      `<path d="M88 100 H152" ${ln(C.accent)}/>`,
      `<circle cx="120" cy="150" r="15" ${solid(C.gold)}/>`,
      `<path d="M120 182 V198 M92 172 L82 184 M148 172 L158 184" ${ln(C.gold)}/>`,
    ].join(''),
  },
  leaf: {
    label: '葉',
    draw: () => [
      `<path d="M52 192 C36 104 104 44 190 40 C198 122 140 186 52 192 Z" ${solid()}/>`,
      `<path d="M52 192 C98 146 142 96 190 40" ${ln(C.accent)}/>`,
      `<path d="M92 156 L82 126 M120 128 L106 98 M96 160 L128 156 M126 130 L160 122" ${ln(C.accent)}/>`,
      `<path d="M52 192 L36 212" ${ln(C.gold)}/>`,
    ].join(''),
  },
  chair: {
    label: '椅子',
    draw: () => [
      `<rect x="76" y="30" width="88" height="86" rx="10" ${solid()}/>`,
      `<path d="M98 46 V100 M120 46 V100 M142 46 V100" ${ln(C.accent)}/>`,
      `<rect x="62" y="116" width="116" height="16" rx="5" ${solid()}/>`,
      `<path d="M78 132 V210 M162 132 V210" ${ln()}/>`,
      `<path d="M78 172 H162" ${ln(C.gold)}/>`,
    ].join(''),
  },
};

const MOTIF_IDS = Object.keys(MOTIFS);
const MAX_MOTIFS = 2;

/** AI に渡す一覧（「id：ラベル」）。 */
function motifListText() {
  return MOTIF_IDS.map((id) => `${id}（${MOTIFS[id].label}）`).join('、');
}

/** 単体の SVG 文字列。背景は透明（スライドの地色の上に置く）。 */
function motifSvg(id) {
  const m = MOTIFS[id];
  if (!m) throw new Error(`不明なモチーフです: ${id}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VIEW} ${VIEW}" width="${VIEW}" height="${VIEW}">${m.draw()}</svg>`;
}

function motifDataUri(id) {
  return `data:image/svg+xml;base64,${Buffer.from(motifSvg(id), 'utf8').toString('base64')}`;
}

/**
 * 保存・受け取った motifs を整える：文字列の id だけ、重複なし、ライブラリにあるものだけ、最大2個。
 * 無効な値は黙って捨てる（無ければ、モチーフなしの1枚目になる）。
 */
function normalizeMotifs(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const v of list) {
    if (typeof v === 'string' && MOTIFS[v] && !out.includes(v)) out.push(v);
    if (out.length >= MAX_MOTIFS) break;
  }
  return out;
}

module.exports = { COLORS, STROKE, VIEW, MOTIFS, MOTIF_IDS, MAX_MOTIFS, motifListText, motifSvg, motifDataUri, normalizeMotifs };
