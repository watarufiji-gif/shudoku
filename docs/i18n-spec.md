# 週読 多言語化 実装指示（Claude Code向け）v2

v2（2026-12-12）の変更点：翻訳に Anthropic API（有料）を使わない。翻訳は Claude Code 自身が行い、`book.json` の `translations` に書く（Phase 3）。

週読（syudoku.com）を多言語化する。対象はUI・書評本文・メール配信のすべて。構造変更なので、**Phase 0の調査結果と実装計画を先に報告し、私の確認を得てからPhase 1以降に進むこと**。各Phaseの完了ごとに `git commit` し、`git push` は全Phase完了後にまとめて1回行う（Netlifyのビルドクレジット節約のため）。生成済みHTMLは直接編集しないこと。必ず `generate-pages.js` 経由で生成する。

---

## 対応言語とURL

| locale | 言語 | URLプレフィックス | `<html lang>` |
|---|---|---|---|
| ja | 日本語（既定） | `/`（現状のまま） | ja |
| en | English | `/en/` | en |
| zh-Hant | 繁體中文 | `/zh-tw/` | zh-Hant |
| zh-Hans | 简体中文 | `/zh-cn/` | zh-Hans |
| ko | 한국어 | `/ko/` | ko |

- 日本語の既存URLは一切変えない（SEO・既存リンク保護）
- 言語の自動リダイレクトはしない。`navigator.language` が ja 以外の初回訪問時だけ、閉じられる「Read in English?」のような案内バナーを出す。閉じた状態は localStorage に保存（try/catchで包む）

---

## Phase 0：調査と計画報告（実装しない）

1. `generate-pages.js`、テンプレート、Netlify Functions（定期配信・登録API）、`create-book.js` を読む
2. Supabaseのスキーマは実際の DB を確認する（スキーマの変更は Cowork 側の Claude が行う。Claude Code は変更しない）
3. 以下を報告する：
   - 変更するファイルの一覧と、各ファイルの変更内容
   - 現在の `subscribers` / キャンペーン / イベント系テーブルの実際の列
   - 想定されるリスク（ビルド時間・Netlify クレジットの増え方、既存ページへの影響）

---

## Phase 1：UI文言の多言語化

- `i18n/ja.json`・`en.json`・`zh-Hant.json`・`zh-Hans.json`・`ko.json` を作る。キーはナビ、ボタン、登録フォーム、フッター、エラーメッセージ、バナー、各ページの固定見出しをすべて含める
- `generate-pages.js` を locale ごとにループさせ、`/en/` などに静的生成する
- 全ページの `<head>` に `hreflang`（5言語＋`x-default`＝ja）、canonical、`og:locale` を入れる
- ヘッダーに言語切替メニュー（地球儀アイコン＋現在の言語名、押すと5言語の一覧）を置く。スマホでも押しやすく。切り替えても今見ているページの同じ記事へ移動すること（その言語の翻訳がない記事なら、その言語のトップへ移動）
- フォント：Webフォントを追加しない。`:lang(zh-Hant)` などで言語別のシステムフォントを指定する（PingFang TC / Microsoft JhengHei、PingFang SC / Microsoft YaHei、Apple SD Gothic Neo / Malgun Gothic）
- `sitemap.xml` に全言語のURLと `xhtml:link rel="alternate"` を出す
- 翻訳文言は自然な現地語で書く。ブランドの文体（断言する・説明しすぎない・短く切る）を各言語で再現する。キャッチコピー「週に一冊。それだけでいい。」は各言語で意訳する（直訳しない）

---

## Phase 2：microCMSスキーマ追加（設定は私が管理画面で行う）

microCMSのスキーマ変更は管理画面で私が行う。**追加するフィールドの正確な手順を出力し、私が「設定した」と言うまで待つこと。**

`books` に繰り返しフィールド `translations` を追加する。カスタムフィールド `translation` の中身：

| フィールドID | 種類 | 内容 |
|---|---|---|
| `locale` | セレクト（en / zh-Hant / zh-Hans / ko） | 言語 |
| `title` | テキスト | 書名（翻訳版があればその正式書名） |
| `author` | テキスト | 著者名の現地表記 |
| `quote` | テキストエリア | 引用 |
| `description` | テキストエリア | 本文 |
| `conclusion` | テキストエリア | 結び |
| `greeting` | テキストエリア | メール冒頭の本文（挨拶文は含めない） |
| `hasLocalEdition` | 真偽値 | その言語の翻訳版が出版されているか |
| `localStoreURL` | テキスト | 翻訳版の購入URL（ない場合は空） |

- 既存フィールド（`AmazonURL` など）はそのまま残す
- 生成時、その locale の翻訳がない記事はその言語のページを生成せず、一覧にも出さない（中身の薄いページを作らないため）

---

## Phase 3：翻訳（API を使わない）

