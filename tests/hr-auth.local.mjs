// Disposable local Supabase only. No production users or email recipients.
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { createServer } from 'vite'
import { sendHrEmail } from '../supabase/functions/send-hr-email/handler.ts'
import { emptyFields, templates, readAttachment } from '../src/pages/admin/hr/model.ts'

const url = 'http://127.0.0.1:54321'
const opts={auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false}}
const api=key=>createClient(url,key,opts)
const admin=api(process.env.SERVICE_ROLE_KEY), key=process.env.ANON_KEY
function ok(result) { if(result.error) throw Error(result.error.message);return result.data }
async function user(role) {
  const email=randomUUID()+'@example.test',password=randomUUID()+'aA!'
  const data=ok(await admin.auth.admin.createUser({email,password,email_confirm:true}))
  ok(await admin.from('profiles').update({role}).eq('id',data.user.id))
  const db=api(key)
  ok(await db.auth.signInWithPassword({email,password}))
  return {db,id:data.user.id,email,password}
}
function totp(secret) {
  const digits='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits=[...secret.toUpperCase().replace(/=+$/,'')].map(c=>digits.indexOf(c).toString(2).padStart(5,'0')).join('')
  const bytes=Buffer.from(bits.match(/.{8}/g).map(b=>parseInt(b,2)))
  const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)))
  const hash=createHmac('sha1',bytes).update(counter).digest()
  return ((hash.readUInt32BE(hash[19]&15)&0x7fffffff)%1000000).toString().padStart(6,'0')
}
const founder=await user('founder'), staff=await user('supervisor'), a=await user('client'), b=await user('client')
const p1=randomUUID(),p2=randomUUID()
ok(await admin.from('projects').insert([{id:p1,name:'Fixture One'},{id:p2,name:'Fixture Two'}]))
ok(await admin.from('client_projects').insert([{user_id:a.id,project_id:p1},{user_id:b.id,project_id:p2}]))
const visible=async(db)=>ok(await db.from('v_client_project').select('project_id')).map(p=>p.project_id)
assert.deepEqual(await visible(a.db),[p1]);assert.deepEqual(await visible(b.db),[p2])
const vite = await createServer({server:{middlewareMode:true},appType:'custom'})
let attachment
try {
  const {renderPdf}=await vite.ssrLoadModule('/src/pages/admin/hr/pdf.ts')
  const fields={...emptyFields(),employee:'Fixture Employee',designation:'Engineer',signer:'Fixture Founder',
    start:'2025-01-01',end:'2026-11-30',basic:'15200.20',notes:'Project delivery and site supervision.'}
  for(const kind of Object.keys(templates)){
    attachment=await readAttachment(renderPdf(kind,fields,false))
    assert.equal(attachment.mime,'application/pdf')
    assert.ok(Buffer.from(attachment.file_data,'base64').includes(Buffer.from('%%EOF')))
  }
  attachment=await readAttachment(renderPdf('offer',fields,false))
} finally {await vite.close()}
const pdf={id:randomUUID(),folder:'recruitment',kind:'offer',state:'draft',employee:'Fictional employee',
  title:'Offer letter',document_date:'2026-12-01',...attachment}
ok(await founder.db.from('hr_documents').insert(pdf))
const upload={...pdf,id:randomUUID(),folder:'training',kind:'upload',state:'filed',title:'signed.pdf'}
ok(await founder.db.from('hr_documents').insert(upload))
assert.equal(ok(await founder.db.from('hr_documents').select('file_data').eq('id',upload.id).single()).file_data,pdf.file_data)
for(const {db} of [staff,a,b]){
  assert.deepEqual(ok(await db.from('hr_documents').select('id')),[])
  assert.ok((await db.from('hr_documents').insert({...pdf,id:randomUUID()})).error)
}
assert.ok((await api(key).from('hr_documents').select('id')).error)
assert.equal(ok(await founder.db.from('hr_documents').update({state:'issued'}).eq('id',pdf.id).eq('revision',1).select('revision').single()).revision,2)
assert.deepEqual(ok(await founder.db.from('hr_documents').update({employee:'Changed'}).eq('id',pdf.id).select('id')),[])
let submitted=0
const transport=async(input,options)=>{
  if(input==='https://api.resend.com/emails') {
    const mail=JSON.parse(options.body)
    assert.equal(mail.attachments[0].content,pdf.file_data)
    submitted++
    return Response.json({id:'test-receipt'})
  }
  return fetch(input,options)
}
async function submitFrom(db) {
  const session=ok(await db.auth.getSession()).session
  const req=new Request(url,{method:'POST',headers:{Authorization:'Bearer '+session.access_token},
    body:JSON.stringify({documentId:pdf.id,recipient:'fixture@example.test',message:'Reviewed attachment'})})
  return sendHrEmail(req,{url,anon:key,service:process.env.SERVICE_ROLE_KEY,mailKey:'simulation'},transport)
}
assert.equal((await submitFrom(staff.db)).status,403)
assert.equal((await submitFrom(founder.db)).status,200)
assert.equal((await submitFrom(founder.db)).status,200)
assert.equal(submitted,1)
const factor=ok(await a.db.auth.mfa.enroll({factorType:'totp'}))
ok(await a.db.auth.mfa.challengeAndVerify({factorId:factor.id,code:totp(factor.totp.secret)}))
ok(await a.db.auth.signOut({scope:'local'}))
ok(await a.db.auth.signInWithPassword({email:a.email,password:a.password}))
assert.deepEqual(await visible(a.db),[])
const level=ok(await a.db.auth.mfa.getAuthenticatorAssuranceLevel())
assert.equal(level.currentLevel,'aal1');assert.equal(level.nextLevel,'aal2')
// The enrolment code was already used; wait until the authenticator advances.
await new Promise(resolve=>setTimeout(resolve,30500-Date.now()%30000))
ok(await a.db.auth.mfa.challengeAndVerify({factorId:factor.id,code:totp(factor.totp.secret)}))
assert.deepEqual(await visible(a.db),[p1])
ok(await admin.from('client_projects').delete().eq('user_id',a.id))
assert.deepEqual(await visible(a.db),[])
ok(await admin.from('profiles').update({is_active:false}).eq('id',b.id))
assert.deepEqual(await visible(b.db),[])
ok(await admin.from('profiles').update({is_active:false}).eq('id',founder.id))
assert.deepEqual(ok(await founder.db.from('hr_documents').select('id')),[])
console.log('Passed local Auth, MFA, two-project visibility, revocation, deactivation and founder document controls.')
