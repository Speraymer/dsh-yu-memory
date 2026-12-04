import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blankChatStore, addChatEntry } from '../lib/chat.mjs'

test('host lifecycle filters synthetic turns, pairs visible replies and caches recall once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-memory-host-')), root = join(home, 'global-memory')
  mkdirSync(root)
  const project = join(home, 'project'), nested = join(project, 'nested'), alias = join(home, 'junction')
  mkdirSync(nested, { recursive: true }); symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const chat = blankChatStore()
  const old = addChatEntry(chat, { sessionId: 'old', user: 'Lin是我的好友', reply: '知道了', source: { kind: 'user', sessionId: 'old', messageId: 'old-1' }, now: Date.now() })
  writeFileSync(join(root, 'chat.json'), JSON.stringify(chat))
  const beforeHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let cleanup = []
  try {
    const { apply, canonicalProjectRoot, projectForAgent, projectForQuery } = await import('../index.js')
    const callbacks = new Map(), contexts = new Map(), registered = [], events = []
    const agent = { session: { header: { id: 'session-test', cwd: nested }, snapshotEvents: () => events }, ctx: {
      on(name, fn) { callbacks.set(name, fn); return () => callbacks.delete(name) },
      systemPrompt: { context(section) { contexts.set(section.name, section); return () => {} }, section() { return () => {} } },
      tools: { register(tool) { registered.push(tool); return () => {} } },
    } }
    const projects = [{ id: 'outer', root: canonicalProjectRoot(project) }, { id: 'inner', root: canonicalProjectRoot(nested) }]
    const companionRoot=join(home,'companion'),utvRoot=join(home,'utv')
    mkdirSync(companionRoot);mkdirSync(utvRoot)
    projects.push({id:'companion',root:canonicalProjectRoot(companionRoot),aliases:['Companion','软工项目']},{id:'utv',root:canonicalProjectRoot(utvRoot),aliases:['UTV','汽车黄教授']})
    assert.equal(projectForQuery('Companion 邮箱状态',projects),'companion')
    assert.equal(projectForQuery('软工项目的邮箱',projects),'companion')
    assert.equal(projectForQuery('UTV的进度',projects),'utv')
    assert.equal(projectForQuery('Companion和UTV的进度',projects,'inner'),null)
    assert.equal(projectForQuery('那个项目怎么样',projects),null)
    assert.equal(projectForQuery('companionship',projects),null)
    writeFileSync(join(root,'config.json'),JSON.stringify({projects}))
    writeFileSync(join(root,'store.json'),JSON.stringify({version:3,memories:[{id:'companion-mail',text:'Companion 邮箱仍待同学接手',kind:'state',subject:'shared',scope:'project',projectId:'companion',importance:.8,createdAt:new Date().toISOString(),sources:[{kind:'user',sessionId:'project-source',messageId:'m1'}]}],deleted:[]}))
    assert.equal(canonicalProjectRoot(alias), canonicalProjectRoot(project))
    assert.equal(projectForAgent(agent, projects), 'inner')
    if (process.platform === 'win32') assert.equal(canonicalProjectRoot(project.toUpperCase()), canonicalProjectRoot(project))
    assert.equal(projectForAgent({ session: { header: { cwd: home } } }, projects), null)
    const ctx = { agents: { list: () => [agent] }, get: () => undefined, webServer: { register: () => () => {} }, effect(fn) { const off = fn(); if (typeof off === 'function') cleanup.push(off) } }
    await apply(ctx)
    const user = { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Lin是我的谁' }] }
    events.push({ type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } }, { type: 'user/message', seq: 2, time: Date.now(), data: user })
    callbacks.get('agent/inbox/inserted')({ message: user })
    for (let i = 0; i < 100; i++) { contexts.get('chat-memory').text(); contexts.get('global-memory').text() }
    let persisted = JSON.parse(readFileSync(join(root, 'chat.json'), 'utf8'))
    assert.equal(persisted.entries.find((e) => e.id === old.id).hits, 1)
    assert.equal(JSON.parse(readFileSync(join(root, 'traces.json'), 'utf8')).traces.length, 1)
    callbacks.get('agent/inbox/inserted')({ message: { role: 'user', id: 'system', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'background job finished' }] } })
    events.push({ type: 'assistant/message', seq: 3, time: Date.now(), data: { turn: 1, message: { content: [{ type: 'reasoning', text: 'private internal text' }, { type: 'text', text: 'Lin是你的好友' }] } } })
    callbacks.get('agent/turn-stopping')()
    persisted = JSON.parse(readFileSync(join(root, 'chat.json'), 'utf8'))
    assert.equal(persisted.entries.length, 2)
    assert.equal(persisted.entries[1].user, 'Lin是我的谁'); assert.equal(persisted.entries[1].reply, 'Lin是你的好友')
    assert.equal(persisted.entries[1].source.seq, 2)
    callbacks.get('agent/inbox/inserted')({ message: { role: 'user', id: 'schedule', source: { kind: 'schedule' }, content: [{ type: 'text', text: '自动任务' }] } })
    assert.equal(contexts.get('chat-memory').text(), '')
    callbacks.get('agent/turn-stopping')()
    assert.equal(JSON.parse(readFileSync(join(root, 'chat.json'), 'utf8')).entries.length, 2)
    const projectUser={role:'user',id:'u2',source:{kind:'user'},content:[{type:'text',text:'Companion 邮箱状态'}]}
    events.push({type:'turn/start',seq:4,time:Date.now(),data:{turn:2}},{type:'user/message',seq:5,time:Date.now(),data:projectUser})
    agent.session.header.cwd=home
    callbacks.get('agent/inbox/inserted')({message:projectUser})
    assert.match(contexts.get('global-memory').text(),/Companion 邮箱仍待同学接手/)
    const remember=registered.find(tool=>tool.name==='remember_global')
    const rejected=await remember.execute({text:'Companion邮箱待接手',subject:'shared',kind:'state',scope:'project'}, {agent})
    assert.equal(rejected.ok,false)
    const explicit=await remember.execute({text:'Companion邮箱待接手',subject:'shared',kind:'state',scope:'project',projectId:'companion'}, {agent})
    assert.equal(explicit.ok,true)
    callbacks.get('agent/turn-stopping')()
    persisted=JSON.parse(readFileSync(join(root,'chat.json'),'utf8'))
    assert.equal(persisted.entries.at(-1).projectId,null)
  } finally {
    for (const off of cleanup.reverse()) off()
    if (beforeHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = beforeHome
  }
})
