import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { migrateStore, validFactKey } from '../lib/core.mjs'
import { forgetChatMemory } from '../lib/chat.mjs'
import { hasSecrets, isOwnerUserMessage, messageOf, redactSecrets, visibleText } from '../lib/source.mjs'
import { readSessionEvents } from './migrate-memory.mjs'

const hash = (text) => createHash('sha256').update(text).digest('hex')
const parse = (file) => JSON.parse(readFileSync(file, 'utf8'))
const safe = (value) => typeof value === 'string' ? redactSecrets(value) : Array.isArray(value) ? value.map(safe) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key,item]) => [key,safe(item)])) : value
const atomic = (file,value) => { const temp=`${file}.${randomUUID()}.tmp`; writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx'}); renameSync(temp,file) }
function privateDirectory(path) {
  mkdirSync(path,{recursive:true,mode:0o700})
  if(process.platform==='win32') execFileSync('icacls.exe',[path,'/inheritance:r','/grant:r',`${process.env.USERDOMAIN}\\${process.env.USERNAME}:(OI)(CI)F`,'SYSTEM:(OI)(CI)F'],{windowsHide:true,stdio:'pipe'})
}
function canonical(path) {
  if(!isAbsolute(path)||!statSync(path).isDirectory()) throw new Error('项目根目录必须存在且为绝对目录')
  const actual=realpathSync.native(path); return process.platform==='win32'?actual.toLowerCase():actual
}
function within(parent,path) {const suffix=relative(parent,path);return !suffix||(!suffix.startsWith('..')&&!isAbsolute(suffix))}
function sessionLoader(sessionsRoot) {
  const dirs=readdirSync(sessionsRoot,{withFileTypes:true}).filter(d=>d.isDirectory()&&!/QQ(?:~5BF9~8BDD|对话)/i.test(d.name)).map(d=>d.name), cache=new Map()
  return sid=>{
    if(!/^[A-Za-z0-9_-]+$/.test(String(sid))) throw new Error('来源会话 ID 无效')
    if(!cache.has(sid)) { const file=dirs.map(d=>join(sessionsRoot,d,sid,'session.v4.jsonl.zstd')).find(existsSync);cache.set(sid,file?readSessionEvents(file):[]) }
    return cache.get(sid)
  }
}

export function prepareReviewedPatch(store,config,chat,patch,projects,{loadEvents}={}) {
  store=structuredClone(store); config=structuredClone(config); chat=structuredClone(chat)
  const records=[...(patch.updates||[]).map(row=>({...row.set,id:row.id})),...(patch.additions||[])]
  const ids=new Set(), errors=[], normalizedProjects=projects.map(p=>({id:String(p.id),root:canonical(p.root),...(p.aliases?{aliases:p.aliases}:{})}))
  if(new Set(normalizedProjects.map(p=>p.id)).size!==normalizedProjects.length||new Set(normalizedProjects.map(p=>p.root)).size!==normalizedProjects.length) throw new Error('项目 ID 和根目录必须唯一')
  for(const row of patch.updates||[]) {
    const old=store.memories.find(m=>m.id===row.id)
    if(!old||hash(old.text)!==row.expectedTextSha256) throw new Error(`原记忆正文 SHA 不匹配：${row.id}`)
  }
  for(const row of patch.additions||[]) if([...store.memories,...store.deleted||[]].some(m=>m.id===row.id)) throw new Error(`新增 ID 已存在：${row.id}`)
  let verifiedSources=0,unknownSources=0
  for(const row of records) {
    if(ids.has(row.id)) throw new Error('重复的修复 ID'); ids.add(row.id)
    if(hasSecrets(JSON.stringify(row))) throw new Error(`修复候选含未脱敏字段：${row.id}`)
    if(row.factKey) validFactKey(row.factKey)
    if(row.scope==='project'&&!normalizedProjects.some(p=>p.id===row.projectId)) throw new Error(`项目未注册：${row.projectId}`)
    for(const source of row.sources||[]) {
      if(source.kind==='unknown') {unknownSources++;if(!row.needsReview)throw new Error('未知来源必须标待核实');continue}
      if(!loadEvents) throw new Error('来源校验需要原始会话读取器')
      const events=loadEvents(source.sessionId)
      const event=events.find(e=>e.seq===source.seq&&messageOf(e)?.id===source.messageId)
      const valid=event&&(source.kind==='user'?event.type==='user/message'&&isOwnerUserMessage(event):source.kind==='assistant'&&event.type==='assistant/message')
      if(!valid||!source.quote||!visibleText(event).includes(source.quote)||event.time!==source.at) errors.push({id:row.id,sessionId:source.sessionId,seq:source.seq})
      else verifiedSources++
    }
  }
  if(errors.length) throw new Error(`来源校验失败：${JSON.stringify(errors)}`)
  migrateStore(store)
  for(const update of patch.updates||[]) {
    const old=store.memories.find(m=>m.id===update.id)
    Object.assign(old,update.set)
    old.tags=[...(update.set.aliases||[])]; old.entities=[...(update.set.aliases||[])]
    delete old.suggestedFactKey
    old.enrichment={status:'done',method:'reviewed-source-patch',updatedAt:new Date().toISOString()}
  }
  for(const addition of patch.additions||[]) store.memories.push({activation:.5,importance:.7,emotion:.2,related:[],tags:[...(addition.aliases||[])],entities:[...(addition.aliases||[])],...addition,at:addition.at||addition.as_of,updatedAt:addition.as_of,enrichment:{status:'done',method:'reviewed-source-patch'}})
  const byId=new Map(store.memories.map(m=>[m.id,m]))
  for(const memory of store.memories) if(memory.supersededBy) {
    const successor=byId.get(memory.supersededBy)
    if(!successor||successor.factKey!==memory.factKey||successor.scope!==memory.scope||successor.projectId!==memory.projectId||successor.subject!==memory.subject) throw new Error(`替代关系范围不一致：${memory.id}`)
    successor.supersedes=memory.id
  }
  config.projects=normalizedProjects;config.autoEnrich=false
  let scopedChat=0,unmappedChat=0
  for(const entry of chat.entries||[]) {
    const session=loadEvents(entry.sid).find(event=>event.type==='session')
    let cwd
    try {cwd=canonical(session?.cwd)} catch {}
    const project=cwd?normalizedProjects.filter(p=>within(p.root,cwd)).sort((a,b)=>b.root.length-a.root.length)[0]:null
    entry.projectId=project?.id||null
    entry.scope=project?'project':'session'
    if(project) {scopedChat++;delete entry.pendingProject}
    else {unmappedChat++;entry.pendingProject=true;entry.needsReview=true}
  }
  // Previously forgotten facts must not be automatically recreated from chat.
  for(const deleted of store.deleted||[]) forgetChatMemory(chat,deleted)
  return {store:safe(store),config:safe(config),chat:safe(chat),stats:{updated:patch.updates.length,added:patch.additions.length,verifiedSources,unknownSources,active:store.memories.length,needsReview:store.memories.filter(m=>m.needsReview).length,superseded:store.memories.filter(m=>m.supersededBy).length,deleted:store.deleted.length,projects:normalizedProjects.length,scopedChat,unmappedChat}}
}

export function applyReviewedDirectory(root,patchFile,projectsFile,sessionsRoot,{apply=false,offline=false,archiveRoot}={}) {
  root=realpathSync(root)
  if(apply&&!offline)throw new Error('应用前必须停用宿主，并显式传入 --offline')
  const prepared=prepareReviewedPatch(parse(join(root,'store.json')),parse(join(root,'config.json')),parse(join(root,'chat.json')),parse(patchFile),parse(projectsFile),{loadEvents:sessionLoader(sessionsRoot)})
  if(!apply)return {dryRun:true,...prepared.stats}
  if(!archiveRoot||!isAbsolute(archiveRoot))throw new Error('必须指定正常索引之外的绝对归档目录')
  const archive=resolve(archiveRoot,`reviewed-${new Date().toISOString().replace(/[:.]/g,'-')}-${randomUUID()}`)
  if(within(root,archive))throw new Error('归档不能位于正常索引内部')
  privateDirectory(archive); const files=join(archive,'files');mkdirSync(files)
  const manifest={version:1,type:'reviewed-memory-patch',root,files:[],stats:prepared.stats}
  for(const name of ['store.json','store.json.bak','config.json','config.json.bak','chat.json','chat.json.bak']) if(existsSync(join(root,name))) {
    copyFileSync(join(root,name),join(files,name)); manifest.files.push({name,sha256:hash(readFileSync(join(root,name)))})
  }
  writeFileSync(join(archive,'manifest.json'),JSON.stringify(manifest,null,2)+'\n')
  for(const [name,data] of Object.entries({store:prepared.store,config:prepared.config,chat:prepared.chat})) {
    atomic(join(root,`${name}.json`),data); atomic(join(root,`${name}.json.bak`),data)
  }
  return {dryRun:false,...prepared.stats,archive,hashes:Object.fromEntries(['store','config','chat'].map(name=>[name,hash(readFileSync(join(root,`${name}.json`)))]))}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2),get=flag=>args.includes(flag)?args[args.indexOf(flag)+1]:undefined
  try {console.log(JSON.stringify(applyReviewedDirectory(get('--root'),get('--patch'),get('--projects'),get('--sessions-root'),{apply:args.includes('--apply'),offline:args.includes('--offline'),archiveRoot:get('--archive-root')}),null,2))}
  catch(error){console.error(redactSecrets(error.message));process.exitCode=1}
}
