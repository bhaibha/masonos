\set ON_ERROR_STOP on
begin;
select set_config('test.uid','00000000-0000-0000-0000-000000000010',true);
insert into profiles values(auth.uid(),'Manager','pm');
insert into projects values('00000000-0000-0000-0000-000000000001');
do $$
declare p uuid:='00000000-0000-0000-0000-000000000001'; a uuid; b uuid; c uuid; first_task uuid; child uuid; later uuid; report jsonb; manual_task uuid;
begin
 insert into schedule_activities(project_id,code,name,planned_start,planned_end,planned_qty,qty_unit)
 values(p,'A','Excavate','2027-01-01','2027-01-02',10,'m3') returning id into a;
 insert into schedule_activities(project_id,code,name,planned_start,planned_end)
 values(p,'B','Foundation','2027-01-05','2027-01-06') returning id into b;
 insert into schedule_activities(project_id,code,name,planned_start,planned_end)
 values(p,'C','Independent inspection','2027-01-01','2027-01-01') returning id into c;
 insert into activity_dependencies values(a,b,0);
 set constraints schedule_publish_daily immediate;
 assert (select count(*)=5 from tasks),'generated all five daily instructions';
 assert public.publish_schedule_work(p)=0,'repeat publication is idempotent';
 select id into strict first_task from tasks where activity_id=a and planned_date='2027-01-01';
 insert into tasks(project_id,title,planned_date) values(p,'East wing excavation','2027-01-01') returning id into manual_task;
 perform public.link_daily_instruction(p,manual_task,first_task);
 assert not exists(select 1 from public.available_schedule_slots(p,'2027-01-01') id where id=manual_task),'adopted instruction cannot be replaced again';
 begin
  delete from schedule_activities where id=a;
  raise exception 'adopted instruction removed' using errcode='XX000';
 exception when raise_exception then null; end;
 begin
  update schedule_activities set pct_complete=80 where id=a;
  raise exception 'direct progress diverged from daily records' using errcode='XX000';
 exception when raise_exception then null; end;
 first_task:=manual_task;
 assert (select count(*)=5 from tasks),'manual instruction replaces one placeholder';
 update tasks set status='partial',done_qty=2 where id=first_task;
 assert (select pct_complete=20 from schedule_activities where id=a),'partial earned progress';
 perform public.assign_schedule_trade(p,a,'Earthworks');
 perform public.move_schedule_task(p,first_task,'2027-01-02','Rain');
 select id into strict child from tasks where rolled_from=first_task and target_qty=3;
 assert (select planned_date='2027-01-03' from tasks where activity_id=a and id not in(first_task,child)),'remaining daily work shifts';
 report:=public.schedule_work_report(p)->'activities';
 assert (report->(a::text)->>'remaining_qty')::numeric=8,'recovery rate uses eight remaining cubic metres';
 assert report->(a::text)->>'unit'='m3','recovery quantity has units';
 assert report->(b::text)->>'finish'='2027-01-06','float absorbs first day';
 assert (report->(a::text)->>'float_days')::int=1,'one day of float remains';
 perform public.move_schedule_task(p,child,'2027-01-05','Access road closed');
 select id into strict later from tasks where rolled_from=child;
 report:=public.schedule_work_report(p)->'activities';
 assert report->(b::text)->>'finish'='2027-01-08','two days beyond float reach project finish';
 assert report->(c::text)->>'finish'='2027-01-01','independent work stays in place';
 assert report->(a::text)->>'baseline_finish'='2027-01-02','original finish retained';
 assert report->(a::text)->>'reason'='Access road closed','reason surfaced';
 assert (report->(a::text)->>'float_days')::int=0,'critical after exhausting float';
 update tasks set status='done' where id=later;
 assert (select pct_complete=50 from schedule_activities where id=a),'carry chain credits partial and remaining quantities once';
 begin
  update tasks set status='done' where id=first_task;
  raise exception 'old work was editable' using errcode='XX000';
 exception when raise_exception then null; end;
 update profiles set role='supervisor' where id=auth.uid();
 begin
  perform public.approve_schedule_forecast(p,report,'unauthorized');
  raise exception 'supervisor approval succeeded' using errcode='XX000';
 exception when insufficient_privilege then null; end;
 update profiles set role='pm' where id=auth.uid();
 begin
  perform public.approve_schedule_forecast(p,report,'stale');
  raise exception 'stale approval succeeded' using errcode='XX000';
 exception when raise_exception then null; end;
 report:=public.schedule_work_report(p)->'activities';
 perform public.approve_schedule_forecast(p,report,'Access road closure accepted');
 assert (select count(*)=2 from schedule_work.approvals where project=p),'two snapshots';
 perform public.approve_schedule_forecast(p,report,'Access road closure accepted');
 assert (select count(*)=2 from schedule_work.approvals where project=p),'duplicate approval ignored';
 assert jsonb_array_length(public.schedule_work_report(p)->'history')=2,'approval history visible';
 assert public.rollover_tasks(p,'2027-01-06')=1,'bulk carry creates one remaining instruction';
 assert public.rollover_tasks(p,'2027-01-06')=0,'repeat bulk carry does not duplicate';
 begin
  perform public.schedule_work_report(gen_random_uuid());
  raise exception 'unrelated project visible' using errcode='XX000';
 exception when insufficient_privilege then null; end;
end $$;
-- A started activity imports only its outstanding quantities. A successor with
-- two predecessors follows whichever handover binds, including signed lag.
do $$
declare p uuid:='00000000-0000-0000-0000-000000000001'; x uuid; y uuid; z uuid; d date:=(now() at time zone 'Asia/Kolkata')::date; r jsonb;
begin
 set constraints schedule_publish_daily deferred;
 insert into schedule_activities(project_id,code,name,planned_start,planned_end,planned_qty,qty_unit,pct_complete,actual_start)
 values(p,'X','Started crew',d-2,d+2,20,'m2',40,d-2) returning id into x;
 insert into schedule_activities(project_id,code,name,planned_start,planned_end)
 values(p,'Y','Parallel crew',d,d+3) returning id into y;
 insert into schedule_activities(project_id,code,name,planned_start,planned_end)
 values(p,'Z','Inspection',d,d) returning id into z;
 insert into activity_dependencies values(x,z,2),(y,z,-1);
 set constraints schedule_publish_daily immediate;
 assert (select count(*)=3 and sum(target_qty)=12 from tasks where activity_id=x),'only outstanding work imported';
 update tasks set status='done' where activity_id=x and planned_date=d;
 assert (select pct_complete=60 and actual_start=d-2 from schedule_activities where id=x),'opening progress and start retained';
 r:=public.schedule_work_report(p)->'activities';
 assert (r->(z::text)->>'start')::date=d+5,'multiple handovers include positive and negative lag';
 perform public.move_schedule_task(p,(select id from tasks where activity_id=y and planned_date=d),d+4,'Late delivery');
 assert (select planned_date=d+7 from tasks where activity_id=z),'overlapping predecessor becomes controlling handover';
 assert not has_schema_privilege('authenticated','schedule_work','USAGE'),'daily work internals are private';
 assert not has_function_privilege('anon','public.move_schedule_task(uuid,uuid,date,text)','EXECUTE'),'anonymous cannot reschedule';
end $$;
rollback;
