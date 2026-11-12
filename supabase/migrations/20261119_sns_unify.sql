-- ============================================================
-- 週読 SNS自動投稿（Instagram＋Threads）— Supabase マイグレーション
-- 指示書: docs/sns-auto-post-spec.md（v1.1）§3 ＋ 改訂 v1.1 の #5
-- 対象プロジェクト: syudoku (project ID: gpmdnzcrklolwczoxybb)
--
-- 適用: Cowork 側の Claude が、Supabaseダッシュボード > SQL Editor（または接続）で
--       1回だけ実行する。Claude Code は実行しない（記録用）。
--       instagram_posts のリネームは繰り返し実行できないため、再実行しないこと。
--
-- 前提（2026-11-11 時点）: instagram_posts は0行、app_settings は0行。
-- RLS は有効のまま・ポリシーは追加しない（service role からのみ読み書きする方針を維持）。
-- ============================================================

begin;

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
  add column is_test boolean not null default false,   -- SNS_DRY_RUN で作った検証用の行（v1.1 #5）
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

-- RLS：有効にするだけ（ポリシーは追加しない）。sns_posts は、リネーム前から有効
alter table public.sns_publications  enable row level security;
alter table public.sns_insights      enable row level security;
alter table public.sns_account_daily enable row level security;

-- 5) 流入経路の細分化（source は今まで通り sns。詳細を別列に）
alter table public.subscribers add column source_detail text;

commit;

-- ------------------------------------------------------------
-- app_settings に入れるキー（値は運営者が Supabase の画面で直接入れる。コードやログには出さない）
--   ig_access_token / ig_access_token_expires_at
--   threads_access_token / threads_access_token_expires_at
--   （キー名は既存コードに合わせる。指示書 v1.1 #2）
-- ------------------------------------------------------------
