# SNS 下書きの受け渡し契約（Cowork の Claude → Supabase → Netlify）

文章（Instagram カルーセル10枚の文言・キャプション・ハッシュタグ・Threads 本文）は、**Anthropic API ではなく、Cowork の Claude が書く**。
Cowork は `sns_posts` に行を直接 insert する。Netlify は **画像10枚を作るだけ**。スキーマは、これ以上変えない。

```
Cowork の Claude … sns_posts に insert（gen_status='needs_render'）
  ↓ 15分ごと（sns-publish-due の最初）
Netlify … 検証（validateForSave）→ 通れば gen_status='generating' → sns-render-background で画像10枚 → image_urls を保存し gen_status='ready'
         通らなければ gen_status='failed'、理由は gen_error（メールでも知らせる）
  ↓
管理画面 … ready になって初めて承認できる（needs_render / generating は「画像を作成中」）
```

承認・予約・公開は、これまでどおり運営者が管理画面で行う。Cowork は、承認も公開もしない。

---

## 1. insert する行

| 列 | 値 |
|----|----|
| `status` | `'draft'`（固定） |
| `gen_status` | `'needs_render'`（固定） |
| `image_urls` | `'{}'`（空の配列。画像は Netlify が作る） |
| `is_test` | `false` |
| `origin` | `'weekly_auto'`（毎週の自動）または `'manual'`。`weekly_auto` は同じ本で1行だけ（DB のユニークインデックス。アーカイブ済みなら作り直せる） |
| `book_title` | 本の題名（microCMS の `title`） |
| `book_slug` | microCMS の `slug`（禁止語の判定で、題名・著者・引用を除外するために使う） |
| `issue_label` | 例：`第46週` |
| `hook` | 1枚目の見出し（後述） |
| `slides` | 10枚（JSON。後述） |
| `caption` | Instagram のキャプション |
| `hashtags` | Instagram のハッシュタグ（配列） |
| `threads_text` | Threads 本文（**リンクなし**） |
| `threads_topic_tag` | Threads のトピックタグ（1つ） |

`source_url` は任意（本のページの URL）。`gen_error` / `render_warnings` / `id` / `created_at` / `updated_at` は DB の既定に任せる。

---

## 2. `slides`（JSON の配列・ちょうど10枚）

```json
[
  { "index": 1, "role": "hook",  "headline": "一粒の甘さに、世界が溶けている。", "subtext": "", "motifs": ["cup", "leaf"] },
  { "index": 2, "role": "point", "headline": "…", "subtext": "…" },
  …
  { "index": 10, "role": "cta",  "headline": "週に一冊。静かな朝に届きます。", "subtext": "" }
]
```

| キー | 必須 | 内容 |
|------|------|------|
| `index` | 必須 | 1〜10 の通し番号（この順に並べ替える） |
| `role` | 書く（無視される） | `hook`（1枚目）/ `point`（2〜9枚目）/ `cta`（10枚目）。**位置から機械的に決め直す**ので、間違えても検証では落ちないが、正しく書くこと |
| `headline` | **必須**（空だと不合格） | 見出し。2〜9枚目は **全角20〜28字程度**（長いと画像に収まらず、管理画面に「文字がはみ出し」が出る）。1枚目は `hook` で上書きされる |
| `subtext` | 任意 | 補足。**全角30字程度まで**。無いときは空文字 `""` |
| `motifs` | 1枚目だけ・任意 | 1枚目の線画モチーフ（週読の絵柄）。**1〜2個**。無効な id は黙って捨てられる。2枚目以降には書かない |

### 使えるモチーフの id（`motifs`）

| id | 絵 | id | 絵 |
|----|----|----|----|
| `letter` | 手紙 | `clock` | 時計 |
| `pen` | 万年筆 | `umbrella` | 傘 |
| `flower` | 花 | `lamp` | 灯り |
| `camellia` | 椿 | `leaf` | 葉 |
| `book` | 本（開いたページ） | `chair` | 椅子 |
| `cup` | カップ | `window` | 窓 |
| `key` | 鍵 | | |

選び方：本の表紙・題名・実在のデザインを連想させるものではなく、**本が描く情景・物・季節・感情**を表すものを選ぶ。1個で足りるなら1個。
（正本は `netlify/functions/lib/motifs.js` の `MOTIF_IDS`）

---

