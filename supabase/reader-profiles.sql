-- Run after reader-setup.sql on the dedicated Sustain project.
-- Keep the hook private. Only verified readers get a persistent profile.
begin;
set local lock_timeout = '3s';
create schema if not exists sustain_private;
revoke all on schema sustain_private from public, anon, authenticated;

create or replace function sustain_private.init_reader_profile()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if new.email_confirmed_at is not null and nullif(new.email, '') is not null
      and new.deleted_at is null then
    insert into public.sustain_reader_preferences (user_id, preferences, updated_at)
    values (new.id, '{"topics":[],"regions":[],"sort":"impact","openBriefing":false}'::jsonb,
            floor(extract(epoch from statement_timestamp()) * 1000)::bigint)
    on conflict (user_id) do nothing;
  end if;
  return new;
exception when others then
  -- A storage outage must not break Auth. The authenticated reader API retries.
  raise warning 'Sustain profile creation deferred (SQLSTATE %)', sqlstate;
  return new;
end;
$$;
revoke all on function sustain_private.init_reader_profile() from public, anon, authenticated;

create or replace trigger sustain_confirm_reader
after insert or update of email_confirmed_at on auth.users
for each row execute function sustain_private.init_reader_profile();

-- Never replace a reader's selections, including a preference save racing this insert.
insert into public.sustain_reader_preferences (user_id, preferences, updated_at)
select id, '{"topics":[],"regions":[],"sort":"impact","openBriefing":false}'::jsonb,
       floor(extract(epoch from statement_timestamp()) * 1000)::bigint
from auth.users
where email_confirmed_at is not null and nullif(email, '') is not null and deleted_at is null
on conflict (user_id) do nothing;
commit;
