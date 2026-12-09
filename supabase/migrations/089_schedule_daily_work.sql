begin;
create schema if not exists schedule_work;
revoke all on schema schedule_work from public, anon, authenticated;

-- One package per activity. Each daily instalment keeps its index across rollovers.
create table if not exists schedule_work.packages (
 activity uuid primary key references public.schedule_activities(id) on delete cascade,
 project uuid not null references public.projects(id) on delete cascade,
 original_start date not null, original_finish date not null,
 first_day date not null, days integer not null check(days > 0),
 opening_pct numeric not null, opening_actual date
);
create table if not exists schedule_work.entries (
 task uuid primary key references public.tasks(id) on delete cascade,
 activity uuid not null references schedule_work.packages(activity) on delete cascade,
 slot integer not null, extra_days integer not null default 0 check(extra_days >= 0),
 root boolean not null, reason text, adopted boolean not null default false
);
alter table schedule_work.entries add column if not exists adopted boolean not null default false;
create unique index if not exists schedule_work_root on schedule_work.entries(activity,slot) where root;
create index if not exists schedule_work_by_slot on schedule_work.entries(activity,slot);
create index if not exists tasks_roll_parent on public.tasks(rolled_from) where rolled_from is not null;
create table if not exists schedule_work.approvals (
 id bigint generated always as identity primary key, project uuid not null references public.projects(id) on delete cascade,
 approved_by uuid not null, approved_at timestamptz not null default now(), note text not null, forecast jsonb not null
);
create index if not exists schedule_approval_project on schedule_work.approvals(project,id desc);
revoke all on all tables in schema schedule_work from public, anon, authenticated;

create or replace function schedule_work.authorize(p uuid, managers boolean default false) returns void
language plpgsql stable set search_path='' as $$
begin
 if auth.uid() is null or not coalesce(public.is_member(p),false) or
    not coalesce(public.my_role()::text = any(case when managers then array['founder','pm'] else array['founder','pm','supervisor'] end),false)
 then raise exception 'Project permission required' using errcode='42501'; end if;
end $$;

-- Forward and backward passes over the existing finish-to-start graph. A gap
-- between planned activities absorbs slip. Signed lag follows the existing CPM.
create or replace function schedule_work.forecast(p uuid) returns jsonb
language plpgsql stable set search_path='' as $$
declare
 result jsonb := '{}'; visit uuid[] := '{}'; row record; n int; before_count int; idx int;
 start_day date; end_day date; predecessor_finish date; project_finish date; latest_end date;
