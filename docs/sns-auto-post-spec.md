# 週読 SNS自動投稿（Instagram＋Threads）実装指示書 v1

作成: 2026-11-11　対象リポジトリ: `watarufiji-gif/shudoku`（ローカル: `~/Desktop/図書`）
このファイルは `docs/sns-auto-post-spec.md` に置き、Claude Code が Phase ごとに読みながら実装する。

---

## 0. Claude Code への運用ルール（最優先・全Phase共通）

1. **Phaseごとに「説明 → 確認 → 実装」**。各Phaseの最初に「変更するファイル一覧・方針」を短く出して、私の「OK」を待ってから書くこと。Phase内の細かい確認（AskUserQuestion）は不要。
2. **`git push` は禁止**。私が「pushして」と明示したときだけ。各Phaseの終わりにローカルで `git commit` まで行う（コミットメッセージは `feat(sns): Phase N ...`）。
3. **生成済みHTMLは直接編集しない**（`generate-pages.js` が唯一の生成元）。
4. **Supabaseのスキーマは触らない**。DB変更は Cowork 側の Claude が適用する（下の §3）。Claude Code は §3 のSQLを `supabase/migrations/20261119_sns_unify.sql` として記録用に置くだけ（実行しない）。
5. **秘密情報をログ・画面・コミットに出さない**。トークンは `app_settings`、IDやキーは Netlify 環境変数から読む。
6. **ローカル検証では実投稿しない**。`SNS_DRY_RUN=true` のとき、Meta API への POST はせず、送る内容をログに出して成功扱いにする（§4.4）。
7. 各Phaseの完了時に「変更ファイル一覧 / 主要な差分の要約 / 動作確認の結果」を出力する。私がそれを Cowork の Claude に貼ってレビューを受ける。
8. 既存の命名・書き方（関数の export 形式、Supabase クライアントの作り方、認証ヘッダーの扱い、環境変数名）は**既存コードに合わせる**。この指示書の名前と既存が食い違ったら既存を優先し、その旨を報告する。

---

## 1. ゴール

管理画面 `/admin-sns`（現 `/admin-instagram` を拡張）で次ができる状態にする。

| 機能 | 自動化レベル |
|---|---|
| 毎週土曜 10:05 に、その朝公開された本の下書き（カルーセル画像＋IGキャプション＋Threads本文）を自動生成 | 完全自動 |
| 下書きを確認・編集し、プラットフォームごとに「今すぐ投稿」または「承認して予約（日時指定）」 | **人が承認**（生成と公開の分離） |
| 予約時刻になったら自動で投稿、失敗したらメールで通知 | 承認後は自動 |
| 投稿ごとの数字（閲覧・リーチ・いいね・保存・シェア・返信・クリック等）を毎日自動取得 | 完全自動 |
| 投稿管理表（投稿日・本・媒体・状態・数字・率）を管理画面で一覧、CSVダウンロード | 表示 |
| 購読の流入経路を instagram / threads まで区別して記録 | 完全自動 |

**完全自動投稿（承認なし）は作らない。** 法人スポンサーのブランドセーフティのため、公開には必ず人の承認を挟む。

---

## 2. 現状（2026-11-11 時点で確認済み）

- 静的HTML/CSS/vanilla JS ＋ Netlify Functions（`netlify/functions/`）＋ microCMS（`books`）＋ Supabase（`gpmdnzcrklolwczoxybb`）。Netlify site: `syudoku2`
- 既存関数: `instagram-generate` / `instagram-render` / `instagram-publish` / `instagram-history` / `instagram-token-refresh`（月次）
- 管理画面: `/admin.html`（`ADMIN_PASSWORD` を Bearer トークンとして使う簡易認証）、`/admin-instagram.html`
- 画像: satori ＋ @resvg/resvg-js ＋ sharp でサーバー側レンダリング。Storage バケット `instagram-carousels`（公開URL）。配色 `#F6F5F1` / `#2C2824` / `#8B7355` / `#C9A962`
- Supabase:
  - `instagram_posts` … **0行**（中身なし。構造変更してよい）
  - `app_settings(key, value, updated_at)` … **0行**（トークン未投入）
  - `subscribers.source` … 許可値 `web / sns / referral / company / search`
  - RLS は有効、ポリシーはなし（＝service role からのみ読み書き可。この方針は維持）
- 流入計測: `newsletter.js` の優先順位は「URLパラメータ ＞ sessionStorage（`shudoku_source`）＞ `data-source` 属性 ＞ `'web'`」。`UTM_SOURCE_MAP` で `instagram`/`threads` → `sns`。サーバー側の許可リストは `netlify/functions/subscribe.js:25`
- 既知のバグ: `render-carousel.js` が v1 のまま（句点「。」が行頭に落ちる禁則処理の不備ほか）→ Phase 1 で直す

---

## 3. DB変更（Cowork側の Claude が 11/19 に適用。Claude Code は記録だけ）