**Anthropic API・ほかの有料翻訳 API は使わない。** 翻訳は Claude Code 自身が書く。

### create-book.js
- 既存の流れ（検証→下書き作成→空いている土曜9:00 JSTに予約公開）は変えない
- `book.json` に `translations`（4言語）が入っていれば、それを `translations` として一緒に登録する。入っていない言語は登録しない（日本語の登録は止めない）。翻訳 API を呼ぶコードは書かない
- 新しい本を登録するとき、私が「翻訳も」と頼んだら、Claude Code が `book.json` の日本語を読んで4言語の `translations` を書き足してから `create-book.js` を実行する
- `book.json` に以下の形で翻訳版情報を書けるようにする（書評作成時に私が入れる）：

```json
"editions": {
  "en": { "title": "公式英語版タイトル", "url": "https://www.amazon.com/dp/XXXXXXXXXX" },
  "zh-Hant": { "title": "繁體版書名", "url": "" }
}
```

- 翻訳の決まり：
  - 公式の翻訳書名が `editions` にあればそれを使う。なければ書名を訳し、原題を括弧で添える。正式な翻訳書名を推測で作らない
  - 文体は 断言する・説明しすぎない・短く切る
  - 事実（数字・受賞歴など）は日本語の原文にあることだけ

### 既存記事の一括翻訳
- `scripts/translate-backfill.js` は「翻訳済みの JSON（`translations/<slug>.json`）を microCMS に書き込むだけ」の道具にする（翻訳はしない）
- 翻訳は Claude Code が1記事ずつ書いて `translations/<slug>.json` に保存し、私が確認してから書き込む
- 公開済み記事の公開日時・`publishedAt` は変えないこと
- 途中で止まっても再実行で続きから処理できるようにする（書き込み済みの記事は飛ばす）

---

## Phase 4：購入リンク（国別ストア）

`config/stores.json` で locale ごとのストアとタグを管理する：

```json
{
  "ja":      { "store": "amazon.co.jp", "tag": "syudoku-22" },
  "en":      { "store": "amazon.com",   "tagEnv": "AMAZON_TAG_US" },
  "zh-Hant": { "store": "amazon.co.jp", "tag": "syudoku-22" },
  "zh-Hans": { "store": "amazon.co.jp", "tag": "syudoku-22" },
  "ko":      { "store": "amazon.co.jp", "tag": "syudoku-22" }
}
```

リンクの決め方：
1. `hasLocalEdition` が true で `localStoreURL` があれば → 翻訳版のURL。amazon.com の場合は `AMAZON_TAG_US` があればタグを付ける。なければタグなしで出す
2. それ以外 → 日本のAmazon（`/dp/ASIN?tag=syudoku-22` の完全な形式）。ボタンの近くに「日本語版（原書）」と各言語で明記する
- 表紙画像は今の日本ASIN方式のままでよい

---

## Phase 5：購読とメール配信

### Supabase（Cowork 側の Claude が migration を適用する。Claude Code は記録用の SQL を置くだけ）
- `subscribers` に `locale text not null default 'ja'` を追加し、値を ja / en / zh-Hant / zh-Hans / ko に制限する
- キャンペーンのテーブルに `locale` 列を追加する
- 既存の購読者はすべて ja のままにする

### 登録フォーム
- 登録時に、登録したページの言語を `locale` として保存する（source / source_detail の仕組みは変えない）
- 確認メール・登録完了メールも各言語で送る

### 定期配信（Netlify Scheduled Function）
- cronは今のまま（`0 1 * * 6` UTC = 土曜10:00 JST）
- 言語ごとにキャンペーンを分けて送る。日本語を最初に送り、その後に他の言語を送る
- その週の記事にその言語の翻訳がなければ、その言語は送らずにログに警告を出す（日本語で代わりに送らない）
- 冒頭と結びの固定文言：

| locale | 冒頭 | 結び |
|---|---|---|
| ja | おはようございます。 | 週読 |
| en | Good morning. | Shūdoku 週読 |
| zh-Hant | 早安。 | 週読 |
| zh-Hans | 早上好。 | 周读 |
| ko | 좋은 아침입니다. | 슈도쿠 週読 |

- 配信停止リンク、フッター、件名も各言語にする
- 一部の送信が失敗しても他の言語の配信は止めない

### 管理画面 `/admin`
- 購読者数・開封率・クリック率を言語別に表示する
- 一番上に「日本語（スポンサー向け指標）」を独立して表示し、全体合計はその下に置く
- Supabaseの一部が失敗しても、取得できたデータで200を返す（console.warn＋空配列）

---

## 完了時に報告すること
- 各Phaseで変更・追加したファイル
- 私が手で行う作業の一覧（microCMS設定、Netlify環境変数 `AMAZON_TAG_US` の追加など）
- ローカルで確認するURL（`npx netlify dev` で `/en/` などを開く）