begin
 select count(*) into n from public.schedule_activities where project_id=p;
 while cardinality(visit)<n loop
  before_count:=cardinality(visit);
  for row in
   select a.id,a.name,a.code,a.phase,a.planned_start,a.planned_end,a.actual_start,a.actual_end,a.pct_complete,
     k.activity,k.original_start,k.original_finish,k.first_day,k.days,
     coalesce(x.slip,0) slip,x.reason,x.team,x.remaining,case when a.planned_qty>0 then coalesce(a.qty_unit,'units') else 'day' end unit
   from public.schedule_activities a left join schedule_work.packages k on k.activity=a.id
   left join lateral (
    select max(e.extra_days) slip,
      greatest(0,coalesce(sum(t.target_qty) filter(where e.root),0)
        -coalesce(sum(case when t.status='done' then t.target_qty when t.status='partial' then t.done_qty else 0 end),0)) remaining,
      (array_agg(coalesce(e.reason,t.not_done_reason) order by t.planned_date desc,t.created_at desc)
       filter(where coalesce(e.reason,t.not_done_reason) is not null))[1] reason,
      string_agg(distinct coalesce(pr.full_name,t.trade),', ') team
    from schedule_work.entries e join public.tasks t on t.id=e.task
    left join public.profiles pr on pr.id=t.assigned_to where e.activity=a.id
   ) x on true
   where a.project_id=p and not a.id=any(visit)
    and not exists (select 1 from public.activity_dependencies d where d.successor_id=a.id and not d.predecessor_id=any(visit))
   order by a.sort_order,a.id
  loop
   select max((result->(d.predecessor_id::text)->>'finish')::date+1+d.lag_days)
    into predecessor_finish from public.activity_dependencies d where d.successor_id=row.id;
   start_day:=coalesce(row.actual_start,greatest(row.planned_start,predecessor_finish));
   end_day:=coalesce(row.actual_end,greatest(row.planned_end,
       greatest(row.planned_start,predecessor_finish)+(row.planned_end-row.planned_start),
       greatest(row.first_day,predecessor_finish)+row.days-1) + row.slip);
   end_day:=greatest(start_day,end_day);
   result:=result||jsonb_build_object(row.id,jsonb_build_object(
    'id',row.id,'name',row.name,'code',row.code,'phase',row.phase,'start',start_day,'finish',end_day,
    'work_start',greatest(row.first_day,predecessor_finish),'baseline_start',coalesce(row.original_start,row.planned_start),
    'baseline_finish',coalesce(row.original_finish,row.planned_end),'progress',row.pct_complete,
    'tracked',row.activity is not null,'reason',row.reason,'team',row.team,'local_delay',row.slip,'remaining_qty',row.remaining,'unit',row.unit));
   visit:=array_append(visit,row.id);
   project_finish:=greatest(project_finish,end_day);
  end loop;
  if before_count=cardinality(visit) then raise exception 'Resolve the cycle or cross-project dependency in the schedule.'; end if;
 end loop;
 if n>0 then
  for idx in reverse n..1 loop
   select least(project_finish,min((result->(d.successor_id::text)->>'late_start')::date-1-d.lag_days))
    into latest_end from public.activity_dependencies d where d.predecessor_id=visit[idx];
   start_day:=(result->(visit[idx]::text)->>'start')::date;
   end_day:=(result->(visit[idx]::text)->>'finish')::date;
   result:=jsonb_set(result,array[visit[idx]::text],result->(visit[idx]::text)||jsonb_build_object(
     'late_start',latest_end-(end_day-start_day),'float_days',greatest(0,latest_end-end_day)));
  end loop;
 end if;
 return result;
end $$;

create or replace function schedule_work.align_days(p uuid) returns void
language plpgsql set search_path='' as $$
declare f jsonb:=schedule_work.forecast(p);
begin
 with slots as (
  select e.activity,e.slot,max(e.extra_days) as slip from schedule_work.entries e
  join schedule_work.packages k on k.activity=e.activity where k.project=p group by e.activity,e.slot
 ), dates as (
  select activity,slot,(f->(activity::text)->>'work_start')::date+slot+
    max(slip) over(partition by activity order by slot) as work_date from slots
 )
 update public.tasks t set planned_date=d.work_date,updated_at=now()
 from schedule_work.entries e join dates d using(activity,slot)
 where t.id=e.task and t.status='pending' and t.planned_date<>d.work_date
 and not exists(select 1 from public.tasks c where c.rolled_from=t.id);
end $$;