```sql
-- 1) 投稿の中身（両媒体で共通の下書き）
alter table public.instagram_posts rename to sns_posts;
alter table public.sns_posts
  drop column ig_media_id,
  drop column published_at,
  drop column error_message,
  add column book_title text,
  add column book_slug text,
  add column issue_label text,                 -- 例: '第46週'
  add column hook text,                        -- 1枚目のフック
  add column threads_text text,                -- Threads本文（500字以内）
  add column threads_topic_tag text,           -- トピックタグ1つ
  add column origin text not null default 'manual' check (origin in ('manual','weekly_auto')),
  add column updated_at timestamptz not null default now();
alter table public.sns_posts
  add constraint sns_posts_status_chk check (status in ('draft','approved','archived'));

-- 2) 媒体ごとの公開（予約・状態・結果）
create table public.sns_publications (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.sns_posts(id) on delete cascade,
  platform text not null check (platform in ('instagram','threads')),
  status text not null default 'scheduled'
    check (status in ('scheduled','publishing','published','failed','canceled')),
  scheduled_at timestamptz,
  attempts int not null default 0,
  container_id text,
  external_id text,          -- 公開後のメディアID
  permalink text,
  published_at timestamptz,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (post_id, platform)
);
create index sns_publications_due_idx on public.sns_publications (status, scheduled_at);

-- 3) 投稿ごとの数字（1日1スナップショット）
create table public.sns_insights (
  id uuid primary key default gen_random_uuid(),
  publication_id uuid not null references public.sns_publications(id) on delete cascade,
  captured_on date not null,
  views int, reach int, likes int, comments int, saves int, shares int,
  replies int, reposts int, quotes int, clicks int, profile_visits int,
  raw jsonb,
  created_at timestamptz not null default now(),
  unique (publication_id, captured_on)
);

-- 4) アカウント単位の数字（フォロワー数など）
create table public.sns_account_daily (
  platform text not null check (platform in ('instagram','threads')),
  captured_on date not null,
  followers_count int,
  raw jsonb,
  primary key (platform, captured_on)
);

alter table public.sns_publications  enable row level security;
alter table public.sns_insights      enable row level security;
alter table public.sns_account_daily enable row level security;

-- 5) 流入経路の細分化（source は今まで通り sns。詳細を別列に）
alter table public.subscribers add column source_detail text;
```

`app_settings` に入るキー（値は私が Supabase の画面で直接入れる）:
`ig_access_token` / `ig_token_expires_at` / `threads_access_token` / `threads_token_expires_at`

---

## 4. 共通基盤（Phase 2）

### 4.1 ディレクトリ
```
netlify/functions/lib/
  supabase.js      … service role クライアント（既存の作り方に合わせる）
  auth.js          … ADMIN_PASSWORD の Bearer 検証（既存ロジックを共通化）。内部呼び出し用に INTERNAL_FUNCTION_SECRET も検証
  tokens.js        … app_settings からトークン取得/保存、期限チェック
  instagram.js     … Instagram API with Instagram Login のクライアント
  threads.js       … Threads API クライアント（graph.threads.net/v1.0）
  publish.js       … 媒体共通の「1件公開する」処理（§6）
  notify.js        … 失敗時に Resend でメール（宛先 ADMIN_NOTIFY_EMAIL）
  dry-run.js       … SNS_DRY_RUN の判定とログ
```
既存の `instagram-*` 関数内に重複している処理は、このライブラリを使う形に寄せる（挙動は変えない）。

### 4.2 環境変数（Netlify）
| 名前 | 状態 | 用途 |
|---|---|---|
| `ADMIN_PASSWORD` | 既存 | 管理画面の認証 |
| Supabase URL / service role key | 既存（名前は既存に合わせる） | DB |
| `RESEND_API_KEY` | 既存 | 失敗通知メール |
| `ANTHROPIC_API_KEY` | 11/15 に私が設定 | 企画生成 |
| `IG_USER_ID` | 11/19 に私が設定 | Instagram |
| `THREADS_USER_ID` | 11/19 に私が設定 | Threads |
| `INTERNAL_FUNCTION_SECRET` | **新規**（ランダム32字以上を私が設定） | スケジュール関数 → background関数の呼び出し認証 |
| `ADMIN_NOTIFY_EMAIL` | **新規** | 失敗通知の宛先 |
| `SNS_DRY_RUN` | **新規**（ローカルのみ `true`、本番は未設定） | 実投稿を止める |
| `SITE_URL` | Netlify標準の `URL` を使う | 内部呼び出しのURL |

足りない変数があるとき、関数は「どの変数がないか」を返して止まる（`ANTHROPIC_API_KEY が未設定です` と同じ形式）。

### 4.3 Threads API の要点（実装時は公式ドキュメントで最新を確認すること）
- ベース: `https://graph.threads.net/v1.0`
- カルーセル公開の流れ:
  1. 画像1枚ずつ子コンテナを作る: `POST /{THREADS_USER_ID}/threads`（`media_type=IMAGE`, `image_url`, `is_carousel_item=true`）
  2. 親コンテナを作る: `POST /{THREADS_USER_ID}/threads`（`media_type=CAROUSEL`, `children=子IDをカンマ区切り`, `text`）
  3. 状態を確認する: `GET /{container_id}?fields=status,error_message` が `FINISHED` になるまで待つ（間隔5秒、最大3分）
  4. 公開する: `POST /{THREADS_USER_ID}/threads_publish`（`creation_id`）
  5. 永続リンクを取得する: `GET /{media_id}?fields=permalink`
- 画像はカルーセル最大20枚、本文は最大500字。上限は24時間で250投稿
- トピックタグは本文に1つまで（API側のパラメータ名・仕様はドキュメントで確認）
- 数字: `GET /{media_id}/insights?metric=views,likes,replies,reposts,quotes,shares`（`clicks` が投稿単位で取れるかは要確認。取れなければアカウント単位の `/{THREADS_USER_ID}/threads_insights` から取り、`sns_account_daily.raw` に保存）
- フォロワー数: `/{THREADS_USER_ID}/threads_insights?metric=followers_count`
- トークン更新: `GET https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=...`（長期トークンは60日。発行から24時間以上たったものだけ更新できる）
- 権限: `threads_basic` / `threads_content_publish` / `threads_manage_insights`

### 4.4 DRY RUN
`SNS_DRY_RUN=true` のときの動き:
- `lib/threads.js` と `lib/instagram.js` の POST（コンテナ作成・公開）は送らない
- 送るはずだったエンドポイントと内容をログに出す
- ダミーID `dryrun_<uuid>` を返す
- GET（数字の取得など）は実行してよい

本番で `SNS_DRY_RUN` が未設定なら通常動作。

---

## 5. Phase 構成

