import { supabase } from '@/lib/supabase'
import { readAttachment, templates } from './model'
import type { Fields, Folder, Kind } from './model'

const columns = 'id,title,employee,kind,state,folder,document_date,payroll_month,mime,revision,updated_at'
export type RecordInfo = {
  id: string; title: string; employee: string; kind: Kind | 'upload'; state: 'draft' | 'issued' | 'filed';
  folder: Folder; document_date: string; payroll_month: string | null; mime: string; revision: number; updated_at: string
}
export async function loadRecords(folder: Folder) {
  const rows: RecordInfo[] = []
  for (let start = 0; ; start += 100) {
    const { data, error } = await supabase.from('hr_documents').select(columns).eq('folder',folder)
      .order('updated_at',{ ascending:false }).order('id').range(start,start+99)
    if (error) throw error
    rows.push(...data as RecordInfo[])
    if (data.length < 100) return rows
  }
}
export async function loadDraft(id: string) {
  const { data, error } = await supabase.from('hr_documents').select('fields,revision').eq('id',id).eq('state','draft').single()
  if (error) throw error
  return { fields: data.fields as Fields, revision: Number(data.revision) }
}
export async function saveGenerated(id: string, revision: number | null, kind: Kind, fields: Fields, issue: boolean) {
  const { renderPdf } = await import('./pdf')
  const { file_data } = await readAttachment(renderPdf(kind,fields,!issue))
  const common = { employee: fields.employee.trim(), title: templates[kind].name, document_date: fields.date,
    payroll_month: kind === 'salary' ? fields.month + '-01' : null, fields, state: issue ? 'issued' : 'draft', file_data }
  const table = supabase.from('hr_documents')
  const query = revision === null
    ? table.insert({ ...common,id,kind,folder:templates[kind].folder,mime:'application/pdf' })
    : table.update(common).eq('id',id).eq('revision',revision).eq('state','draft')
  const { data, error } = await query.select('revision').maybeSingle()
  if (error) throw error
  if (!data) throw new Error('This draft changed or was issued elsewhere. Reopen its latest copy.')
  return Number(data.revision)
}
export async function fileUpload(id: string, folder: Folder, employee: string, file: File, date: string, month: string) {
  const attachment = await readAttachment(file)
  const { error } = await supabase.from('hr_documents').insert({ id,folder,kind:'upload',state:'filed',
    employee:employee.trim(),title:file.name,document_date:date,payroll_month:folder==='payroll' && month ? month+'-01' : null,...attachment })
  if (error) throw error
}
export function fileName(row: Pick<RecordInfo,'title'|'mime'|'kind'|'employee'>) {
  return row.kind === 'upload' ? row.title : row.employee + ' - ' + row.title + '.pdf'
}
export async function downloadRecord(row: RecordInfo) {
  const { data,error } = await supabase.from('hr_documents').select('file_data').eq('id',row.id).single()
  if (error) throw error
  const bytes = Uint8Array.from(atob(data.file_data), c => c.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type:row.mime }))
  const link = document.createElement('a')
  link.href = url; link.download = fileName(row); link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