create or replace function public.schedule_work_report(p_project uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare latest jsonb; f jsonb;
begin
 if auth.uid() is null or not coalesce(public.is_member(p_project),false) then raise exception 'Project access required' using errcode='42501'; end if;
 f:=schedule_work.forecast(p_project);
 select jsonb_build_object('at',approved_at,'note',note,'dates',forecast) into latest
 from schedule_work.approvals where project=p_project order by id desc limit 1;
 return jsonb_build_object('activities',f,'approved',latest,'history',coalesce((
  select jsonb_agg(jsonb_build_object('at',h.approved_at,'note',h.note,'by',pr.full_name,
    'finish',(select max(v->>'finish') from jsonb_each(h.forecast) as x(k,v))) order by h.id desc)
  from schedule_work.approvals h left join public.profiles pr on pr.id=h.approved_by where h.project=p_project
 ),'[]'::jsonb));
end $$;

create or replace function public.publish_schedule_work(p_project uuid) returns integer
language plpgsql security definer set search_path='' as $$
declare a record; made int:=0; days int; first_day date; total numeric; f jsonb;
begin
 perform schedule_work.authorize(p_project,true);
 perform pg_advisory_xact_lock(hashtextextended(p_project::text,89));
 for a in select s.* from public.schedule_activities s where s.project_id=p_project
   and not exists(select 1 from schedule_work.packages k where k.activity=s.id) order by s.sort_order,s.id for update loop
  first_day:=case when a.pct_complete>0 then greatest(a.planned_start,(now() at time zone 'Asia/Kolkata')::date) else a.planned_start end;
  days:=greatest(1,a.planned_end-first_day+1);
  insert into schedule_work.packages values(a.id,p_project,a.planned_start,a.planned_end,first_day,days,a.pct_complete,a.actual_start);
  if a.pct_complete>=100 then continue; end if;
  total:=round(a.planned_qty*(100-a.pct_complete)/100,2);
  with created as (
   insert into public.tasks(project_id,activity_id,title,planned_date,target_qty,qty_unit,created_by)
   select p_project,a.id,a.code||' · '||a.name,first_day+idx,
    case when total>0 then round(total*(idx+1)/days,2)-round(total*idx/days,2) else 1 end,
    case when total>0 then a.qty_unit else 'day' end,auth.uid()
   from generate_series(0,days-1) idx returning id,planned_date
  )
  insert into schedule_work.entries(task,activity,slot,root) select id,a.id,planned_date-first_day,true from created;
  made:=made+days;
 end loop;
 perform schedule_work.align_days(p_project);
 if not exists(select 1 from schedule_work.approvals where project=p_project) then
  f:=schedule_work.forecast(p_project);
  if f<>'{}' then insert into schedule_work.approvals(project,approved_by,note,forecast) values(p_project,auth.uid(),'Programme published',f); end if;
 end if;
 return made;
end $$;

-- Preserve reported quantities on the original day. The new row is the remainder.
create or replace function schedule_work.carry(t public.tasks, destination date, why text, f jsonb) returns boolean
language plpgsql set search_path='' as $$
declare child uuid; entry schedule_work.entries; offset_days int;
begin
 if destination is null or destination<=t.planned_date then raise exception 'Choose a later work date.'; end if;
 if t.status='done' or exists(select 1 from public.tasks where rolled_from=t.id) then return false; end if;
 select * into entry from schedule_work.entries where task=t.id;
 insert into public.tasks(project_id,activity_id,title,trade,work_area,planned_date,target_qty,qty_unit,rolled_from,priority,assigned_to,visit_id,created_by)
 values(t.project_id,t.activity_id,t.title,t.trade,t.work_area,destination,
  case when t.status='partial' then greatest(coalesce(t.target_qty,0)-coalesce(t.done_qty,0),0) else t.target_qty end,
  t.qty_unit,t.id,t.priority,t.assigned_to,t.visit_id,auth.uid()) returning id into child;
 if entry.task is not null then
  offset_days:=greatest(0,destination-(f->(entry.activity::text)->>'work_start')::date-entry.slot);
  insert into schedule_work.entries(task,activity,slot,extra_days,root,reason)
  values(child,entry.activity,entry.slot,offset_days,false,coalesce(nullif(trim(why),''),t.not_done_reason,'Daily rollover'));
 end if;
 return true;
end $$;

create or replace function public.rollover_tasks(p_project uuid,p_date date default current_date)
returns integer language plpgsql security definer set search_path='' as $$
declare t public.tasks; f jsonb; n int:=0;
begin
 perform schedule_work.authorize(p_project);
 perform pg_advisory_xact_lock(hashtextextended(p_project::text,89));
 f:=schedule_work.forecast(p_project);
 for t in select * from public.tasks where project_id=p_project and planned_date=p_date and status<>'done' order by id for update loop
  if schedule_work.carry(t,p_date+1,null,f) then n:=n+1; end if;
 end loop;
 if n>0 then perform schedule_work.align_days(p_project); end if;
 return n;
end $$;

create or replace function public.move_schedule_task(p_project uuid,p_task uuid,p_date date,p_reason text) returns void
language plpgsql security definer set search_path='' as $$
declare t public.tasks;
begin
 perform schedule_work.authorize(p_project);
 if nullif(trim(p_reason),'') is null then raise exception 'Enter the reason for moving the task.'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_project::text,89));
 select * into strict t from public.tasks where id=p_task and project_id=p_project for update;
 if not schedule_work.carry(t,p_date,p_reason,schedule_work.forecast(p_project)) then raise exception 'Task was already completed or moved.'; end if;
 perform schedule_work.align_days(p_project);
end $$;