### Phase 0：現状調査（コードは書かない）
次を読んで報告する:
- `netlify/functions/` の全関数とそれぞれの役割、export の形式、使っているライブラリ
- `admin-instagram.html` の画面構成と、呼んでいるAPI
- `instagram-generate` が Claude API に渡しているプロンプトと出力JSONの形
- `render-carousel.js` と `scripts/lib/text-wrap.js` の現状
- `netlify.toml` の functions 設定（`included_files`、`external_node_modules`、スケジュール定義）
- Supabase クライアントの作り方と環境変数名
- 本ページのURLの作り方（`generate-pages.js` で book の slug からURLを作る部分）

報告の最後に、この指示書と既存コードが食い違う点を列挙する。

### Phase 1：カルーセル画像テンプレート v2（禁則処理の修正）
自動投稿の前に、画像の崩れを直す。
- (a) 禁則処理: 行頭禁止文字（`。、」』）〕！？ー…` など）と行末禁止文字（`「『（〔` など）を実装。句読点はぶら下げにする
- (b) `fitText` に行ごとの幅チェックを入れ、satori の再折り返しを防ぐ
- (c) `fitText` が返す fontSize を実際の描画に使う
- (d) 書影の予約幅をレイアウトに明示する
- 改行位置は `scripts/lib/text-wrap.js` と同じく budoux ベースで決める
- `──`(U+2500) はフォントのサブセットにないので、`——`(U+2014) に置き換える
- 確認: 句点で終わる長文、カギ括弧を含む文、英数字が混ざる文の3パターンを描画して PNG をローカルに保存し、パスを報告する

### Phase 2：共通基盤
§4.1 のライブラリを作り、既存の `instagram-*` を寄せる。テーブル名は `sns_posts` / `sns_publications` に切り替える（DBは 11/19 適用済みの前提。未適用ならこのPhaseはDB適用待ちで止める）。

### Phase 3：下書き生成の拡張と毎週の自動下書き
1. `instagram-generate` → `sns-generate` にする（旧名は互換のため薄いラッパーとして残す）。出力に次を追加:
   - `threads_text`: Threads用の本文。**500字以内**。文体は週読の声（断言する・説明しすぎない・体言止め）で、IGのキャプションより会話寄り。末尾に `https://syudoku.com/?utm_source=threads`
   - `threads_topic_tag`: 1つ（例: 読書）
   - `hook`（1枚目の主見出し）、`book_title`、`book_slug`、`issue_label`
   - IGキャプションのリンク表記は「プロフィールのリンクから」（IGの本文リンクは押せないため）
   - 共通の禁止事項: 煽り文句、捏造した社会的証明（「好評」「話題」など）、「書評」「教養」「要約」など身構えさせる語
   - 保存前に検証し、500字超・リンク欠落・禁止語ありならエラーを返す
2. 生成に時間がかかる場合（Claude Web検索＋画像10枚）は `sns-generate-background`（Netlify Background Function、最大15分）で実行する。画面は「生成中」を表示し、`sns_posts.status` をポーリングして待つ
3. **`sns-draft-weekly`**（Scheduled Function）
   - 実行: 毎週土曜 10:05 JST（cron `5 1 * * 6`、UTC）
   - その朝 9:00 に公開された本を microCMS から取得する（`publishedAt` が当日のもの。なければ何もせず終了）
   - 本のページURLを作り、`INTERNAL_FUNCTION_SECRET` を付けて `sns-generate-background` を呼ぶ（`origin='weekly_auto'`）
   - 同じ本の `weekly_auto` 下書きが既にあれば作らない（二重生成の防止）
   - 完了したら `ADMIN_NOTIFY_EMAIL` に「今週の下書きができました」とメールし、管理画面のURLを載せる

### Phase 4：公開（承認・予約・自動実行）
1. **`sns-publish-background`**（Background Function）
   - 入力: `publication_id`。認証は `INTERNAL_FUNCTION_SECRET` または管理者の Bearer
   - **二重投稿の防止**: 最初に次の条件付き更新で取り、0行なら何もせず終了する
     `update sns_publications set status='publishing', attempts=attempts+1, updated_at=now() where id=$1 and status in ('scheduled','failed') returning *`
   - 下書きが `approved` でなければ失敗にする
   - platform で振り分ける:
     - instagram: 既存の公開処理を `lib/instagram.js` に寄せたもの（子コンテナ → カルーセル → 状態確認 → 公開 → permalink）
     - threads: §4.3 の流れ。本文は `threads_text`、画像は同じ `image_urls`（20枚を超えたら先頭20枚）
   - 途中で取ったコンテナIDは `container_id` に保存する（再実行のときに作り直さない）
   - 成功したら `status='published'`、`external_id`、`permalink`、`published_at` を保存
   - 失敗したら `status='failed'` と `error_message` を保存し、`notify.js` でメール。自動の再試行は3回まで（`attempts` で判定。間隔は次の定期実行に任せる）
2. **`sns-publish-due`**（Scheduled Function、15分ごと: `*/15 * * * *`）
   - `status='scheduled' and scheduled_at <= now()` のもの、または `status='failed' and attempts < 3` のものを取る
   - 1件ずつ `sns-publish-background` を内部呼び出しする（自分では公開しない。Scheduled Function は30秒で切れるため）
   - `publishing` のまま20分以上たったものは `failed` に戻す（途中で止まったときの救済）
3. **管理画面からの操作API**（`sns-admin` 関数1本に action でまとめるか、既存の分け方に合わせる）
   - 下書きの更新（スライド文言・IGキャプション・ハッシュタグ・Threads本文・トピックタグ）。スライドの文言が変わったら画像を再レンダリング
   - 承認: `sns_posts.status='approved'`
   - 予約: 媒体ごとに `sns_publications` を upsert（`scheduled_at`。初期値は当日 12:00 JST）
   - 今すぐ投稿: `scheduled_at=now()` で upsert したあと、`sns-publish-background` を呼ぶ
   - 予約の取り消し: `status='canceled'`（`scheduled` のときだけ可能）
   - 承認していない下書きは、予約も即時投稿もできない（サーバー側でも弾く）

