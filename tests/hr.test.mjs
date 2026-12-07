import test from 'node:test'
import assert from 'node:assert/strict'
import { emptyFields, templates, folders, documentLines, salaryTotals, readAttachment, maxFileBytes } from '../src/pages/admin/hr/model.ts'
import { sendHrEmail } from '../supabase/functions/send-hr-email/handler.ts'

const employee = { ...emptyFields(), employee:'Example Employee',designation:'Site engineer',signer:'Example Founder',
  start:'2026-01-01',end:'2026-11-30',month:'2026-11',basic:'10000.29',allowances:'100.11',deductions:'0.40' }
test('all document types file in an existing folder and identify the employee',()=>{
  assert.equal(Object.keys(folders).length,11)
  for (const [kind,template] of Object.entries(templates)) {
    assert.ok(folders[template.folder]); assert.match(documentLines(kind,employee).join(' '),/Example Employee/)
  }
})
test('salary totals use paise and reject excess deductions and invalid precision',()=>{
  assert.deepEqual(salaryTotals(employee),{gross:1010040,net:1010000})
  for (const deductions of ['-1','100000','0.005','NaN']) assert.throws(()=>salaryTotals({...employee,deductions}))
})
test('end dates and signatories are validated',()=>{
  assert.throws(()=>documentLines('relieving',{...employee,end:'2025-01-02'}))
  assert.throws(()=>documentLines('offer',{...employee,signer:' '}))
})
test('uploads inspect content and enforce the size limit',async()=>{
  for (const [hex,mime] of [['255044462d','application/pdf'],['ffd8ff00','image/jpeg'],['89504e470d0a1a0a','image/png']]) {
    const file = new Blob([Buffer.from(hex,'hex')])
    assert.deepEqual(await readAttachment(file),{mime,file_data:Buffer.from(hex,'hex').toString('base64')})
  }
  await assert.rejects(readAttachment(new Blob(['<svg/>'],{type:'application/pdf'})))
  await assert.rejects(readAttachment(new Blob([Buffer.alloc(maxFileBytes+1)])))
})
const id='00000000-0000-4000-8000-000000000001'
const settings={url:'http://localhost',anon:'anon',service:'server',mailKey:'test'}
function req(overrides={}) {
  return new Request('http://localhost/send',{method:'POST',headers:{Authorization:'Bearer caller'},
    body:JSON.stringify({documentId:id,recipient:'employee@example.test',message:'Please see the attachment.',...overrides})})
}
function mock({rows=[{title:'Offer letter',employee:'Example',kind:'offer',file_data:'JVBERi0='}], failReceipt=false, age=0}={}) {
  const sends=[], deliveries=new Map()
  let approved=null
  const request=async (url,options={})=>{
    if(url.endsWith('/auth/v1/user')) return Response.json({id})
    if(url.includes('/hr_documents?')) {
      assert.equal(options.headers.Authorization,'Bearer caller')
      assert.ok(url.includes('state=in.'));return Response.json(rows)
    }
    if(url==='https://api.resend.com/emails') {
      const key=options.headers['Idempotency-Key']
      const mail=JSON.parse(options.body);sends.push({key,mail})
      if(!deliveries.has(key)) deliveries.set(key,'test-delivery')
      return Response.json({id:deliveries.get(key)})
    }
    assert.equal(options.headers.Authorization,'Bearer server')
    if(url.endsWith('/reserve_hr_email')) return Response.json([{created_at:new Date(Date.now()-age).toISOString(),provider_id:approved}])
    if(url.endsWith('/accept_hr_email')) {
      if(failReceipt){failReceipt=false; return new Response(null,{status:500})}
      approved=JSON.parse(options.body).p_provider_id
    }
    return new Response(null,{status:204})
  }
  return {request,sends,deliveries}
}
test('email uses immutable server PDF and a fixed sender; duplicate submissions reuse receipt',async()=>{
  const m=mock()
  for(let i=0;i<2;i++) assert.equal((await sendHrEmail(req({from:'other@example.test',file_data:'ignored'}),settings,m.request)).status,200)
  assert.equal(m.sends.length,1)
  const mail=m.sends[0].mail
  assert.equal(mail.from,'info@hr.yourmasons.in')
  assert.equal(mail.reply_to,'info@yourmasons.in')
  assert.equal(mail.attachments[0].content,'JVBERi0=')
  assert.deepEqual(mail.to,['employee@example.test'])
})
test('unconfirmed receipt retries use the same provider key',async()=>{
  const m=mock({failReceipt:true})
  assert.equal((await sendHrEmail(req(),settings,m.request)).status,503)
  assert.equal((await sendHrEmail(req(),settings,m.request)).status,200)
  assert.equal(m.sends.length,2);assert.equal(m.deliveries.size,1)
})
test('old unresolved submissions are held for reconciliation',async()=>{
  const m=mock({age:24*3600000});assert.equal((await sendHrEmail(req(),settings,m.request)).status,409);assert.equal(m.sends.length,0)
})
test('denied documents, invalid recipients and missing configuration never call the mail provider',async()=>{
  const m=mock({rows:[]})
  assert.equal((await sendHrEmail(req(),settings,m.request)).status,403)
  assert.equal((await sendHrEmail(req({recipient:'a@b.test,c@d.test'}),settings,m.request)).status,400)
  const configured=mock()
  assert.equal((await sendHrEmail(req(),{...settings,mailKey:''},configured.request)).status,503)
  assert.equal(m.sends.length+configured.sends.length,0)
})
