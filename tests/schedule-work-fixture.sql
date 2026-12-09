-- Disposable PostgreSQL fixture for the objects migration 089 extends.
create role anon;
create role authenticated;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;
create table public.projects(id uuid primary key);
create table public.profiles(id uuid primary key,full_name text,role text);
create function public.my_role() returns text language sql stable as $$select role from public.profiles where id=auth.uid()$$;
create function public.is_member(p uuid) returns boolean language sql stable as $$
 select p='00000000-0000-0000-0000-000000000001' and public.my_role() in ('founder','pm','supervisor','accounts')
$$;
create table public.schedule_activities(id uuid primary key default gen_random_uuid(),project_id uuid references projects,
 code text,name text,phase text,planned_start date not null,planned_end date not null,planned_qty numeric,qty_unit text,
 pct_complete numeric not null default 0, actual_start date, actual_end date,sort_order int default 0, updated_at timestamptz);
create table public.activity_dependencies(predecessor_id uuid references schedule_activities on delete cascade,
 successor_id uuid references schedule_activities on delete cascade,lag_days int default 0);
create type task_status as enum ('pending','partial','not_done','done');
create table public.tasks(id uuid primary key default gen_random_uuid(),project_id uuid references projects,
 activity_id uuid references schedule_activities on delete set null,title text,trade text,work_area text,
 planned_date date not null,target_qty numeric(12,2),qty_unit text,rolled_from uuid references tasks,priority text default 'normal',
 assigned_to uuid,visit_id uuid,created_by uuid,status task_status default 'pending',done_qty numeric(12,2),not_done_reason text,
 created_at timestamptz default now(),updated_at timestamptz);