### Phase 5：トークンの自動更新
- `instagram-token-refresh` → `sns-token-refresh` に拡張し、Instagram と Threads の両方を更新する
- 実行は毎週月曜 04:10 JST（`10 19 * * 0`、UTC）。60日トークンなので月1回より週1回の方が安全
- 有効期限は `*_token_expires_at` に保存する。残り14日を切っても更新に失敗したら、メールで通知する

### Phase 6：数字の自動取得
- **`sns-insights-sync`**（Scheduled Function、毎日 04:30 JST: `30 19 * * *`）
- 対象は `published` かつ `published_at` が直近30日以内の公開
- Instagram: 投稿ごとの `reach, likes, comments, saved, shares, total_interactions, profile_visits`（取れない指標は個別にスキップし、`raw` に返ってきたものをそのまま保存）
- Threads: §4.3 の指標
- `sns_insights` に `(publication_id, captured_on)` で upsert する
- アカウント単位のフォロワー数などは `sns_account_daily` に upsert する
- 件数が多くて30秒を超えそうなら `-background` 関数に分ける

### Phase 7：管理画面 `/admin-sns`
`admin-instagram.html` を `admin-sns.html` に発展させ、`/admin-instagram` は `/admin-sns` にリダイレクトする（`netlify.toml`）。`/admin` からのリンクも更新する。認証は既存と同じ。

**タブ1「下書き」**
- 下書きカードの一覧。カードには次を並べる:
  - 本の題名・号・生成元（自動／手動）・状態バッジ
  - 画像のサムネイル10枚（横スクロール）
  - IGキャプションとハッシュタグ（編集可）
  - Threads本文（編集可。**残り文字数をリアルタイム表示**。500字を超えたら赤字にしてボタンを無効化）
  - トピックタグ
- ボタン: 「保存」「承認」、媒体ごとの「予約（日時入力）」「今すぐ投稿」「予約取り消し」
- 「今すぐ投稿」は確認ダイアログを出す（「Threadsに公開します。取り消せません」）
- 投稿の進み具合は `sns_publications.status` を5秒ごとに取り直して表示する

**タブ2「投稿管理表」**
- 1行＝1公開（媒体別）。列は次の通り:
  投稿日｜本｜号｜媒体｜状態｜リンク｜閲覧/リーチ｜いいね｜保存｜シェア｜返信｜クリック｜プロフ遷移｜保存率｜プロフ遷移率
- 各数字は `sns_insights` の最新値を使う
- 上部に集計: 期間（直近4週／今月／全期間）ごとの投稿数・合計リーチ・平均保存率と、**その期間の購読数（source_detail = instagram / threads 別）**
- 「CSVダウンロード」ボタン（UTF-8 BOM付き、Excel/Sheetsでそのまま開ける形式）

**タブ3「設定」**
- トークンの状態: 媒体ごとの有効期限と「最終更新」。トークンの値そのものは表示しない
- 「接続テスト」ボタン: `GET /me` 相当を叩いてユーザー名を表示する

デザインは既存の管理画面と同じパレット・フォントで作り、スマホでも操作できるようにする（承認と予約をスマホで済ませたいため）。

### Phase 8：流入経路の細分化
- `newsletter.js`: URLパラメータの元の値（`utm_source` の値、または `source` の値）を `shudoku_source_detail` として sessionStorage に保存し、登録時に `source_detail` として送る。`source`（大分類）の決め方は今のまま変えない
- `netlify/functions/subscribe.js`: `source_detail` を受け取り、英小文字と `_-` だけの32字以内で検証してから `subscribers.source_detail` に保存する。`source` の許可リストは変更しない
- 確認: 本番デプロイ後に、私が `?utm_source=threads` で登録テストをする（9/22 に Instagram で行った実地テストと同じ手順）

### Phase 9：ローカルでの総合確認
- `npx netlify dev` で起動する（`python3 -m http.server` では Functions が動かない）
- `.env` に `SNS_DRY_RUN=true` を入れる（`.env` は `.gitignore` に入っていることを確認）
- 次を順に確認し、結果を表にして報告する:
  1. 手動で下書きを生成できる（画像10枚・IGキャプション・Threads本文）
  2. `npx netlify functions:invoke sns-draft-weekly` で下書きが1件だけできる（2回目は作られない）
  3. 承認 → `publish_now`、または DB への直接書き込みで過去の予約（`scheduled_at` が過去の `scheduled`）を作る → `npx netlify functions:invoke sns-publish-due` で DRY RUN の公開が `published` になる（`schedule` は過去の時刻を拒否する。v1.2 #30）
  4. 承認していない下書きは予約APIが 400 を返す
  5. 同じ公開を2回呼んでも、2回目は何もしない
  6. 500字を超える Threads 本文は保存も投稿もできない
  7. `sns-insights-sync` がエラーなく終わる（DRY RUNのダミーIDはスキップ）
  8. 投稿管理表とCSVが表示・ダウンロードできる
  9. スマホ幅（375px）で下書きタブが崩れない
- 全部通ったら「push準備完了」と報告し、**私の指示を待つ**

---

## 6. 媒体ごとの文章ルール（生成プロンプトに入れる）

| | Instagram キャプション | Threads 本文 |
|---|---|---|
| 長さ | 自由（最初の2行で止める力を持たせる） | **500字以内**（目安は200〜350字） |
| リンク | 本文には書かない。「プロフィールのリンクから無料で届きます」 | 末尾に `https://syudoku.com/?utm_source=threads` |
| ハッシュタグ | 25個（既存仕様） | トピックタグ1つだけ。本文に # を並べない |
| 文体 | 週読の声（断言する・説明しすぎない・体言止め） | 同じ声で、少し会話寄り。問いかけで始めてもよい |
| 想定読者 | 読む時間がない人 | 同じ |
| 禁止 | 煽り、捏造した社会的証明、「書評」「教養」「要約」などの身構えさせる語 | 同じ |

