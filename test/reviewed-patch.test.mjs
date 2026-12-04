import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareReviewedPatch } from '../scripts/apply-reviewed-memory.mjs'
import { createTokenizer, recall } from '../lib/core.mjs'

const root=mkdtempSync(join(tmpdir(),'dsh-reviewed-patch-'))
const hash=text=>createHash('sha256').update(text).digest('hex')
const source={kind:'user',sessionId:'session-fixture',messageId:'u1',seq:2,at:100,quote:'请撤销演示看门狗'}
const events=[{type:'user/message',seq:2,time:100,data:{id:'u1',role:'user',source:{kind:'user'},content:[{type:'text',text:'请撤销演示看门狗'}]}}]
function fixture(){
 const original={id:'old',text:'演示看门狗运行中',kind:'state',subject:'shared',scope:'global',createdAt:new Date(1).toISOString()}
 return {store:{version:2,memories:[original],deleted:[]},config:{autoEnrich:true},chat:{version:2,entries:[],deleted:[],tombstones:[]},patch:{updates:[{id:'old',expectedTextSha256:hash(original.text),set:{text:original.text,kind:'state',subject:'shared',scope:'project',projectId:'demo',factKey:'demo.watchdog',supersededBy:'new',sources:[source],source,needsReview:false}}],additions:[{id:'new',text:'演示看门狗已撤销',kind:'state',subject:'shared',scope:'project',projectId:'demo',factKey:'demo.watchdog',sources:[source],source,createdAt:new Date(100).toISOString(),as_of:new Date(100).toISOString(),needsReview:false}]},projects:[{id:'demo',root}]}
}
const prepare=x=>prepareReviewedPatch(x.store,x.config,x.chat,x.patch,x.projects,{loadEvents:()=>events})
test('reviewed patch verifies evidence, scopes old status, and never mutates its inputs',()=>{
 const x=fixture(),before=JSON.stringify(x),result=prepare(x)
 assert.equal(JSON.stringify(x),before);assert.equal(result.stats.verifiedSources,2)
 assert.equal(result.store.memories[1].supersedes,'old');assert.equal(result.config.autoEnrich,false)
 const options={threshold:0,maxChars:1000},tokenize=createTokenizer()
 assert.equal(recall(result.store,'演示看门狗',100,options,tokenize).selected.length,0)
 const hits=recall(result.store,'演示看门狗',100,options,tokenize,undefined,{projectId:'demo'}).selected
 assert.deepEqual(hits.map(x=>x.m.id),['new'])
})
test('reviewed patch fails closed on wrong hashes, forged source, or scope mismatch',()=>{
 let x=fixture();x.patch.updates[0].expectedTextSha256='wrong';assert.throws(()=>prepare(x),/SHA/)
 x=fixture();x.patch.additions[0].sources=[{...source,quote:'made up'}];assert.throws(()=>prepare(x),/来源校验失败/)
 x=fixture();x.patch.additions[0].projectId='not-registered';assert.throws(()=>prepare(x),/项目未注册/)
 x=fixture();x.patch.additions[0].subject='user';assert.throws(()=>prepare(x),/替代关系范围不一致/)
})
test('unknown sources stay review-only and existing tombstones are preserved',()=>{
 const x=fixture();x.patch.updates[0].set.sources=[{kind:'unknown'}];x.patch.updates[0].set.needsReview=true
 x.store.deleted=[{id:'forgotten',text:'青瓷蓝为测试数据',kind:'preference',subject:'user',scope:'global',deletedAt:'2026-01-01T00:00:00Z'}]
 const result=prepare(x)
 assert.equal(result.stats.unknownSources,1);assert.equal(result.store.memories[0].needsReview,true)
 assert.equal(result.store.deleted[0].tombstone,true)
 assert.ok(result.chat.tombstones.some(t=>t.memoryId==='forgotten'))
})