create or replace function schedule_work.after_progress() returns trigger language plpgsql security definer set search_path='' as $$
declare k schedule_work.packages; progress numeric; first_done date; last_done date;
begin
 select pack.* into k from schedule_work.entries e join schedule_work.packages pack on pack.activity=e.activity where e.task=new.id;
 if not found then return new; end if;
 if exists(select 1 from public.tasks where rolled_from=new.id) then raise exception 'Update the latest carried-forward task.'; end if;
 if new.status='partial' and (new.done_qty is null or new.done_qty<0 or new.done_qty>new.target_qty) then raise exception 'Partial quantity exceeds the daily target.'; end if;
 perform pg_advisory_xact_lock(hashtextextended(k.project::text,89));
 with work as (
  select e.slot,sum(case when t.status='done' then t.target_qty when t.status='partial' then t.done_qty else 0 end) earned,
   max(t.target_qty) filter(where e.root) target,bool_or(t.status='done') finished,
   min(t.planned_date) filter(where t.status='done' or (t.status='partial' and t.done_qty>0)) first_done,
   max(t.planned_date) filter(where t.status='done') last_done
  from schedule_work.entries e join public.tasks t on t.id=e.task where e.activity=k.activity group by e.slot
 )
 select case when bool_and(finished) then 100 else least(99.99,round(k.opening_pct+(100-k.opening_pct)*
   coalesce(sum(least(earned,target))/nullif(sum(target),0),avg(finished::int)),2)) end,
   min(work.first_done),max(work.last_done) into progress,first_done,last_done from work;
 update public.schedule_activities set pct_complete=progress,actual_start=coalesce(k.opening_actual,first_done),
    actual_end=case when progress>=100 then last_done end,updated_at=now() where id=k.activity;
 perform schedule_work.align_days(k.project);
 return new;
end $$;
drop trigger if exists schedule_daily_progress on public.tasks;
create trigger schedule_daily_progress after update of status,done_qty on public.tasks
 for each row when (old.status is distinct from new.status or old.done_qty is distinct from new.done_qty)
 execute function schedule_work.after_progress();

-- Daily reports own activity progress once the programme has been published.
create or replace function schedule_work.guard_activity_progress() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from schedule_work.packages where activity=new.id and opening_pct<100) then
  raise exception 'Record progress on the linked daily tasks.';
 end if;
 return new;
end $$;
drop trigger if exists schedule_guard_progress on public.schedule_activities;
create trigger schedule_guard_progress before update of pct_complete,actual_start,actual_end on public.schedule_activities
 for each row when (pg_trigger_depth()=0 and (old.pct_complete,old.actual_start,old.actual_end)
 is distinct from (new.pct_complete,new.actual_start,new.actual_end)) execute function schedule_work.guard_activity_progress();

-- Direct client date edits must use the same carry-forward operation as the task list.
create or replace function schedule_work.guard_date() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from schedule_work.entries where task=old.id) then
  raise exception 'Use Move remaining work to change a scheduled task date.';
 end if;
 return new;
end $$;
drop trigger if exists schedule_guard_date on public.tasks;
create trigger schedule_guard_date before update of planned_date on public.tasks
 for each row when (current_user='authenticated' and old.planned_date<>new.planned_date)
 execute function schedule_work.guard_date();

create or replace function public.approve_schedule_forecast(p_project uuid,p_expected jsonb,p_note text) returns void
language plpgsql security definer set search_path='' as $$
declare f jsonb;
begin
 perform schedule_work.authorize(p_project,true);
 perform pg_advisory_xact_lock(hashtextextended(p_project::text,89));
 if nullif(trim(p_note),'') is null then raise exception 'Enter an approval note.'; end if;
 f:=schedule_work.forecast(p_project);
 if f='{}' or f is distinct from p_expected then raise exception 'Schedule changed. Refresh and review the latest forecast.'; end if;
 if f=(select forecast from schedule_work.approvals where project=p_project order by id desc limit 1) then return; end if;
 if exists(select 1 from schedule_work.packages where project=p_project) then
  insert into schedule_work.approvals(project,approved_by,note,forecast) values(p_project,auth.uid(),trim(p_note),f);
 else raise exception 'Publish the daily work first.'; end if;