---

## 7. 完了の定義
- [ ] Phase 1〜8 のコミットがローカルにある
- [ ] Phase 9 のチェック表が全部 OK
- [ ] 本番の環境変数がそろっている（`INTERNAL_FUNCTION_SECRET` / `ADMIN_NOTIFY_EMAIL` / `IG_USER_ID` / `THREADS_USER_ID` / `ANTHROPIC_API_KEY`）
- [ ] 私の「pushして」で本番デプロイ
- [ ] 本番テスト（11/25）: 過去の本1冊を Threads に「今すぐ投稿」→ 表示を確認 → 翌朝 `sns_insights` に行が入っている
- [ ] 運用開始（11/28 10:05）: 「本を読む本」の下書きが自動でできる → 承認・予約 → 自動で公開される

---

## 改訂 v1.1（2026-11-12、Phase 0 報告を受けて確定）
本文と食い違うときは、この節を優先する。

| # | 論点 | 決定 |
|---|---|---|
| 1 | 指示書の置き場所 | `docs/sns-auto-post-spec.md` を新規作成する。SQLは `supabase/migrations/20261119_sns_unify.sql` を新規作成する（既存の `instagram-schema.sql` は消さず、冒頭に「旧版。現行は supabase/migrations/」と1行追記） |
| 2 | トークン期限のキー名 | **既存に合わせる**: `ig_access_token_expires_at` / `threads_access_token_expires_at` |
| 3 | 内部呼び出しのURL | `process.env.URL`（Netlifyが付ける。netlify dev では localhost）を使う。`SITE_URL` は内部呼び出しに**使わない**。`URL` がなければエラーで止める |
| 4 | 配信日 | 11/21 = 本を読む本、11/28 = ツバキ文具店（microCMS の予約が正）。運用開始は 11/28 10:05 の「ツバキ文具店」 |
| 5 | ローカル検証と本番DB | DBは1つなので次の安全策を入れる。① `SNS_DRY_RUN=true` のときは、Meta APIへのPOSTに加えて**Resendのメール通知も送らない**（ログのみ）。② 作る `sns_posts` 行に `is_test=true` を付ける。③ Storage の保存先を `dryrun/` 配下にする。④ `scripts/cleanup-sns-test.js` で `is_test=true` の行と `dryrun/` の画像を消せるようにする。⑤ 管理画面の一覧は、既定で `is_test` を隠す（「テスト表示」トグルで表示）。`subscribers` には一切書かない |
| 6 | Netlify CLI | **グローバルインストール**（`npm i -g netlify-cli`）。**リポジトリには入れない**（`package.json` / `package-lock.json` / `netlify.toml` の `NPM_FLAGS` は変えない。本番ビルドへの影響をゼロにするため）。`login` と `link` は私が手で行う。Phase 9 で使う |
| 7 | DB適用のタイミング | 11/19 に固定しない。**Phase 2 の開始時**に Claude Code が「DB適用待ち」で止まり、私が Cowork の Claude に適用を頼む。本番の旧 `instagram-*` は、今もトークン未設定とタイムアウトで実質動いていないので、push までの間に壊れても影響はない |
| 8 | 重い処理 | 生成・レンダリング・再レンダリング・公開は、すべて `*-background` 関数にする（`sns-generate-background` / `sns-render-background` / `sns-publish-background`）。画面は状態をポーリングして待つ。**Phase 2 の最初に、Netlify のプランで Background Functions が使えるか確認する**。使えなければ止めて報告する（代わりに GitHub Actions の `workflow_dispatch` で動かす案に切り替える） |
| 9 | Phase 1 (c) | 補足（subtext）にも `fitText` の fontSize を使う |
| 10 | Phase 1 (d) | **書影は描かない**（Amazon画像のSNS転用は避ける。権利と法人スポンサー審査のため）。(d) は削除 |
| 11 | budoux の分割 | `scripts/lib/text-wrap.js` に、文節の配列を返す `segmentJa(text)` を追加する。既存の `escWithWbr` もそれを使う形にする（出力は変えない）。行頭禁止・行末禁止・ぶら下げは `render-carousel.js` 側の折り返しで処理する |
| 12 | IGのパーマリンク | `GET /{media_id}?fields=permalink` で取る。`/p/${mediaId}/` を組み立てる処理は消す |
| 13 | コンテナの状態確認 | IG・Threadsとも、`FINISHED` になるまで待つ（§4.3）。`container_id` を保存する |
| 14 | リダイレクトとnoindex | リダイレクトは `_redirects` に書く（`/admin-instagram` → `/admin-sns` 301）。`_headers` で `/admin-instagram*` と `/admin-sns*` に `X-Robots-Tag: noindex, nofollow` を付ける |
| 15 | その朝の本の取得 | 新しく書く。microCMS の `publishedAt` を JST の当日 00:00〜23:59 で絞る。`week-utils.js` があれば使う。環境変数は既存の `MICROCMS_API_KEY` |
| 16 | 認証の共通化 | `lib/auth.js` を使う。`admin-stats.js` は**今回は触らない**（メール側の管理画面に影響を広げないため） |
| 17 | DRY_RUN | 既存の `DRY_RUN`（メール送信用）は触らない。SNSは `SNS_DRY_RUN` だけを見る |
| 18 | CTAのハンドル | `BRAND.handle = '@syudoku_official'`（実際のアカウント） |
| 19 | 再登録のとき | `source_detail` も `source` と同じく、**新規登録のときだけ保存する**（最初の接点を残す） |
| 20 | source_detail の保存 | `stripSourceParamsFromUrl` の**前に**、sessionStorage `shudoku_source_detail` に保存する |
| 21 | モデル名 | 既定値を `claude-sonnet-5-5` にする（`ANTHROPIC_MODEL` で上書き可）。Web検索ツールの版は今のままにし、最初の本番実行でエラーが出たら報告する |
| 22 | 生成プロンプト | ペルソナの誤字「件」→「兼」。ペルソナは「週読の編集者」に変え、§6 の文章ルール（声・禁止語・想定読者）をプロンプトに入れる |

