'use strict';

/**
 * SNS投稿（Instagram＋Threads）の、保存前の検証と整形。
 *
 * ★ 禁止語の一覧は、このファイルの先頭の FORBIDDEN_WORDS にまとめてある（指示書 v1.2 #29 と同じ内容）。
 *   判定するときは、本の題名・著者名・microCMS の引用（quote）に含まれる語は除外する
 *   （例：題名に「教養」が入っている本でも、題名を書いただけで弾かれない）。
 *   「ベストセラー」は弾かず、生成側（LLM）に任せる。
 */

const { normalizeMotifs } = require('./motifs');

// ── 禁止語（カテゴリ別）────────────────────────────────────────────────────
const FORBIDDEN_WORDS = {
  煽り: ['絶対', '必ず読むべき', '読まないと損', '今すぐ', '限定', '人生が変わる', '衝撃', 'ヤバい', '神本', 'マスト'],
  社会的証明: ['好評', '話題', '大人気', '売れてる', '絶賛', '殺到'],
  身構えさせる語: ['書評', '教養', '要約'],
};

// ── 配信の案内 ────────────────────────────────────────────────────────────
// 週読のメールは、毎週土曜の朝10時に届く（send-weekly は UTC の 0 1 * * 6）。配信の案内は、固定の文言を使い、
// 時刻を書くなら「朝10時」だけにする。10時以外の時刻（朝9時・9:00 など）が配信の案内に入っていたら不合格にする。
const DELIVERY_PHRASE = '毎週土曜の朝、1冊だけ届く';
const DELIVERY_HOUR = 10;
const DELIVERY_CONTEXT = /届|配信|メール|土曜|更新|ニュースレター/; // 配信の案内とみなす語（同じ文にあるとき）
const KANJI_DIGIT = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const toHalfWidth = (str) => str.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
/** 「10」「１０」「十」「九」「二十一」を数にする。読めなければ null。 */
function parseHour(raw) {
  const t = toHalfWidth(raw);
  if (/^\d+$/.test(t)) return Number(t);
  const m = t.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? KANJI_DIGIT[m[1]] : 1) * 10 + (m[2] ? KANJI_DIGIT[m[2]] : 0);
  return t.length === 1 && t in KANJI_DIGIT ? KANJI_DIGIT[t] : null;
}
// 時刻：「9時」「朝9時」「9時30分」「9時半」「午後10時」「9:00」。「3時間」（長さ）は除く
const TIME_RE = /(午前|午後|朝|夜|夕方|昼)?\s*([0-9０-９]{1,2}|[〇一二三四五六七八九十]{1,3})\s*(?:時(?!間)(?:\s*([0-9０-９]{1,2})\s*分|\s*(半))?|[:：]\s*([0-9０-９]{2}))/g;

/**
 * 配信の案内（同じ文に「届く・配信・メール・土曜…」がある）に、10時以外の時刻が入っていないか。
 * 戻り値: 見つかった時刻の一覧 [{ time: '朝9時', sentence }]
 */
function findWrongDeliveryTimes(text) {
  const hits = [];
  for (const sentence of String(text == null ? '' : text).split(/[。！？!?\n]/)) {
    if (!DELIVERY_CONTEXT.test(sentence)) continue;
    for (const m of sentence.matchAll(TIME_RE)) {
      const part = m[1] || '';
      let hour = parseHour(m[2]);
      if (hour === null) continue;
      const minute = m[4] ? 30 : Number(toHalfWidth(m[3] || m[5] || '0'));
      if (part === '午後' && hour < 12) hour += 12;
      if ((part === '夜' || part === '夕方') && hour < 12) hour += 12;
      if (hour !== DELIVERY_HOUR || minute !== 0) hits.push({ time: m[0].trim(), sentence: sentence.trim() });
    }
  }
  return hits;
}

// ── 長さ・形式の決まり ──────────────────────────────────────────────────────
const THREADS_LINK = 'https://syudoku.com/?utm_source=threads';
const THREADS_MAX = 500; // 本文＋リンクの合計（Threads の上限）
const THREADS_SEPARATOR = '\n\n'; // 本文とリンクの間
const THREADS_BODY_MAX = THREADS_MAX - Array.from(THREADS_LINK).length - THREADS_SEPARATOR.length; // 本文だけの上限（459字）
const THREADS_BODY_MIN = 60;
const HOOK_MAX = 30;
const NUM_SLIDES = 10;
const IG_CAPTION_MIN = 80;
const IG_CAPTION_WITH_TAGS_MAX = 2200; // Instagram の上限
const IG_PROFILE_LINK_TEXT = 'プロフィールのリンクから';
const HASHTAGS_TARGET = 25; // 25個を超えたら、先頭から25個に切る
const HASHTAGS_MIN = 15;
const TOPIC_TAG_MAX = 50;

const len = (s) => Array.from(String(s == null ? '' : s)).length;
const lenNoBreaks = (s) => len(String(s || '').replace(/[\s　]+/g, ''));

