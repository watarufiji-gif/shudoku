'use strict';

/**
 * SNS の検証用の見本データ（test-sns-generate.js / test-sns-publish.js で共通）。
 */

const BOOK = {
  id: 'b1',
  title: 'チョコレートの世界史 近代ヨーロッパが磨き上げた褐色の宝石',
  author: '武田尚子',
  publisher: '中央公論新社',
  category: 'ノンフィクション・人生論',
  quote: 'チョコレートのとろける甘さには、国ごとに異なる近代化の過程が溶け込んでいる。',
  description: 'バレンタインに、ひと息つきたい午後に、私たちが何気なく口にするチョコレート。その一粒の甘さの向こうに、数百年の世界史が溶け込んでいる。',
  conclusion: '身近なモノの見方が変わる。',
  greeting: '',
  slug: 'chocolate-no-sekaishi',
  url: 'https://syudoku.com/chocolate-no-sekaishi.html',
  publishedAt: '2026-10-31T00:00:00.000Z',
  issueLabel: '第44週',
};

const TAGS = ['読書', '週読', '本', '世界史', 'チョコレート', 'ノンフィクション', '歴史', '食文化', '読書記録', '読書好き', '本好きと繋がりたい', '今日の一冊', '本のある暮らし', '新書', '中公新書', '教養なし', '大人の学び', '知的好奇心', '近代史', '貿易の歴史', '砂糖', 'ココア', '社会人の読書', '週末の読書', '静かな朝'];

function makePlan(over = {}) {
  const slides = Array.from({ length: 10 }, (_, i) => ({
    index: i + 1,
    role: i === 0 ? 'hook' : i === 9 ? 'cta' : 'point',
    headline: i === 0 ? '一粒の甘さに、世界が溶けている。' : i === 9 ? '週に一冊。静かな朝に届きます。' : `ポイント${i}。一粒のチョコから見える歴史。`,
    subtext: i % 3 === 0 ? '補足の一文です。' : '',
  }));
  return {
    hook: '一粒の甘さに、世界が溶けている。',
    slides,
    caption: '一粒のチョコレートの向こうに、数百年の世界史がある。週に一冊、静かな朝に本を紹介する「週読」。今週の一冊は、身近なモノを歴史でたどる新書です。プロフィールのリンクから無料で届きます。',
    hashtags: TAGS.slice(),
    threads_text: '甘いものを食べる午後に、ふと思う。この一粒は、どこから来たのか。カカオは神々の飲み物だった。砂糖と出会い、工場で固まり、世界に広がった。身近なものほど、来歴を知らない。今週の一冊は、そんな問いをくれる新書です。',
    threads_topic_tag: '読書',
    ...over,
  };
}


module.exports = { BOOK, TAGS, makePlan };