### SQLへの追加（§3 に足す）
```sql
alter table public.sns_posts add column is_test boolean not null default false;
```

---

## 改訂 v1.2（2026-11-13、Phase 2 開始時に確定）
v1.1 の表と本文より優先する。

| # | 論点 | 決定 |
|---|---|---|
| 23 | 旧 `instagram-*` 関数 | **Phase 2 では触らない**。Phase 3〜4 で `sns-*` として作り直し、**Phase 7 でまとめて消す**（旧関数・`lib/instagram-api.js`・`admin-instagram.*` を一緒に） |
| 24 | `lib/instagram-api.js` | **改名しない**。旧関数が `require` したまま残るため、改名すると Netlify の関数のバンドルが失敗してデプロイ全体が落ちる。`lib/instagram.js` を**新規ファイル**として作る |
| 25 | 全関数の `require` チェック | Phase 2〜6 は、**どのコミットの時点でも** `netlify/functions/*.js` が全部 `require` できることを、`scripts/test-sns-lib.js` で毎回確かめる |
| 26 | トークン期限のキー名（§3 本文の訂正） | §3 本文の `ig_token_expires_at` / `threads_token_expires_at` は古い。正しくは **`ig_access_token_expires_at` / `threads_access_token_expires_at`**（v1.1 #2） |
| 27 | DB適用 | 2026-11-13 に `sns_unify` として適用済み（`sns_posts` 18列（`is_test` を含む）・`sns_publications`・`sns_insights`・`sns_account_daily`・`subscribers.source_detail`。RLS 有効・ポリシーなし） |
| 28 | Threads のベースURL | `graph.threads.com`（公式ドキュメントに合わせる）を既定にする（`THREADS_GRAPH_HOST` で切り替え可）。**トークン投入後の接続テスト**（`getMe` を `.com` と `.net` の両方で実行）で確定し、通った方を既定にする。それまでは現状のまま。<br>**結論（2026-11-25、確定）**: 実トークン（@syudoku_official）で `getMe` を実行し、`graph.threads.com` と `graph.threads.net` の両方が通ることを確認。公式ドキュメントに合わせ、既定は **`graph.threads.com` で確定**（コードの既定値 `lib/threads.js` のとおり。変更なし）。`THREADS_GRAPH_HOST` での切り替えは予備として残す |
| 29 | 生成の禁止語・hook の検証・再生成 | **禁止語の一覧**は `netlify/functions/lib/sns-validate.js` の先頭の定数 `FORBIDDEN_WORDS` にまとめる（下記）。判定するときは、**本の題名・著者名・microCMS の引用（quote）に含まれる語は除外**する（題名に「教養」が入っている本でも、題名を書いただけで弾かれない）。「ベストセラー」は弾かず LLM に任せる。**hook（1枚目の見出し）は LLM が作る**。検証は、30字以内／禁止語なし／本の題名をそのまま繰り返しただけになっていない。`book_title` / `book_slug` / `issue_label` は microCMS と `week-utils` から機械的に決める。`threads_text` の末尾のリンク（`https://syudoku.com/?utm_source=threads`）は機械的に付ける。検証に失敗したら、**1回だけ**、引っかかった理由を具体的に渡して再生成する |
| 30 | Phase 4（承認・予約・自動実行）の決定 | 下の「#30 の内容」のとおり。予約時刻の初期値・止まった公開の救済の分岐・確認の文言・通知の回数・画像の保存先を決めた |
| 31 | Phase 5（トークンの自動更新）の決定 | `sns-token-refresh` を新しく作り、Instagram と Threads を毎週月曜 04:10 JST（UTC `10 19 * * 0`）に更新する。旧 `instagram-token-refresh`（月1回）は Phase 7 まで触らない。**トークンが未設定なら、何もしない（ログだけ・メールしない）**。**発行から24時間たっていないトークンは、エラーにせずスキップ**（期限から逆算した発行時刻と、保存時刻の、短いほうで判定。24時間ちょうどは更新する）。更新できたら、新しいトークンと期限を `ig_access_token_expires_at` / `threads_access_token_expires_at` に保存する。**更新に失敗したら、残り14日以下（期限切れ・期限不明を含む）のときだけメール**（15日以上は、メールしない）。`SNS_DRY_RUN=true` のときは、API も保存もしない。トークンの値は、ログ・メール・戻り値に出さない（エラー文に含まれていた場合も伏せる） |
| 32 | Phase 6（数字の自動取得）の決定 | `sns-insights-sync` を新しく作り、毎日 04:30 JST（UTC `30 19 * * *`）に Instagram・Threads の数字を取る。**対象**は status=published・公開から30日以内（30日で取得を止める）・external_id が `dryrun_` でないもの。**投稿ごと**は累計値を、取得した日（JST）を `captured_on` として `sns_insights` に `(publication_id, captured_on)` で upsert。**アカウント単位**は前日（JST 0:00〜24:00）の `since`/`until` で取り、`captured_on` は前日、`sns_account_daily` に `(platform, captured_on)` で upsert（フォロワー数は取得時点の値）。Instagram は `saved`→`saves`、列にない指標（total_interactions・follows など）は `raw.metrics` にだけ残す。Threads の clicks はアカウント単位のみ（`link_total_values`）で、`syudoku.com` を含むURLの合計を `raw.syudoku_clicks` に別に残す。**まとめて取り、失敗したら1指標ずつ取り直す**。取れなかった指標は 0 にせず null、理由は `raw.errors`。**同じ日の再実行はマージ**（null で前の値を上書きしない）。通信失敗・429・5xx は1秒待って1回だけやり直す。**同時呼び出しは3つ、20秒の期限**を超えた分は10件ずつ `sns-insights-sync-background`（internal・管理者のみ、publication_ids 1〜50件）に渡す（`callInternal` の中身は Background Functions の確認後）。トークン・IDの環境変数が未設定なら、その媒体は何もしない（ログだけ・メールしない）。**認証エラー**は、その媒体の実行を打ち切り、他の媒体は続ける。**認証エラーが2日続いたときだけ**その媒体に1通メールし（`insights_auth_error_since_<platform>` / `insights_auth_alert_sent_at_<platform>`）、2通目は7日あけてから。**メールが実際に送れたときだけ**送信時刻を記録し、成功した日に両方のキーを消す。`SNS_DRY_RUN=true` ではメールしない。確認用に `scripts/sns-insights-probe.js`（読み取りだけ・1指標ずつ ✓/✗）を置く。トークンの値は、ログ・メール・戻り値に出さない |
| 33 | Phase 7（管理画面 /admin-sns）の決定 | **読み取りの action を5つ追加**（`lib/sns-admin-read.js`。DB は書き換えない）：`list_drafts`（下書き＋公開。承認前の下書きには、承認で止まる理由 `warnings` を付ける）／`poll_status`（5秒ごとの取り直し。`warnings` なし・microCMS を呼ばない）／`list_publications`（投稿管理表）／`settings_status`（トークンの有無・期限・最終更新。**値は返さない**）／`connection_test`（`getMe`。エラー文のトークンは伏せる）。どれも管理者の認証が必要で、戻り値に **alerts（「公開済みの可能性あり」＝ failed・attempts が上限以上・external_id なし）** を入れ、画面の一番上の赤い帯にする。`include_test` は真偽値の `true` のときだけ。**投稿管理表の集計**：投稿数＝期間内に公開した公開（媒体別）の数／合計リーチ＝各公開の最新値の合計／平均保存率＝公開ごとの保存÷リーチの平均（リーチが無い・0 は除く）／Threads の syudoku.com クリック＝`sns_account_daily`（Threads）の `raw.syudoku_clicks` を日付で合計（1日も無ければ null）／購読数＝確認済みの購読者のうち `source_detail` が instagram・threads のもの（誰にも入っていなければ null＝画面は「未集計」）。期間は、直近4週＝ちょうど28日前以降、今月＝日本時間の月初 0:00 以降、全期間。**行は閲覧とリーチを別の欄**（Threads はリーチなし）、各数字に前回の取得からの増え方（+n）を付ける。止まった公開は、期間に関係なく表に出す。**画面の決まり**：Threads 本文の残り文字数は459字（リンクを除く）を基準／禁止語の警告・画像に収まらなかったスライドは、カードの上部に赤・黄の枠で出し、承認は「収まらなくても承認する」のチェック（`accept_render_warnings`）がないと押せない／hook を直したら1枚目の見出しも書き換えて画像を作り直す／状態の取り直しは、下書きタブで5秒、ほかのタブで30秒／「今すぐ投稿」は確認ダイアログ（`confirm: true`）／「公開済みの可能性あり」の解決は、確認の文言を入力するまでボタンを押せない（サーバーも完全一致を要求）／テスト用の行は「テスト表示」のトグルで出す（既定は隠す）。`?mock=1` は、サーバーに何も送らない見本表示（スクリーンショット用。形は本物と一致することをテストで確かめる）。**旧ファイルの削除**：`instagram-generate` / `-render` / `-publish` / `-history` / `-token-refresh`、`lib/instagram-api.js`、`admin-instagram.html` / `.js`、`netlify.toml` の旧スケジュールを削除。`lib/content-pipeline.js` は `fetchSource` を新しい側が使うため残す。`instagram-schema.sql` は記録として残し、`INSTAGRAM_SETUP.md` の先頭に古い旨を書いた。**`_redirects`**：`/admin-instagram` と `/admin-instagram.html` を `/admin-sns` へ 301。**`_headers`**：noindex は、ワイルドカードの対応に頼らず、`/admin-sns`・`/admin-sns.html`・`/admin-instagram`・`/admin-instagram.html` を1つずつ書く。CSP は変更なし（外部の読み込みは Google Fonts だけ）。`/admin` のリンクは `/admin-sns`（「SNS投稿管理」） |
| 34 | Phase 8（流入経路 source_detail）の決定 | `newsletter.js`：`stripSourceParamsFromUrl` の**前に**、URL の元の値（`utm_source` を優先、無ければ `source`）を、**小文字にして**、`^[a-z_-]{1,32}$` に合うときだけ sessionStorage `shudoku_source_detail` に保存し、登録時に `source_detail` として送る。決まりに合わない値は送らず、前に保存した値も消さない。あとから別の経路で来たら、新しいほうに置き換わる。`source`（大分類）の決め方・許可リスト（web / sns / referral / company / search）は変更なし。`subscribe.js`：`source_detail` を同じ決まりで検証し、合わなければ**保存しないだけで、登録は止めない**（400 にしない）。**新規の登録のときだけ** `subscribers.source_detail` に入れる（確認前の再登録・登録済みでは、`source` と同じく書き換えない）。`source_detail` がない古いリクエストも今までどおり。検証は `scripts/test-subscribe-source.js`（偽の Supabase・Resend と、ブラウザでの実ページの操作）。本番デプロイ後に、`?utm_source=threads` での実地登録テストを運営者が行う（9/22 の Instagram のテストと同じ手順） |
| 35 | 内部呼び出し callInternal の決定 | 2026-11-17 に Netlify API で、**今のプラン（Free・クレジット方式）で Background Functions が使える**（`background_functions: included: true`）ことを確認。`lib/internal.js` の `callInternal` を実装：呼べるのは `INTERNAL_FUNCTIONS` の4つ（generate / render / publish / insights）だけで、それ以外の名前（プロトタイプの名前を含む）は通信の前に例外。宛先は `process.env.URL`、無ければ `SITE_URL`（v1.1 #3 の「SITE_URL は使わない」を、運営者の指示で「URL が無いときだけ使う」に変更）＋ `/.netlify/functions/<名前>`。`X-Internal-Secret` を付けて POST し、**202 だけが成功**、それ以外はエラー。**10秒のタイムアウト**、リダイレクトは辿らない。`INTERNAL_FUNCTION_SECRET` が未設定・32字未満なら、呼ぶ前に止める。エラーの文言から秘密を伏せる（応答の本文・通信エラーの文・宛先に混ざっていても）。検証は `scripts/test-sns-internal.js` |
| 36 | 配信の案内・読点での改行・補足の大きさ（Phase 9 の指摘） | **配信時刻**：週読のメールは毎週土曜の朝**10時**（send-weekly は UTC `0 1 * * 6`）。生成プロンプトは、配信の案内に固定の文言「毎週土曜の朝、1冊だけ届く」を使わせ、時刻は原則書かせない（書くなら「朝10時」だけ）。`sns-validate.js` に `findWrongDeliveryTimes` を追加し、**配信の案内（同じ文に「届く・配信・メール・土曜・更新・ニュースレター」がある）に10時以外の時刻**（9時・9:00・午後10時・九時など。「3時間」のような長さは除く）が入っていたら不合格（スライド・hook・キャプション・Threads 本文のすべて）。再生成の理由には、誤った時刻・「朝10時」・固定の文言を具体的に渡す。人が保存するときは警告（保存はできる）、承認のときは必ず止める。**改行**：`render-carousel.js` にルール3を追加。読点（、）の直後で折れるなら、そちらを優先する（行数が増えない・幅と禁則を守る・5文字未満の行ができないときだけ）。**補足（subtext）の文字**：hook 32→40、point 30→38、cta 32→40（4px刻みで2段階。最小は8px下まで） |

