-- Live Chat rooms (global lounge + per-book rooms) with RLS, spam rate-limit, and admin moderation.

create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  room_id text not null default 'global',
  user_id uuid not null,
  author_name text not null,
  avatar_url text not null default '',
  content text not null,
  reply_to_id uuid references chat_messages(id) on delete set null,
  reply_to_author text not null default '',
  reply_to_snippet text not null default '',
  book_ref_id text not null default '',
  book_ref_title text not null default '',
  book_ref_chapter integer,
  is_pinned boolean not null default false,
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  constraint chat_messages_room_length check (char_length(room_id) between 1 and 120),
  constraint chat_messages_author_length check (char_length(author_name) between 1 and 60),
  constraint chat_messages_content_length check (char_length(trim(content)) between 1 and 400),
  constraint chat_messages_avatar_url check (
    avatar_url = '' or (char_length(avatar_url) <= 1000 and avatar_url ~ '^https://')
  ),
  constraint chat_messages_reply_snippet check (char_length(reply_to_snippet) <= 140),
  constraint chat_messages_book_ref_length check (
    char_length(book_ref_id) <= 100 and char_length(book_ref_title) <= 160
  )
);

create index if not exists idx_chat_messages_room_created
  on chat_messages (room_id, created_at desc);

create index if not exists idx_chat_messages_room_pinned
  on chat_messages (room_id, is_pinned, created_at desc)
  where is_pinned = true;

create table if not exists chat_bans (
  user_id uuid primary key,
  email text not null default '',
  reason text not null default '',
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

-- Server-side anti-spam trigger: max 1 message per 2s per user, reject banned users, keep room bounded.
create or replace function enforce_chat_message_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_count integer;
  active_ban boolean;
begin
  select exists(
    select 1 from chat_bans
    where user_id = new.user_id
      and (expires_at is null or expires_at > now())
  ) into active_ban;

  if active_ban then
    raise exception 'Tài khoản của bạn đang bị tạm khóa nhắn tin.' using errcode = '42501';
  end if;

  select count(*) into recent_count
  from chat_messages
  where user_id = new.user_id
    and created_at > now() - interval '2 seconds';

  if recent_count > 0 then
    raise exception 'Bạn nhắn quá nhanh, vui lòng chờ 2 giây.' using errcode = 'P0001';
  end if;

  -- Trim oldest unpinned messages if room exceeds 600 rows (keeps free-tier DB tiny).
  delete from chat_messages
  where id in (
    select id from chat_messages
    where room_id = new.room_id and is_pinned = false
    order by created_at desc
    offset 600
  );

  return new;
end;
$$;

drop trigger if exists trg_enforce_chat_message_rules on chat_messages;
create trigger trg_enforce_chat_message_rules
  before insert on chat_messages
  for each row execute function enforce_chat_message_rules();

alter table chat_messages enable row level security;
alter table chat_bans enable row level security;

-- Everyone (including guests) can read room messages.
drop policy if exists chat_messages_select on chat_messages;
create policy chat_messages_select on chat_messages for select
  to anon, authenticated
  using (true);

-- Only authenticated Google users can post as themselves; admin/pin flags cannot be forged by client.
drop policy if exists chat_messages_insert on chat_messages;
create policy chat_messages_insert on chat_messages for insert
  to authenticated
  with check (
    (select auth.uid()) = user_id
    and is_pinned = false
    and is_admin = false
    and char_length(trim(content)) between 1 and 400
    and char_length(author_name) between 1 and 60
  );

-- Users can delete their own messages.
drop policy if exists chat_messages_delete_own on chat_messages;
create policy chat_messages_delete_own on chat_messages for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- Bans table is readable/writable only by service_role (admin Worker).
revoke all on chat_bans from anon, authenticated;
grant all on chat_bans to service_role;

-- Enable Supabase Realtime replication for chat_messages (FULL replica identity so filtered DELETE events carry room_id).
alter table public.chat_messages replica identity full;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_messages'
  ) then
    alter publication supabase_realtime add table public.chat_messages;
  end if;
end $$;