## 3. 各項目の決まり（検証 = `validateForSave`。通らなければ `failed`）

構造・長さの違反は **`gen_status='failed'`**（理由は `gen_error`）。禁止語・配信時刻の誤りは**警告**として保存され、管理画面に出て、**承認のときに止まる**（直してから承認する）。

| 項目 | 決まり |
|------|--------|
| `slides` | ちょうど10枚。各 `headline` が空でない |
| `hook` | **30字以内**（改行・空白を除く）。空でない。**本の題名をそのまま繰り返さない**（題名・副題の一部だけ、括弧で包んだだけも不可）。読者の手を止める一言（数字・問い・断言・意外性） |
| `caption` | **80字以上**。URL（`http(s)://`）を入れない。**「プロフィールのリンクから」を含める**（例：「プロフィールのリンクから無料で届きます」）。最初の2行で手を止める。ハッシュタグと合わせて2200字以内 |
| `hashtags` | **15個以上（目安25個）**。`#` は付けない（付いていても取り除かれる）。26個以上は先頭25個に切られる。大・中・ニッチを混ぜる |
| `threads_text` | **60字以上、300字以内**。**リンク・URL を入れない**。`#` を入れない。型は後述 |
| `threads_topic_tag` | 1つだけ（例：`読書`）。50字以内。`.` と `&` は使えない |

### 禁止語（全項目に適用。本の題名・著者名・引用に含まれる語は除外）

- 煽り：絶対 / 必ず読むべき / 読まないと損 / 今すぐ / 限定 / 人生が変わる / 衝撃 / ヤバい / 神本 / マスト
- 社会的証明：好評 / 話題 / 大人気 / 売れてる / 絶賛 / 殺到
- 身構えさせる語：書評 / 教養 / 要約

（正本は `netlify/functions/lib/sns-validate.js` の `FORBIDDEN_WORDS`）

### 配信の案内

週読の配信は **毎週土曜の朝10時**。案内するときは固定の文言「**毎週土曜の朝、1冊だけ届く**」を使い、**時刻は原則として書かない**。書くなら「朝10時」だけ。配信の案内（「届く・配信・メール・土曜…」と同じ文）に、10時以外の時刻（朝9時・9:00 など）があると警告になる。

### 声

断言する。説明しすぎない。体言止め。静かで上品。急かさない。煽らない。事実は、本のデータ（microCMS）に書かれていることだけ。数字・受賞歴・売れ行き・評判を作らない。

---

## 4. Threads 本文の型（6ブロック・空行で区切る・200〜280字を目安）

1. 問いかけ、または心に引っかかる一文（1〜2行。読む人に向けて）
2. どんな話か：誰が・どこで・何をするか（1〜2行）
3. 具体的な場面や例を3つ（短く。1行に1つ）
4. 読み終えたあとに残るもの（1行）
5. 著者名『書名』（この1行だけ。例：小川糸『ツバキ文具店』）
6. 固定の1行：`毎週土曜の朝、1冊だけ届く無料のメールです。`

**リンクは本文に入れない。** 公開が成功したあと、Netlify が自分の投稿への返信として `https://syudoku.com/?utm_source=threads` を自動で付ける（返信が失敗しても、本体は `published` のまま。エラーを保存してメールで知らせる）。

---

## 5. 検証後に保存される内容

Netlify は検証後の値で `slides`（`role` を位置から決め直し、1枚目の見出しを `hook` に揃える）、`hook`、`caption`、`hashtags`（`#` なし・重複なし）、`threads_text`、`threads_topic_tag` を上書きして、`gen_status='generating'` にする。画像が10枚できると `image_urls` が入り、`gen_status='ready'`。失敗したら `gen_status='failed'` と `gen_error`。

- 取り込みは **古い順に最大3件**（15分ごと）。
- `needs_render` の行は、管理画面で直せない・承認できない（「画像を作成中」と表示）。
- 内容を直して出し直したいときは、`failed` の行を触らず、新しい行を insert する（古い行は管理画面でアーカイブ）。

## 6. 自動生成の切り替え

環境変数 `SNS_DRAFT_GENERATOR`：`claude_task`（未設定の既定）／`api`。`claude_task` のとき、土曜の `sns-draft-weekly` は Anthropic API を呼ばず、ログだけ残して終わる（下書きは Cowork が書く）。`api` のときだけ、従来どおり API で生成する（**API 課金あり**）。
