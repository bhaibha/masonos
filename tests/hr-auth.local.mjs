// Disposable local Supabase only. No production users or email recipients.
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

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
const pdf={id:randomUUID(),folder:'recruitment',kind:'offer',state:'draft',employee:'Fictional employee',
  title:'Offer letter',document_date:'2026-12-01',mime:'application/pdf',file_data:Buffer.from('%PDF-1.4 fixture').toString('base64')}
ok(await founder.db.from('hr_documents').insert(pdf))
for(const {db} of [staff,a,b]){
  assert.deepEqual(ok(await db.from('hr_documents').select('id')),[])
  assert.ok((await db.from('hr_documents').insert({...pdf,id:randomUUID()})).error)
}
assert.ok((await api(key).from('hr_documents').select('id')).error)
assert.equal(ok(await founder.db.from('hr_documents').update({state:'issued'}).eq('id',pdf.id).eq('revision',1).select('revision').single()).revision,2)
assert.deepEqual(ok(await founder.db.from('hr_documents').update({employee:'Changed'}).eq('id',pdf.id).select('id')),[])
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
