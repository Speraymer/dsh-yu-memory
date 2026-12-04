import test from 'node:test'
import assert from 'node:assert/strict'
import { blankStore, createTokenizer, finishEnrichment, forget, recall, remember, validFactKey } from '../lib/core.mjs'
import { hasSecrets, redactSecrets } from '../lib/source.mjs'
const tokenize=createTokenizer('项目\n验证\n用户\n资料\n')
const base={text:'项目验证完成。',kind:'event',subject:'world',scope:'project',projectId:'lab',factKey:'lab.check.20261111'}
test('event date keys remain exact; malformed keys fail visibly before mutation',()=>{
 const store=blankStore();assert.equal(validFactKey('lab.check.2026-11-11'),'lab.check.2026-11-11')
 const good=remember(store,base,{tokenize});assert.equal(good.ok,true);assert.equal(good.memory.factKey,base.factKey)
 for(const key of ['justone','lab..check','lab.key=bad','lab.2026 check','lab.'+'x'.repeat(100)]){
  const before=JSON.stringify(store),result=remember(store,{...base,factKey:key},{tokenize});assert.equal(result.ok,false,key);assert.match(result.message,/事实键/);assert.equal(JSON.stringify(store),before)
 }
})
test('explicit credential labels, short passwords, multiline and transport formats are redacted idempotently',()=>{
 const samples=[['SMTP授权码：syntheticAuthCode12345678','syntheticAuthCode12345678'],['密码：482691','482691'],['密码\nshortPW','shortPW'],['password:\n```text\nSyntheticPass987\n```','SyntheticPass987'],['https://alice:SyntheticPass@example.test/a','SyntheticPass'],['Authorization: Bearer '+'x'.repeat(25),'x'.repeat(25)],['eyJ'+'A'.repeat(15)+'.'+'B'.repeat(15)+'.'+'C'.repeat(15),'A'.repeat(15)],['-----BEGIN PRIVATE KEY-----\nsynthetic-private-material\n-----END PRIVATE KEY-----','synthetic-private-material']]
 for(const [raw,secret]of samples){const safe=redactSecrets(raw);assert.ok(!safe.includes(secret),raw);assert.equal(redactSecrets(safe),safe);assert.equal(hasSecrets(safe),false)}
 assert.equal(redactSecrets('用户喜欢蓝色，学号1234567'),'用户喜欢蓝色，学号1234567')
})
test('core identifiers reject credentials; all persisted metadata and source quotes are sanitized',()=>{
 const secret='sk-'+'Z'.repeat(30)
 for(const bad of [{factKey:'lab.'+secret},{projectId:secret}]){
  const store=blankStore(),result=remember(store,{...base,...bad},{tokenize});assert.equal(result.ok,false);assert.match(result.message,/凭据|事实键/);assert.ok(!JSON.stringify(store).includes(secret))
 }
 const store=blankStore(),result=remember(store,{...base,tags:['SMTP授权码：SyntheticSecretTag'],entities:['密码：246810'],related:['https://alice:SyntheticUrlPass@example.test'],fromChat:secret},{tokenize,sessionId:secret,source:{kind:'user',sessionId:secret,messageId:secret,quote:'密码\nSyntheticQuotePass'}})
 assert.equal(result.ok,true);const saved=JSON.stringify(store)
 for(const forbidden of [secret,'SyntheticSecretTag','246810','SyntheticUrlPass','SyntheticQuotePass'])assert.ok(!saved.includes(forbidden),forbidden)
})
test('enrichment rejects invalid identity before updating metadata and strips secrets on success/failure',()=>{
 const store=blankStore(),memory=remember(store,{...base,factKey:undefined},{tokenize}).memory
 assert.equal(finishEnrichment(store,memory.id,{ok:true,factKey:'bad key',related:['should-not-appear']}),true)
 assert.equal(memory.enrichment.status,'failed');assert.deepEqual(memory.related,[])
 finishEnrichment(store,memory.id,{ok:true,factKey:'lab.event.20261111',related:['密码：246810']})
 assert.equal(memory.factKey,'lab.event.20261111');assert.ok(!JSON.stringify(memory).includes('246810'))
 finishEnrichment(store,memory.id,{ok:false,error:'SMTP授权码：SyntheticErrorSecret'});assert.ok(!JSON.stringify(memory).includes('SyntheticErrorSecret'))
})
test('unreviewed migrated memory is excluded from ordinary and historical recall by default',()=>{
 const store=blankStore(),m=remember(store,base,{tokenize}).memory;m.needsReview=true
 assert.deepEqual(recall(store,'项目验证',Date.now(),{},tokenize,undefined,{projectId:'lab'}).selected,[])
 assert.deepEqual(recall(store,'以前项目验证',Date.now(),{},tokenize,undefined,{projectId:'lab'}).selected,[])
 assert.equal(recall(store,'项目验证',Date.now(),{},tokenize,undefined,{projectId:'lab',includeNeedsReview:true}).selected[0]?.m.id,m.id)
})
test('an explicit historical ID forgets only its subject and project lineage',()=>{
 const store=blankStore(),old=remember(store,base,{tokenize}).memory
 const current=remember(store,{...base,text:'项目验证结论修正。'},{tokenize}).memory
 const other=remember(store,{...base,projectId:'other'},{tokenize}).memory
 const global=remember(store,{...base,scope:'global'},{tokenize}).memory
 const result=forget(store,old.id,tokenize)
 assert.equal(result.ok,true);assert.deepEqual(new Set(result.affectedIds),new Set([old.id,current.id]))
 assert.deepEqual(new Set(store.memories.map(m=>m.id)),new Set([other.id,global.id]))
})
