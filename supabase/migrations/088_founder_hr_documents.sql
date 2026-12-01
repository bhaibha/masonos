begin;

-- Enrolled users must complete their second factor before reading scoped data.
create or replace function public.session_mfa_satisfied() returns boolean
language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and (
    auth.jwt()->>'aal' = 'aal2' or not exists (
      select 1 from auth.mfa_factors where user_id = auth.uid() and status = 'verified'
    )
  )
$$;
revoke all on function public.session_mfa_satisfied() from public, anon;
grant execute on function public.session_mfa_satisfied() to authenticated;

create or replace function public.fn_client_project() returns uuid
language sql stable security definer set search_path = '' as $$
  select project_id from public.client_projects where user_id = auth.uid()
    and public.is_client() and public.session_mfa_satisfied()
$$;

-- Keep the small attachment and its filing record in a single transaction.
-- Register queries explicitly select metadata, never the payload column.
create table if not exists public.hr_documents (
  id uuid primary key,
  folder text not null check (folder in ('recruitment','employees','employment','payroll','attendance','deployment','training','performance','policies','benefits','exit')),
  kind text not null check (kind in ('offer','appointment','relieving','experience','salary','upload')),
  state text not null check (state in ('draft','issued','filed')),
  employee text not null check (char_length(trim(employee)) between 1 and 160),
  title text not null check (char_length(trim(title)) between 1 and 200),
  document_date date not null,
  payroll_month date check (extract(day from payroll_month) = 1),
  fields jsonb not null default '{}' check (jsonb_typeof(fields) = 'object' and octet_length(fields::text) <= 40000),
  mime text not null check (mime in ('application/pdf','image/jpeg','image/png')),
  file_data text not null check (length(file_data) between 4 and 4194304),
  revision integer not null default 1,
  created_by uuid not null default auth.uid() references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'upload') = (state = 'filed')),
  check (kind = 'upload' or mime = 'application/pdf'),
  check (kind <> 'salary' or payroll_month is not null),
  check (kind = 'upload' or folder = case kind when 'offer' then 'recruitment' when 'appointment' then 'employment'
    when 'salary' then 'payroll' else 'exit' end),
  check (case mime when 'application/pdf' then substring(decode(file_data,'base64') from 1 for 5) = decode('255044462d','hex')
    when 'image/png' then substring(decode(file_data,'base64') from 1 for 8) = decode('89504e470d0a1a0a','hex')
    else substring(decode(file_data,'base64') from 1 for 3) = decode('ffd8ff','hex') end)
);
alter table public.hr_documents enable row level security;
revoke all on public.hr_documents from public, anon, authenticated;
grant select on public.hr_documents to authenticated;
grant insert (id,folder,kind,state,employee,title,document_date,payroll_month,fields,mime,file_data)
  on public.hr_documents to authenticated;
grant update (state,employee,title,document_date,payroll_month,fields,file_data)
  on public.hr_documents to authenticated;
drop policy if exists hr_founder_read on public.hr_documents;
create policy hr_founder_read on public.hr_documents for select to authenticated
  using (public.is_founder() and public.session_mfa_satisfied());
drop policy if exists hr_founder_insert on public.hr_documents;
create policy hr_founder_insert on public.hr_documents for insert to authenticated
  with check (created_by = auth.uid() and public.is_founder() and public.session_mfa_satisfied());
drop policy if exists hr_founder_edit on public.hr_documents;
create policy hr_founder_edit on public.hr_documents for update to authenticated
  using (state = 'draft' and public.is_founder() and public.session_mfa_satisfied())
  with check (public.is_founder() and public.session_mfa_satisfied());
create or replace function public.hr_document_revision() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.state <> 'draft' then raise exception 'Filed and issued copies are locked'; end if;
  new.revision := old.revision + 1;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists hr_document_revision on public.hr_documents;
create trigger hr_document_revision before update on public.hr_documents
  for each row execute function public.hr_document_revision();

-- Backend-only receipts anchor provider retries to an immutable attachment.
create table if not exists public.hr_email_receipts (
  request_key text primary key,
  document_id uuid not null references public.hr_documents(id),
  requested_by uuid not null references public.profiles(id),
  recipient text not null,
  created_at timestamptz not null default now(),
  provider_id text
);
alter table public.hr_email_receipts enable row level security;
revoke all on public.hr_email_receipts from public, anon, authenticated;
grant select, insert, update on public.hr_email_receipts to service_role;
commit;
