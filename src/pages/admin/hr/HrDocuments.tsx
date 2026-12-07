import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { supabase } from '@/lib/supabase'
import { documentLines, emptyFields, folders, supportedMime, templates } from './model'
import type { Fields, Folder, Kind } from './model'
import { downloadRecord, fileName, fileUpload, loadDraft, loadRecords, saveGenerated } from './records'
import type { RecordInfo } from './records'

const inputClass = 'w-full rounded-md border border-border bg-background p-2 text-sm'
const buttonClass = 'rounded-md border border-border px-3 py-2 text-sm font-medium hover:bg-secondary disabled:opacity-50'
function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid gap-1 text-sm font-medium">{label}{children}</label>
}
function message(error: unknown) {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message)
  return 'The request could not be completed.'
}
const fieldLabels: Record<keyof Fields, string> = {
  employee:'Employee name', employeeId:'Employee ID (optional)', designation:'Designation', date:'Document date',
  start:'Start date', end:'Last working date', month:'Pay month', basic:'Basic pay (INR)', allowances:'Allowances (INR)',
  deductions:'Deductions (INR)', notes:'Terms or additional details', signer:'Authorised signatory',
}

export default function HrDocuments() {
  const [folder,setFolder] = useState<Folder>('recruitment')
  const [rows,setRows] = useState<RecordInfo[]>([])
  const [refresh,setRefresh] = useState(0)
  const [loading,setLoading] = useState(true)
  const [listError,setListError] = useState('')
  const [busy,setBusy] = useState(false)
  const [status,setStatus] = useState('')
  const [filter,setFilter] = useState('')
  const [month,setMonth] = useState('')
  const [mode,setMode] = useState<'list'|'generate'|'upload'|'email'>('list')
  const [kind,setKind] = useState<Kind>('offer')
  const [fields,setFields] = useState<Fields>(emptyFields)
  const [id,setId] = useState(() => crypto.randomUUID() as string)
  const [revision,setRevision] = useState<number|null>(null)
  const [file,setFile] = useState<File|null>(null)
  const [recipient,setRecipient] = useState('')
  const [body,setBody] = useState('')
  const [mailRow,setMailRow] = useState<RecordInfo|null>(null)
  const [review,setReview] = useState(false)
  useEffect(() => {
    let active = true
    setRows([]); setListError(''); setLoading(true)
    loadRecords(folder).then(data => { if (active) setRows(data) })
      .catch(error => { if (active) setListError(message(error)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  },[folder,refresh])
  async function run(action: () => Promise<void>) {
    setBusy(true); setStatus('')
    try { await action() } catch (e) { setStatus(message(e)) } finally { setBusy(false) }
  }
  function begin(next: 'generate'|'upload') {
    setId(crypto.randomUUID()); setRevision(null); setFields(emptyFields()); setFile(null)
    const initialKind = (Object.keys(templates) as Kind[]).find(k => templates[k].folder === folder) ?? 'offer'
    setKind(initialKind); setReview(false); setStatus(''); setMode(next)
  }
  function field(key: keyof Fields, type='text', required=true) {
    return <Field key={key} label={fieldLabels[key]}><input className={inputClass} type={type} required={required}
      maxLength={160} step={type==='number' ? '0.01' : undefined} min={type==='number' ? 0 : undefined}
      value={fields[key]} onChange={e => setFields({...fields,[key]:e.target.value})}/></Field>
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const issue = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'issue'
    await run(async () => {
      if (mode==='upload') {
        if (!file) throw new Error('Select a file.')
        await fileUpload(id,folder,fields.employee,file,fields.date,fields.month)
        setMode('list'); setStatus('File saved.')
      } else {
        documentLines(kind,fields)
        if (issue && !review) { setReview(true); return }
        const saved = await saveGenerated(id,revision,kind,fields,issue)
        setRevision(saved); setFolder(templates[kind].folder); setMode('list')
        setStatus(issue ? 'Issued PDF saved and locked.' : 'Draft saved.')
      }
      setRefresh(value=>value+1)
    })
  }
  function email(row: RecordInfo) {
    setMailRow(row); setRecipient(''); setReview(false); setStatus('')
    setBody('Dear ' + row.employee + ',\n\nPlease find your ' + row.title + ' attached.\n\nYour Masons')
    setMode('email')
  }
  async function submitMail(e: FormEvent) {
    e.preventDefault()
    if (!mailRow) return
    if (!review) { setReview(true); return }
    await run(async () => {
      const result = await supabase.functions.invoke('send-hr-email', { body:{ documentId:mailRow.id, recipient, message:body } })
      if (result.error) {
        const response = result.error.context
        const detail = response instanceof Response ? await response.json().catch(()=>null) : null
        throw new Error(detail?.error || 'Email submission could not be confirmed. Retry the same message to check its status.')
      }
      setStatus('Email accepted by the sending service for ' + recipient + '.'); setMode('list')
    })
  }
  const visible = rows.filter(row=>row.employee.toLowerCase().includes(filter.toLowerCase()) &&
    (folder!=='payroll' || !month || row.payroll_month===month+'-01'))

  return <section className="space-y-4">
    <h2 className="text-xl font-semibold">HR documents</h2>
    {status && <p role="status" className="rounded-md bg-secondary p-3 text-sm">{status}</p>}
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      {mode==='list' ? <>
        <Field label="Folder"><select className={inputClass} value={folder} onChange={e=>{setFolder(e.target.value as Folder);setStatus('')}}>
          {Object.entries(folders).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></Field>
        <div className="flex flex-wrap gap-2"><button className={buttonClass} onClick={()=>begin('generate')}>Generate document</button>
          <button className={buttonClass} onClick={()=>begin('upload')}>Upload signed file or scan</button></div>
        <div className="grid gap-3 sm:grid-cols-2"><Field label="Filter by employee"><input className={inputClass} value={filter} onChange={e=>setFilter(e.target.value)}/></Field>
          {folder==='payroll' && <Field label="Filter by pay month"><input className={inputClass} type="month" value={month} onChange={e=>setMonth(e.target.value)}/></Field>}</div>
        {loading ? <p>Loading documents…</p> : listError ? <div role="alert">{listError} <button className={buttonClass} onClick={()=>setRefresh(v=>v+1)}>Retry</button></div> :
          !visible.length ? <p className="text-sm text-muted-foreground">No matching documents in this folder.</p> :
          <ul className="divide-y divide-border">{visible.map(row=><li key={row.id} className="space-y-2 py-3">
            <strong className="break-words">{row.title}</strong><p className="text-sm">{row.employee} · {row.state} · {new Date(row.updated_at).toLocaleString()}</p>
            <div className="flex flex-wrap gap-2"><button className={buttonClass} onClick={()=>run(()=>downloadRecord(row))}>Download</button>
              {row.state==='draft' && row.kind!=='upload' && <button className={buttonClass} onClick={()=>run(async()=>{
                const draft=await loadDraft(row.id); setId(row.id);setKind(row.kind as Kind);setFields(draft.fields);setRevision(draft.revision);setReview(false);setMode('generate')
              })}>Edit draft</button>}
              {row.state!=='draft' && row.mime==='application/pdf' && <button className={buttonClass} onClick={()=>email(row)}>Email PDF</button>}</div>
          </li>)}</ul>}
      </> : <>
        <button className={buttonClass} onClick={()=>{setMode('list');setStatus('')}}>Back to folders</button>
        {mode==='email' && mailRow ? <form className="grid gap-3" onSubmit={submitMail}>
          <h3 className="font-semibold">{review?'Review email':'Email PDF'}</h3>
          <p>From info@hr.yourmasons.in</p><p>Replies go to info@yourmasons.in</p><p>Subject: {mailRow.title}</p>
          <div>Attachment: <button type="button" className="underline" onClick={()=>run(()=>downloadRecord(mailRow))}>{fileName(mailRow)}</button></div>
          <Field label="Recipient"><input type="email" required readOnly={review} maxLength={254} className={inputClass} value={recipient} onChange={e=>setRecipient(e.target.value)}/></Field>
          <Field label="Message"><textarea required readOnly={review} rows={6} maxLength={5000} className={inputClass} value={body} onChange={e=>setBody(e.target.value)}/></Field>
          {review && <button type="button" className={buttonClass} onClick={()=>setReview(false)}>Edit email</button>}
          <button className={buttonClass}>{review?'Send email':'Review before sending'}</button>
        </form> : <form className="grid gap-3" onSubmit={submit}>
          {mode==='upload' ? <><h3>Upload to {folders[folder]}</h3>{field('employee')}{field('date','date')}
            {folder==='payroll' && field('month','month')}
            <Field label="PDF, JPEG or PNG (up to 3 MiB)"><input className={inputClass} required type="file" accept={supportedMime.join(',')} onChange={e=>setFile(e.target.files?.[0]??null)}/></Field>
            <button className={buttonClass}>Save file</button></> :
          review ? <><h3 className="font-semibold">Review {templates[kind].name.toLowerCase()}</h3>
            <div className="whitespace-pre-wrap rounded-md border p-4">{documentLines(kind,fields).join('\n')}</div>
            <p className="text-sm">Issuing locks this copy in {folders[templates[kind].folder]}.</p>
            <button type="button" className={buttonClass} onClick={()=>setReview(false)}>Edit details</button>
            <button value="issue" className={buttonClass}>Confirm and issue PDF</button></> :
          <><Field label="Document type"><select disabled={revision!==null} className={inputClass} value={kind} onChange={e=>setKind(e.target.value as Kind)}>
            {Object.entries(templates).map(([key,value])=><option key={key} value={key}>{value.name}</option>)}</select></Field>
            <p className="text-sm">Files in {folders[templates[kind].folder]}</p>
            <div className="grid gap-3 sm:grid-cols-2">{field('employee')}{field('employeeId','text',false)}{field('designation')}{field('date','date')}
              {kind==='salary' ? <>{field('month','month')}{field('basic','number')}{field('allowances','number')}{field('deductions','number')}</> : field('start','date')}
              {(kind==='experience'||kind==='relieving') && field('end','date')}{field('signer')}</div>
            <Field label={fieldLabels.notes}><textarea className={inputClass} maxLength={6000} rows={5} value={fields.notes} onChange={e=>setFields({...fields,notes:e.target.value})}/></Field>
            <div className="flex gap-2"><button value="draft" className={buttonClass}>Save draft</button><button value="issue" className={buttonClass}>Review and issue</button></div></>}
        </form>}
      </>}
    </fieldset>
  </section>
}