end $$;
-- Both programme generators write activities and links in one transaction.
-- Publish after the last write, so the rounded final duration and dependencies are present.
create or replace function schedule_work.publish_new() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if auth.uid() is not null and exists(select 1 from public.schedule_activities where id=new.id)
    and not exists(select 1 from schedule_work.packages where activity=new.id) then
  perform public.publish_schedule_work(new.project_id);
 end if;
 return null;
end $$;
drop trigger if exists schedule_publish_daily on public.schedule_activities;
create constraint trigger schedule_publish_daily after insert on public.schedule_activities
 deferrable initially deferred for each row execute function schedule_work.publish_new();

-- Do not strand live daily records when an activity or programme is replaced.
create or replace function schedule_work.remove_package() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from schedule_work.entries e join public.tasks t on t.id=e.task
            where e.activity=old.id and (not e.root or e.adopted or t.status<>'pending')) then
  raise exception 'This activity has reported daily work. Retain its history and revise its forecast.';
 end if;
 with removed as (delete from schedule_work.entries where activity=old.id returning task)
 delete from public.tasks t using removed r where t.id=r.task;
 return old;
end $$;
drop trigger if exists schedule_remove_package on public.schedule_activities;
create trigger schedule_remove_package before delete on public.schedule_activities for each row execute function schedule_work.remove_package();

create or replace function schedule_work.guard_task() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if not exists(select 1 from schedule_work.entries where task=old.id) then
  if tg_op='DELETE' then return old; else return new; end if;
 end if;
 if tg_op='DELETE' then raise exception 'Remove the scheduled activity to remove its daily work.'; end if;
 if (new.activity_id,new.project_id,new.target_qty,new.rolled_from) is distinct from
    (old.activity_id,old.project_id,old.target_qty,old.rolled_from) then raise exception 'Scheduled task identity and target are fixed.'; end if;
 return new;
end $$;
drop trigger if exists schedule_guard_task on public.tasks;
create trigger schedule_guard_task before delete or update of activity_id,project_id,target_qty,rolled_from on public.tasks
 for each row execute function schedule_work.guard_task();

create or replace function public.assign_schedule_trade(p_project uuid,p_activity uuid,p_trade text) returns void
language plpgsql security definer set search_path='' as $$
begin
 perform schedule_work.authorize(p_project,true);
 if length(trim(coalesce(p_trade,''))) not between 1 and 100 then raise exception 'Enter a trade.'; end if;
 update public.tasks t set trade=trim(p_trade),updated_at=now() from schedule_work.entries e
 where e.task=t.id and t.project_id=p_project and e.activity=p_activity and t.status='pending'
 and not exists(select 1 from public.tasks c where c.rolled_from=t.id);
end $$;
revoke all on function public.assign_schedule_trade(uuid,uuid,text) from public,anon;
grant execute on function public.assign_schedule_trade(uuid,uuid,text) to authenticated;

create or replace function public.available_schedule_slots(p_project uuid,p_date date) returns setof uuid
language sql stable security definer set search_path='' as $$
 select t.id from public.tasks t join schedule_work.entries e on e.task=t.id
 where public.is_member(p_project) and t.project_id=p_project and t.planned_date=p_date
 and e.root and not e.adopted and t.status='pending'
 and not exists(select 1 from public.tasks child where child.rolled_from=t.id)
$$;
revoke all on function public.available_schedule_slots(uuid,date) from public,anon;
grant execute on function public.available_schedule_slots(uuid,date) to authenticated;

-- Adopt an unreported instruction as one existing scheduled instalment.
-- The scheduled target supplies the denominator and the duplicate placeholder is retired.
create or replace function public.link_daily_instruction(p_project uuid,p_task uuid,p_slot_task uuid) returns void
language plpgsql security definer set search_path='' as $$
declare t public.tasks; slot_task public.tasks; e schedule_work.entries;
begin
 perform schedule_work.authorize(p_project);
 perform pg_advisory_xact_lock(hashtextextended(p_project::text,89));
 select * into strict t from public.tasks where id=p_task and project_id=p_project for update;
 select * into strict slot_task from public.tasks where id=p_slot_task and project_id=p_project for update;
 select * into e from schedule_work.entries where task=slot_task.id and root and not adopted for update;
 if not found then raise exception 'This scheduled instruction is already assigned or unavailable.'; end if;
 if t.activity_id is not null or t.rolled_from is not null or t.status<>'pending' or slot_task.status<>'pending'
   or t.planned_date<>slot_task.planned_date or exists(select 1 from public.tasks where rolled_from in (p_task,p_slot_task))
 then raise exception 'Choose an unreported task and available scheduled instruction on the same date.'; end if;
 update public.tasks set activity_id=e.activity,target_qty=slot_task.target_qty,qty_unit=slot_task.qty_unit,
   trade=coalesce(trade,slot_task.trade),updated_at=now() where id=t.id;
 update schedule_work.entries set task=t.id,adopted=true where task=slot_task.id;
 delete from public.tasks where id=slot_task.id;
