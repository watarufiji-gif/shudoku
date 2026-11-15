-- ============================================================
-- 週読 SNS自動投稿 — Phase 3 用マイグレーション（記録用）
-- 適用: 2026-11-13、Supabase migration 名 sns_generation_state（Cowork 側の Claude が適用済み）
-- Claude Code は実行しない。内容は適用したものと同じ。
--
--  gen_status      … 下書きの生成状態（generating = 生成中 / ready = 完了 / failed = 失敗）。
--                    sns_posts.status（draft / approved / archived）とは別に持つ
--  gen_error       … 生成に失敗したときの理由
--  render_warnings … 画像のレンダリング警告（最小サイズでも収まらなかったスライドなど。Phase 7 で管理画面に出す）
--  sns_posts_weekly_auto_book_uniq … 同じ本の weekly_auto の下書きを、DB側で二重に作らせない
-- ============================================================

alter table public.sns_posts
  add column gen_status text not null default 'ready' check (gen_status in ('generating','ready','failed')),
  add column gen_error text,
  add column render_warnings jsonb not null default '[]'::jsonb;

create unique index sns_posts_weekly_auto_book_uniq
  on public.sns_posts (book_slug)
  where origin = 'weekly_auto' and status <> 'archived' and not is_test;
