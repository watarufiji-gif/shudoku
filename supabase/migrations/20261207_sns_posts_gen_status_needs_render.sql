-- ============================================================
-- 週読 SNS自動投稿 — gen_status に 'needs_render' を追加（記録用）
-- 適用: 2026-12-07、Supabase migration 名 sns_posts_gen_status_needs_render（version 20261207035521。Cowork 側の Claude が適用済み）
-- Claude Code は実行しない。内容は、適用済みの本番の制約（pg_get_constraintdef で確認）と同じ。
--
--  needs_render … Cowork の Claude が文章を sns_posts に直接書いた直後の状態（画像はまだ無い）。
--                 sns-publish-due（15分ごと）が拾い、検証 → generating → 画像10枚 → ready にする。
--                 詳細は docs/sns-draft-contract.md。
--  gen_status の値: generating / ready / failed / needs_render
-- ============================================================

alter table public.sns_posts drop constraint sns_posts_gen_status_check;
alter table public.sns_posts
  add constraint sns_posts_gen_status_check
  check (gen_status in ('generating','ready','failed','needs_render'));