#### 禁止語の一覧（#29。正本は `sns-validate.js` の `FORBIDDEN_WORDS`）
- 煽り：「絶対」「必ず読むべき」「読まないと損」「今すぐ」「限定」「人生が変わる」「衝撃」「ヤバい」「神本」「マスト」
- 社会的証明：「好評」「話題」「大人気」「売れてる」「絶賛」「殺到」
- 身構えさせる語：「書評」「教養」「要約」

#### #30 の内容（Phase 4：承認・予約・自動実行）
**予約時刻の初期値**（JST。画面で変更できる前提）
- 12:00 より前 → 当日 12:00
- 12:00〜21:00 → 次の15分の枠（例：14:07 → 14:15。14:15:00 ちょうどなら 14:30）
- 21:00 以降 → 翌日 12:00（夜遅くの投稿は見られにくいため）
- `scheduled_at` は、`+09:00` などのオフセットつきの ISO で受け取る。オフセットが無いものは拒否する。**過去の時刻は `publish_now` 以外では拒否**する

**承認・修正のルール**
- 承認済みの下書きを直したら、`draft` に戻し、`scheduled` の公開だけを取り消す（`published` はそのまま）。公開が1つでも `publishing` のときは、`update_draft` そのものを 409 で拒否する
- 禁止語は、保存時は警告、**承認時に必ず検証**する。画像に収まらなかったスライドは、`accept_render_warnings: true` が無ければ承認を拒否する
- 承認していない下書きは、予約も今すぐ投稿も、サーバー側で必ず拒否する（`sns-admin` → `sns-publish-due`（承認済みのものだけ起動）→ `publishOne` の3段）
- 画像の保存先は、作り直しのたびにバージョンの階層を分ける。古い階層を消すのは、その下書きに `scheduled` / `publishing` の公開が無いときだけ