end $$;
revoke all on function public.link_daily_instruction(uuid,uuid,uuid) from public,anon;
grant execute on function public.link_daily_instruction(uuid,uuid,uuid) to authenticated;

-- Editing an unstarted package rebuilds its daily quantities and dates atomically.
-- A started package retains the original instructions and can be moved through the daily list.
create or replace function schedule_work.change_plan() returns trigger language plpgsql security definer set search_path='' as $$
declare k schedule_work.packages;
begin
 select * into k from schedule_work.packages where activity=new.id;
 if not found then return null; end if;
 if new.planned_end-new.planned_start=old.planned_end-old.planned_start and
    (new.planned_qty,new.qty_unit) is not distinct from (old.planned_qty,old.qty_unit)
    and new.planned_start<>old.planned_start and not exists(select 1 from schedule_work.entries e join public.tasks t on t.id=e.task
      where e.activity=new.id and (not e.root or t.status<>'pending')) then
  perform pg_advisory_xact_lock(hashtextextended(k.project::text,89));
  update schedule_work.packages set first_day=first_day+(new.planned_start-old.planned_start) where activity=new.id;
  perform schedule_work.align_days(k.project);
  return null;
 end if;
 if exists(select 1 from schedule_work.entries e join public.tasks t on t.id=e.task where e.activity=new.id and (not e.root or e.adopted or t.status<>'pending')) then
  raise exception 'Daily work has started. Move the remaining work from the task list.';
 end if;
 perform pg_advisory_xact_lock(hashtextextended(k.project::text,89));
 with removed as (delete from schedule_work.entries where activity=new.id returning task)
 delete from public.tasks t using removed r where t.id=r.task;
 delete from schedule_work.packages where activity=new.id;
 perform public.publish_schedule_work(k.project);
 update schedule_work.packages set original_start=k.original_start,original_finish=k.original_finish where activity=new.id;
 return null;
end $$;
drop trigger if exists schedule_revise_work on public.schedule_activities;
create trigger schedule_revise_work after update of planned_start,planned_end,planned_qty,qty_unit on public.schedule_activities
 for each row when ((old.planned_start,old.planned_end,old.planned_qty,old.qty_unit) is distinct from
 (new.planned_start,new.planned_end,new.planned_qty,new.qty_unit)) execute function schedule_work.change_plan();

create or replace function schedule_work.links_changed() returns trigger language plpgsql security definer set search_path='' as $$
declare p uuid;
begin
 select project into p from schedule_work.packages where activity=coalesce(new.successor_id,old.successor_id);
 if p is not null then
  perform pg_advisory_xact_lock(hashtextextended(p::text,89));
  perform schedule_work.align_days(p);
 end if;
 return null;
end $$;
drop trigger if exists schedule_relink_work on public.activity_dependencies;
create trigger schedule_relink_work after insert or update or delete on public.activity_dependencies
 for each row execute function schedule_work.links_changed();

revoke all on all functions in schema schedule_work from public,anon,authenticated;
revoke all on function public.publish_schedule_work(uuid),public.move_schedule_task(uuid,uuid,date,text),
 public.approve_schedule_forecast(uuid,jsonb,text),public.schedule_work_report(uuid),public.rollover_tasks(uuid,date) from public,anon;
grant execute on function public.publish_schedule_work(uuid),public.move_schedule_task(uuid,uuid,date,text),
 public.approve_schedule_forecast(uuid,jsonb,text),public.schedule_work_report(uuid),public.rollover_tasks(uuid,date) to authenticated;
notify pgrst,'reload schema';
commit;
