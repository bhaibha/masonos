type Settings = { url:string; anon:string; service:string; mailKey:string }
type Fetch = typeof fetch
const cors = {
  'Access-Control-Allow-Origin':'*',
  'Access-Control-Allow-Headers':'authorization, apikey, x-client-info, content-type',
  'Access-Control-Allow-Methods':'POST, OPTIONS',
}
const reply = (status:number, body:object) => Response.json(body,{status,headers:{...cors,'Cache-Control':'no-store'}})
const sender = 'info@yourmasons.in'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

export async function sendHrEmail(req: Request, settings: Settings, request: Fetch = fetch) {
  if (req.method==='OPTIONS') return new Response(null,{status:204,headers:cors})
  if (req.method!=='POST') return reply(405,{error:'Use POST.'})
  const authorization = req.headers.get('Authorization') ?? ''
  if (!/^Bearer \S+$/i.test(authorization)) return reply(401,{error:'Sign in first.'})
  const input = await req.json().catch(()=>null)
  const documentId = input?.documentId
  const recipient = typeof input?.recipient==='string' ? input.recipient.trim() : ''
  const message = typeof input?.message==='string' ? input.message.trim() : ''
  if (typeof documentId!=='string' || !uuid.test(documentId) || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(recipient)
      || recipient.length>254 || !message || message.length>5000) return reply(400,{error:'Review the document, recipient and message.'})
  const caller = {apikey:settings.anon, Authorization:authorization}
  try {
    const auth = await request(settings.url+'/auth/v1/user',{headers:caller})
    if (!auth.ok) return reply(auth.status===401||auth.status===403?401:503,{error:'Could not verify sign-in.'})
    const { id:userId } = await auth.json()
    if (!uuid.test(userId)) return reply(401,{error:'Sign in first.'})
    // Fetch under the caller token. RLS requires an active founder and any enrolled MFA.
    const query = new URLSearchParams({id:'eq.'+documentId,state:'in.(issued,filed)',mime:'eq.application/pdf',select:'title,employee,kind,file_data'})
    const read = await request(settings.url+'/rest/v1/hr_documents?'+query,{headers:caller})
    if (!read.ok) return reply(503,{error:'Could not read the saved attachment.'})
    const [doc] = await read.json()
    if (!doc) return reply(403,{error:'An accessible, filed or issued PDF is required.'})
    if (!settings.mailKey || !settings.service) return reply(503,{error:'The email sender is not configured. You can download the PDF.'})

    const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([documentId,recipient,message])))
    const key = Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
    const log = settings.url+'/rest/v1/hr_email_receipts'
    const serviceHeaders = {apikey:settings.service,Authorization:'Bearer '+settings.service,'Content-Type':'application/json'}
    const reserve = await request(log+'?on_conflict=request_key',{method:'POST',
      headers:{...serviceHeaders,Prefer:'resolution=ignore-duplicates,return=minimal'},
      body:JSON.stringify({request_key:key,document_id:documentId,requested_by:userId,recipient})})
    if (!reserve.ok) throw new Error('Receipt unavailable')
    const receiptUrl = log+'?request_key=eq.'+key
    const found = await request(receiptUrl+'&select=created_at,provider_id',{headers:serviceHeaders})
    if (!found.ok) throw new Error('Receipt unavailable')
    const [receipt] = await found.json()
    if (!receipt) throw new Error('Receipt unavailable')
    if (receipt.provider_id) return reply(200,{status:'accepted'})
    if (Date.now()-Date.parse(receipt.created_at)>23*3600000)
      return reply(409,{error:'The previous submission needs checking in Resend before another attempt.'})
    const subject = doc.title.replace(/[\r\n]/g,' ').trim()
    const filename = (doc.kind==='upload'?subject:doc.employee+' - '+subject+'.pdf').replace(/[\x00-\x1f\\/]/g,'_')
    const result = await request('https://api.resend.com/emails',{method:'POST',
      headers:{Authorization:'Bearer '+settings.mailKey,'Content-Type':'application/json','Idempotency-Key':'hr/'+key},
      body:JSON.stringify({from:sender,reply_to:sender,to:[recipient],subject,text:message,attachments:[{filename,content:doc.file_data}]})})
    if (!result.ok) return reply(502,{error:'The sending service did not confirm acceptance. Check sender configuration and retry the same message.'})
    const sent = await result.json()
    if (!sent.id) throw new Error('Missing receipt')
    const saved = await request(receiptUrl,{method:'PATCH',headers:serviceHeaders,body:JSON.stringify({provider_id:sent.id})})
    if (!saved.ok) throw new Error('Receipt unavailable')
    return reply(200,{status:'accepted'})
  } catch {
    return reply(503,{error:'Submission could not be confirmed. Retry the same message to check its status.'})
  }
}
