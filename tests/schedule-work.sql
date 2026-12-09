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
 first_task:=manual_task;
 assert (select count(*)=5 from tasks),'manual instruction replaces one placeholder';
 update tasks set status='partial',done_qty=2 where id=first_task;
 assert (select pct_complete=20 from schedule_activities where id=a),'partial earned progress';
 perform public.assign_schedule_trade(p,a,'Earthworks');
 perform public.move_schedule_task(p,first_task,'2027-01-02','Rain');
 select id into strict child from tasks where rolled_from=first_task and target_qty=3;
 assert (select planned_date='2027-01-03' from tasks where activity_id=a and id not in(first_task,child)),'remaining daily work shifts';
 report:=public.schedule_work_report(p)->'activities';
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
rollback;