**止まったままの `publishing` の救済**（20分以上たったものを、再投稿せずに分ける）
| 状態 | 動き |
|---|---|
| `external_id` あり | 公開は済んでいる。`failed` にして、リンクの取得だけをやり直す（自動の再試行） |
| `container_id` も `external_id` も無い | 公開の前に止まった。`failed`（`attempts` はそのまま）にして、自動の再試行 |
| `container_id` あり・`external_id` 無し | **コンテナの状態を API で読む**（Instagram は `status_code`、Threads は `status`。dryrun_ のIDは読まず FINISHED 扱い） |
| 　FINISHED（未公開） | 同じ `container_id` で、自動の再試行（`attempts` はそのまま） |
| 　PUBLISHED（公開された） | 再投稿しない。`attempts` を上限（3）にして、「公開済み。resolve_as_published で閉じてください」と記録し、メールで知らせる |
| 　ERROR / EXPIRED | `container_id` を消して、自動の再試行 |
| 　IN_PROGRESS | まだ処理中。何もしない（次の実行で、もう一度見る） |
| 　読めない（通信エラー・トークン） | 手動に回す：`attempts` を上限にして「公開済みの可能性あり。手動で確認」と記録し、メールで知らせる |

**「公開済みの可能性あり」（`failed`・`attempts` が上限）の解決**（確認の文言を、リクエストに完全一致で入れさせる）
- `force_republish`（再実行）：`confirm_text` = 「**公開されていないことを、InstagramまたはThreadsで確認しました**」。`platform` が行と一致し、`external_id` が無く、承認済みの下書きであること。`force` は、内部呼び出しだけで公開の本体に渡る（管理者が `sns-publish-background` に直接 `force` を指定しても通らない）
- `resolve_as_published`（再投稿せずに閉じる）：`confirm_text` = 「**公開されていることを確認しました**」。`permalink` は、`https` の `instagram.com`（Instagram）か `threads.com` / `threads.net`（Threads）のものだけ受け付ける
- `unapprove`（承認の取り消し）も入れる（公開中があれば拒否）

**通知の回数**（失敗メール）
- 1回目の失敗（「再試行します」）・最後の失敗（「再試行しません」）・「公開済みの可能性あり」のときだけ。2回目は送らない。人が `force_republish` で再実行したときは、毎回送る（記録）
