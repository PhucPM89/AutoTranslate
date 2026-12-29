-- Security hardening for Live Chat:
-- 1. Force server-side created_at, author_name, avatar_url from auth.users (prevents rate-limit bypass & spoofing).
-- 2. Enforce strict room_id format + global row cap (prevents arbitrary-room DB-fill DoS).
-- 3. Multi-window rate limit (1/2s, 8/60s, anti-duplicate 30s) + newline flood limit.
-- 4. Server-verify reply_to_id belongs to same room and derive snippet from real parent row.
-- 5. Lock avatar_url to trusted Google avatar origins (prevents tracking pixels).

create index if not exists idx_chat_messages_user_created
  on chat_messages (user_id, created_at desc);

alter table chat_messages
  drop constraint if exists chat_messages_room_format,
  drop constraint if exists chat_messages_book_chapter_range,
  drop constraint if exists chat_messages_avatar_url;

alter table chat_messages
  add constraint chat_messages_room_format check (
    room_id = 'global' or room_id ~ '^book:[a-zA-Z0-9_-]{1,80}$'
  ) not valid,
  add constraint chat_messages_book_chapter_range check (
    book_ref_chapter is null or book_ref_chapter between 1 and 100000
  ) not valid,
  add constraint chat_messages_avatar_url check (
    avatar_url = '' or (
      char_length(avatar_url) <= 500
      and avatar_url ~ '^https://([a-z0-9-]+\.)?googleusercontent\.com/'
    )
  ) not valid;

create or replace function enforce_chat_message_rules()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  is_service boolean := (
    coalesce(current_setting('role', true), '') = 'service_role'
    or coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role'
    or coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role', '') = 'service_role'
  );
  recent_2s integer;
  recent_60s integer;
  dup_30s integer;
  active_ban boolean;
  auth_row record;
  parent_row record;
  clean_content text;
  newline_count integer;
begin
  -- Always force server timestamp so clients can never backdate/future-date messages.
  new.created_at := now();

  -- Strip dangerous ASCII control chars and normalize whitespace.
  clean_content := regexp_replace(coalesce(new.content, ''), E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g');
  clean_content := btrim(clean_content);
  if char_length(clean_content) < 1 or char_length(clean_content) > 400 then
    raise exception 'Nội dung tin nhắn phải từ 1 đến 400 ký tự.' using errcode = '22023';
  end if;

  -- Prevent vertical screen-blanking spam with excessive newlines (max 4 for readers, 10 for admin).
  newline_count := char_length(clean_content) - char_length(replace(clean_content, E'\n', ''));
  if (not is_service and newline_count > 4) or (is_service and newline_count > 10) then
    raise exception 'Tin nhắn chứa quá nhiều dấu xuống dòng.' using errcode = '22023';
  end if;
  new.content := clean_content;

  -- For authenticated readers (non-service-role), enforce strict server-side identity & anti-flood.
  if not is_service then
    new.is_admin := false;
    new.is_pinned := false;

    select exists(
      select 1 from public.chat_bans
      where user_id = new.user_id
        and (expires_at is null or expires_at > now())
    ) into active_ban;

    if active_ban then
      raise exception 'Tài khoản của bạn đang bị tạm khóa nhắn tin.' using errcode = '42501';
    end if;

    -- Derive real identity directly from auth.users so clients cannot spoof author_name or avatar_url.
    select
      email,
      raw_user_meta_data->>'full_name' as meta_full_name,
      raw_user_meta_data->>'name' as meta_name,
      coalesce(raw_user_meta_data->>'avatar_url', raw_user_meta_data->>'picture', '') as meta_avatar
    into auth_row
    from auth.users
    where id = new.user_id;

    if not found or coalesce(auth_row.email, '') = '' then
      raise exception 'Tài khoản không hợp lệ hoặc chưa đăng nhập Google.' using errcode = '42501';
    end if;

    new.author_name := left(
      coalesce(
        nullif(btrim(auth_row.meta_full_name), ''),
        nullif(btrim(auth_row.meta_name), ''),
        split_part(auth_row.email, '@', 1),
        'Độc giả'
      ),
      60
    );

    if auth_row.meta_avatar ~ '^https://([a-z0-9-]+\.)?googleusercontent\.com/' then
      new.avatar_url := left(auth_row.meta_avatar, 500);
    else
      new.avatar_url := '';
    end if;

    -- 1. Cooldown: max 1 message per 2 seconds.
    select count(*) into recent_2s
    from public.chat_messages
    where user_id = new.user_id
      and created_at > now() - interval '2 seconds';

    if recent_2s > 0 then
      raise exception 'Bạn nhắn quá nhanh, vui lòng chờ 2 giây.' using errcode = 'P0001';
    end if;

    -- 2. Sliding burst limit: max 8 messages per 60 seconds.
    select count(*) into recent_60s
    from public.chat_messages
    where user_id = new.user_id
      and created_at > now() - interval '60 seconds';

    if recent_60s >= 8 then
      raise exception 'Bạn đang gửi quá nhiều tin nhắn. Vui lòng chờ một lát.' using errcode = 'P0001';
    end if;

    -- 3. Duplicate spam protection: block identical content within 30 seconds.
    select count(*) into dup_30s
    from public.chat_messages
    where user_id = new.user_id
      and created_at > now() - interval '30 seconds'
      and lower(content) = lower(new.content);

    if dup_30s > 0 then
      raise exception 'Vui lòng không gửi lặp lại cùng một nội dung.' using errcode = 'P0001';
    end if;
  end if;

  -- Server-verify reply_to_id belongs to the same room and derive real snippet from parent.
  if new.reply_to_id is not null then
    select author_name, left(content, 120) as snippet
    into parent_row
    from public.chat_messages
    where id = new.reply_to_id
      and room_id = new.room_id;

    if found then
      new.reply_to_author := parent_row.author_name;
      new.reply_to_snippet := parent_row.snippet;
    else
      new.reply_to_id := null;
      new.reply_to_author := '';
      new.reply_to_snippet := '';
    end if;
  else
    new.reply_to_author := '';
    new.reply_to_snippet := '';
  end if;

  -- Bound per-room unpinned history to 500 rows.
  delete from public.chat_messages
  where id in (
    select id from public.chat_messages
    where room_id = new.room_id and is_pinned = false
    order by created_at desc
    offset 500
  );

  -- Global table cap: keep at most 4,000 unpinned rows across all rooms combined (prevents DB-fill DoS).
  delete from public.chat_messages
  where id in (
    select id from public.chat_messages
    where is_pinned = false
    order by created_at desc
    offset 4000
  );

  return new;
end;
$$;

-- Tighten INSERT RLS policy to also check room_id format explicitly.
drop policy if exists chat_messages_insert on chat_messages;
create policy chat_messages_insert on chat_messages for insert
  to authenticated
  with check (
    (select auth.uid()) = user_id
    and is_pinned = false
    and is_admin = false
    and (room_id = 'global' or room_id ~ '^book:[a-zA-Z0-9_-]{1,80}$')
    and char_length(trim(content)) between 1 and 400
  );

-- Explicitly ensure authenticated/anon cannot UPDATE chat_messages.
drop policy if exists chat_messages_update on chat_messages;
revoke update on public.chat_messages from anon, authenticated;