/** 題名・著者名・引用から、判定の対象外にする文字列を集める（全体と、区切った部分）。 */
function exemptStrings(book) {
  const out = new Set();
  for (const src of [book && book.title, book && book.author, book && book.quote]) {
    if (!src) continue;
    const whole = String(src).trim();
    if (whole) out.add(whole);
    for (const part of whole.split(/[\s　・:：—\-「」『』()（）、。,，]+/)) if (len(part) >= 2) out.add(part);
  }
  return [...out].sort((a, b) => b.length - a.length); // 長いものから消す
}

/** text に含まれる禁止語の一覧（除外する文字列は、先に伏せてから判定する）。 */
function findForbidden(text, book) {
  let masked = String(text == null ? '' : text);
  for (const ex of exemptStrings(book)) masked = masked.split(ex).join('￿'.repeat(Array.from(ex).length));
  const found = [];
  for (const [category, words] of Object.entries(FORBIDDEN_WORDS)) {
    for (const word of words) if (masked.includes(word)) found.push({ word, category });
  }
  return found;
}

/** 記号・空白を除いた比較用の文字列。 */
function norm(s) {
  return String(s == null ? '' : s).replace(/[\s　「」『』（）()\[\]【】〈〉《》、。，．,.！？!?・:：;；—―\-~〜"'“”‘’]/g, '');
}

/**
 * hook が、本の題名をそのまま繰り返しただけ（題名・副題の一部だけ、または括弧や助詞で包んだだけ）になっていないか。
 * 題名全体と、題名を空白・記号で区切った各部分（4字以上）のそれぞれで判定する。
 */
function hookRepeatsTitle(hook, title) {
  const h = norm(hook);
  if (!h || !norm(title)) return false;
  const candidates = [norm(title)];
  for (const part of String(title).split(/[\s\u3000・:：—\-]+/)) if (norm(part).length >= 4) candidates.push(norm(part));
  return candidates.some((c) => c.includes(h) || norm(h.split(c).join('')).length <= 3);
}

function normalizeTag(tag) {
  return String(tag == null ? '' : tag).replace(/\s+/g, '').replace(/^[#＃]+/, '');
}

function normalizeHashtagList(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list || []) {
    const t = normalizeTag(raw);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/**
 * 生成された企画を検証し、整えた値を返す。
 *   plan … { slides[], hook, caption, hashtags[], threads_text, threads_topic_tag }
 *   book … { title, author, quote, ... }（禁止語の除外と、題名の繰り返しの判定に使う）
 * 戻り値: { ok, errors: [{ field, message }], value }
 *   errors の message は、そのまま再生成のプロンプトに渡せるよう、具体的に書く。
 */
function validatePlan(plan, book) {
  const errors = [];
  const add = (field, message, kind) => errors.push(kind ? { field, message, kind } : { field, message });
  const p = plan || {};
  const forbidden = (field, text) => {
    const hits = findForbidden(text, book);
    if (hits.length) add(field, `${field} に使えない語があります：${hits.map((h) => `「${h.word}」（${h.category}）`).join('、')}。別の言い方にしてください。`, 'forbidden');
    const times = findWrongDeliveryTimes(text);
    if (times.length) {
      add(field, `${field} の配信の案内に、誤った時刻があります：${times.map((t) => `「${t.time}」`).join('、')}。週読の配信は毎週土曜の朝${DELIVERY_HOUR}時です。時刻は書かず「${DELIVERY_PHRASE}」と書いてください（書くなら「朝${DELIVERY_HOUR}時」だけ）。`, 'delivery_time');
    }
  };

  // ── スライド ──
  let slides = Array.isArray(p.slides) ? p.slides.slice().sort((a, b) => (a.index || 0) - (b.index || 0)) : [];
  if (slides.length !== NUM_SLIDES) {
    add('slides', `スライドは${NUM_SLIDES}枚にしてください（現在${slides.length}枚）。`);
  }
  slides = slides.map((s, i) => ({
    index: i + 1,
    role: i === 0 ? 'hook' : i === slides.length - 1 ? 'cta' : 'point',
    headline: String(s.headline == null ? '' : s.headline).trim(),
    subtext: String(s.subtext == null ? '' : s.subtext).trim(),
    // 1枚目のモチーフ（週読の絵柄）。slides の JSON の中に持たせる（DB の列は増やさない）。無効な id は捨てる。
    ...(i === 0 && normalizeMotifs(s.motifs && s.motifs.length ? s.motifs : p.motifs).length
      ? { motifs: normalizeMotifs(s.motifs && s.motifs.length ? s.motifs : p.motifs) }
      : {}),
  }));
  slides.forEach((s) => {
    if (!s.headline) add('slides', `スライド${s.index}の見出し（headline）が空です。`);
    forbidden(`スライド${s.index}の文言`, `${s.headline}\n${s.subtext}`);
  });

  // ── hook（1枚目の見出し）──
  const hook = String(p.hook == null ? '' : p.hook).trim();
  if (!hook) {
    add('hook', 'hook（1枚目の見出し）が空です。');
  } else {
    if (lenNoBreaks(hook) > HOOK_MAX) add('hook', `hook は${HOOK_MAX}字以内にしてください（改行・空白を除いて現在${lenNoBreaks(hook)}字）。`);
    if (book && book.title && hookRepeatsTitle(hook, book.title)) {
      add('hook', `hook が、本の題名「${book.title}」をそのまま繰り返しただけになっています。題名ではなく、読者の手を止める一言にしてください。`);
    }
    forbidden('hook', hook);
  }
  if (slides.length) slides[0].headline = hook || slides[0].headline; // 1枚目の見出しは hook と同じ

  // ── Instagram のキャプション・ハッシュタグ ──
  const caption = String(p.caption == null ? '' : p.caption).trim();
  if (len(caption) < IG_CAPTION_MIN) add('caption', `Instagram のキャプションが短すぎます（${len(caption)}字。${IG_CAPTION_MIN}字以上）。`);
  if (/https?:\/\//i.test(caption)) add('caption', 'Instagram のキャプションに URL を入れないでください（本文のリンクは押せません）。「プロフィールのリンクから無料で届きます」と書いてください。');
  if (!caption.includes(IG_PROFILE_LINK_TEXT)) add('caption', `Instagram のキャプションに「${IG_PROFILE_LINK_TEXT}」という案内が入っていません。`);
  forbidden('caption', caption);

  let hashtags = normalizeHashtagList(p.hashtags);
  if (hashtags.length > HASHTAGS_TARGET) hashtags = hashtags.slice(0, HASHTAGS_TARGET);
  if (hashtags.length < HASHTAGS_MIN) add('hashtags', `ハッシュタグが少なすぎます（${hashtags.length}個。${HASHTAGS_TARGET}個を目安に、最低${HASHTAGS_MIN}個）。`);
  const tagsLength = hashtags.reduce((n, t) => n + len(t) + 2, 0);
  if (len(caption) + tagsLength > IG_CAPTION_WITH_TAGS_MAX) add('caption', `キャプションとハッシュタグの合計が${IG_CAPTION_WITH_TAGS_MAX}字を超えています。`);

  // ── Threads 本文（末尾のリンクは機械的に付ける）──
  const threadsBody = String(p.threads_text == null ? '' : p.threads_text).split(THREADS_LINK).join('').trim();
  if (len(threadsBody) > THREADS_BODY_MAX) {
    add('threads_text', `Threads の本文は、リンクの分を除いて${THREADS_BODY_MAX}字以内にしてください（現在${len(threadsBody)}字）。目安は200〜350字です。`);
  }
  if (len(threadsBody) < THREADS_BODY_MIN) add('threads_text', `Threads の本文が短すぎます（${len(threadsBody)}字。${THREADS_BODY_MIN}字以上）。`);
  if (/[#＃]/.test(threadsBody)) add('threads_text', 'Threads の本文に「#」を入れないでください（トピックタグは別の項目に1つだけ）。');
  if (/https?:\/\//i.test(threadsBody)) add('threads_text', 'Threads の本文に URL を入れないでください（リンクは末尾に自動で付けます）。');
  forbidden('threads_text', threadsBody);
  const threadsText = `${threadsBody}${THREADS_SEPARATOR}${THREADS_LINK}`;
  if (len(threadsText) > THREADS_MAX) add('threads_text', `リンクを付けると${THREADS_MAX}字を超えます（${len(threadsText)}字）。`);

  // ── トピックタグ ──
  const topicTag = normalizeTag(p.threads_topic_tag);
  if (!topicTag) add('threads_topic_tag', 'トピックタグが空です。1つだけ入れてください（例：読書）。');
  else {
    if (len(topicTag) > TOPIC_TAG_MAX) add('threads_topic_tag', `トピックタグは${TOPIC_TAG_MAX}字以内です。`);
    if (/[.&．＆]/.test(topicTag)) add('threads_topic_tag', 'トピックタグに「.」と「&」は使えません。');
    forbidden('threads_topic_tag', topicTag);
  }

  return {
    ok: errors.length === 0,
    errors,
    value: { slides, hook, caption, hashtags, threads_text: threadsText, threads_topic_tag: topicTag },
  };
}

/**
 * 人が直したときの保存用の検証。構造・長さの違反は errors（保存しない）、禁止語は warnings（保存はできる）。
 * 禁止語は、承認のときに validatePlan で必ず止める。
 */
const SAVE_WARNING_KINDS = ['forbidden', 'delivery_time']; // 保存のときは警告（承認のときは必ず止める）
function validateForSave(plan, book) {
  const r = validatePlan(plan, book);
  return {
    errors: r.errors.filter((e) => !SAVE_WARNING_KINDS.includes(e.kind)),
    warnings: r.errors.filter((e) => SAVE_WARNING_KINDS.includes(e.kind)),
    value: r.value,
  };
}

module.exports = {
  FORBIDDEN_WORDS,
  DELIVERY_PHRASE,
  DELIVERY_HOUR,
  findWrongDeliveryTimes,
  validateForSave,
  THREADS_LINK,
  THREADS_MAX,
  THREADS_BODY_MAX,
  HOOK_MAX,
  NUM_SLIDES,
  IG_PROFILE_LINK_TEXT,
  findForbidden,
  hookRepeatsTitle,
  normalizeHashtagList,
  validatePlan,
};
