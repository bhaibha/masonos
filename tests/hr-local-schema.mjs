// Focused Supabase fixture. Reuse the shipped role, project link, and portal view definitions.
import { readFileSync } from 'node:fs'
const sql = name => readFileSync('supabase/migrations/'+name,'utf8')
function section(source,start,end) {
  const first=source.indexOf(start), last=source.indexOf(end,first+start.length)
  if(first<0 || last<0) throw Error('Fixture source changed: '+start)
  return source.slice(first,last+end.length)
}
const clients=sql('065_client_portal_data_layer.sql'), active=sql('078_deactivate_is_real.sql')
console.log(sql('001_core.sql'))
console.log(section(clients,"alter type user_role add value","grant execute on function public.fn_client_project() to authenticated;"))
console.log(section(active,'create or replace function public.is_active_user()','grant execute on function public.is_active_user() to authenticated;'))
console.log(section(active,'create or replace function public.my_role()','$$;'))
console.log(section(active,'create or replace function public.is_member(p_project uuid)','$$;'))
console.log(section(clients,'create view public.v_client_project as','grant select on public.v_client_project to authenticated;'))
console.log(sql('088_founder_hr_documents.sql'))
console.log("notify pgrst, 'reload schema';")
