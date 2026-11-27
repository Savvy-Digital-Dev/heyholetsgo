begin;

create table public.video_instructions (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  task_id uuid unique references public.tasks(id) on delete cascade,
  state text not null default 'uploading' check (state in ('uploading','processing','ready','failed')),
  duration_seconds integer check (duration_seconds > 0),
  created_at timestamptz not null default now()
);

create table public.video_instruction_progress (
  video_id uuid primary key references public.video_instructions(id) on delete cascade,
  opened_at timestamptz not null default now(),
  last_second integer not null default 0,
  watched int4multirange not null default '{}',
  watched_seconds integer not null default 0
);

alter table public.video_instructions enable row level security;
alter table public.video_instruction_progress enable row level security;
revoke all on public.video_instructions, public.video_instruction_progress from public, anon, authenticated;
grant select on public.video_instructions, public.video_instruction_progress to authenticated;
grant select, update, delete on public.video_instructions to service_role;
grant insert (recipient_id) on public.video_instructions to authenticated;

create policy video_read on public.video_instructions for select to authenticated
using (public.current_user_is_active() and (
  (task_id is null and created_by = auth.uid() and public.can_manage_user(recipient_id))
  or (task_id is not null and (recipient_id = auth.uid() or public.can_manage_user(recipient_id))
      and exists (select 1 from public.tasks t where t.id = task_id and t.owner_id = recipient_id))
));

create policy video_start on public.video_instructions for insert to authenticated
with check (public.current_user_is_active() and created_by = auth.uid()
  and recipient_id <> auth.uid() and public.can_manage_user(recipient_id)
  and exists (select 1 from public.profiles p where p.id = recipient_id and p.status = 'active'));

create policy video_progress_read on public.video_instruction_progress for select to authenticated
using (exists (select 1 from public.video_instructions v where v.id = video_id and v.task_id is not null));

create function public.assign_task_with_video(p_video uuid, p_client_id text, p_title text,
  p_effort integer, p_date date, p_deadline timestamptz)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v public.video_instructions; new_task uuid;
begin
  select * into v from public.video_instructions where id = p_video for update;
  if not found or not public.current_user_is_active() or v.created_by is distinct from auth.uid()
     or not public.can_manage_user(v.recipient_id) or v.recipient_id = auth.uid()
     or not exists (select 1 from public.profiles p where p.id = v.recipient_id and p.status = 'active')
     or v.state <> 'ready' then
    raise exception 'Video unavailable for assignment' using errcode = '42501';
  end if;
  if v.task_id is not null then return v.task_id; end if;
  if nullif(btrim(p_title), '') is null then raise exception 'Task title is required'; end if;
  insert into public.tasks (client_id, title, owner_id, created_by, assigned_by, effort, task_date, deadline_at, source)
  values (p_client_id, p_title, v.recipient_id, auth.uid(), auth.uid(), p_effort, p_date, p_deadline, 'assigned')
  returning id into new_task;
  update public.video_instructions set task_id = new_task where id = p_video;
  return new_task;
end;
$$;

create function public.save_video_instruction_progress(p_video uuid, p_last integer, p_seconds integer[])
returns void language plpgsql security definer set search_path = '' as $$
declare v public.video_instructions; coverage int4multirange;
begin
  select * into v from public.video_instructions where id = p_video;
  if not found or not public.current_user_is_active() or v.recipient_id is distinct from auth.uid()
     or v.state <> 'ready' or v.task_id is null
     or not exists (select 1 from public.tasks t where t.id = v.task_id and t.owner_id = auth.uid()) then
    raise exception 'Video unavailable for progress' using errcode = '42501';
  end if;
  if coalesce(cardinality(p_seconds), 0) > 120 then raise exception 'Progress batch too large'; end if;
  select coalesce(range_agg(int4range(s, s + 1)), '{}'::int4multirange) into coverage
  from unnest(p_seconds) s where s >= 0 and s < v.duration_seconds;
  insert into public.video_instruction_progress (video_id, last_second, watched)
  values (v.id, greatest(0, least(coalesce(p_last, 0), v.duration_seconds - 1)), coverage)
  on conflict (video_id) do update set last_second = excluded.last_second,
    watched = public.video_instruction_progress.watched + excluded.watched;
  update public.video_instruction_progress p set watched_seconds =
    coalesce((select sum(upper(r) - lower(r)) from unnest(p.watched) r), 0)
  where p.video_id = v.id;
end;
$$;

revoke all on function public.assign_task_with_video(uuid,text,text,integer,date,timestamptz) from public;
revoke all on function public.save_video_instruction_progress(uuid,integer,integer[]) from public;
grant execute on function public.assign_task_with_video(uuid,text,text,integer,date,timestamptz) to authenticated;
grant execute on function public.save_video_instruction_progress(uuid,integer,integer[]) to authenticated;
commit;
