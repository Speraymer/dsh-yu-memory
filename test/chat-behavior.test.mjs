import test from 'node:test'
import assert from 'node:assert/strict'
import { addChatEntry, blankChatStore, decayChat, deleteChatEntry, forgetChatMemory, markChatUsed, migrateChatStore, promotionCandidates, recallChat, recordChatRecall, restoreChatEntry, restoreChatMemory } from '../lib/chat.mjs'

const day = 86400000, now = 1_800_000_000_000
const tokenize = (s) => s.toLowerCase().match(/[a-z]+|[\u4e00-\u9fff]/g) || []
const source = (id) => ({ kind: 'user', sessionId: 's', messageId: id, seq: 1, turn: 1, at: now })
const add = (store, id, overrides = {}) => addChatEntry(store, { sessionId: 's', user: '我的好友叫 Lin', reply: '知道了', source: source(id), now, ...overrides })

test('trusted source is mandatory, credentials redacted, full source survives preview length', () => {
  const store = blankChatStore()
  assert.equal(add(store, 'a', { source: { ...source('a'), kind: 'qq' } }), null)
  assert.equal(add(store, 'a', { user: '[SCHEDULE REMINDER] 要记住' }), null)
  const text = '用户原文'.repeat(200) + ` sk-${'x'.repeat(32)}`
  const entry = add(store, 'a', { user: text })
  assert.ok(entry.user.length > 240); assert.ok(!entry.user.includes('x'.repeat(32)))
  assert.equal(add(store, 'a'), null)
  assert.equal(add(store, 'b')?.source.messageId, 'b')
})

test('retrieval is pure, exposure once per turn, exposure does not promote or refresh decay', () => {
  const store = blankChatStore(), e = add(store, 'a')
  const first = recallChat(store, 'Lin', now, undefined, tokenize)
  for (let i = 0; i < 100; i++) recallChat(store, 'Lin', now, undefined, tokenize)
  assert.equal(e.hits, 0)
  for (let i = 0; i < 100; i++) recordChatRecall(first.selected, 's:turn1', now)
  assert.equal(e.hits, 1); assert.equal(e.uses, 0)
  assert.deepEqual(promotionCandidates(store, { selectedIds: [e.id] }), [])
  decayChat(store, now + 3 * day)
  assert.equal(e.activation, 0.5)
  for (const turn of ['1', '2', '3']) markChatUsed(store, [e.id], turn, now + 3 * day)
  markChatUsed(store, [e.id], '3', now + 3 * day)
  assert.equal(e.uses, 3)
  decayChat(store, now + 6 * day)
  assert.equal(e.activation, 0.5)
  assert.equal(promotionCandidates(store, { selectedIds: [e.id] }).length, 1)
  assert.deepEqual(promotionCandidates(store), [])
})

test('soft deletion and long-memory forgetting block recreation and allow explicit restore', () => {
  const store = blankChatStore(), e = add(store, 'a')
  assert.equal(deleteChatEntry(store, e.id), true)
  assert.equal(store.deleted.length, 1); assert.equal(store.entries.length, 0)
  assert.equal(add(store, 'b'), null)
  assert.equal(restoreChatEntry(store, e.id).ok, true)
  const memory = { id: 'm1', text: '用户的好友叫 Lin', source: e.source, fromChat: e.id }
  assert.equal(forgetChatMemory(store, memory), 1)
  assert.equal(restoreChatEntry(store, e.id).ok, false)
  assert.equal(add(store, 'b'), null)
  restoreChatMemory(store, 'm1')
  assert.equal(store.entries.length, 1)
})

test('legacy unknown sources stay out of retrieval; project boundaries are enforced', () => {
  const store = { version: 1, entries: [{ id: 'old', sid: 's', user: 'Lin', reply: 'internal', at: now }] }
  assert.equal(migrateChatStore(store), true)
  assert.deepEqual(recallChat(store, 'Lin', now, undefined, tokenize).selected, [])
  add(store, 'project', { projectId: 'alpha' })
  assert.equal(recallChat(store, 'Lin', now, undefined, tokenize, { projectId: 'beta' }).selected.length, 0)
  assert.equal(recallChat(store, 'Lin', now, undefined, tokenize, { projectId: 'alpha' }).selected.length, 1)
})

test('capacity eviction remains recoverable instead of destroying entries', () => {
  const store = blankChatStore()
  for (let i = 0; i < 15; i++) add(store, String(i), { user: `fact ${i}`, now: now + i, policy: { perSession: 10, total: 50 } })
  assert.equal(store.entries.length, 10); assert.equal(store.deleted.length, 5)
  assert.equal(store.deleted[0].deletionReason, 'capacity')
  assert.equal(restoreChatEntry(store, store.deleted[0].id).ok, true)
})
