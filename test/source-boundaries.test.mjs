import test from 'node:test'
import assert from 'node:assert/strict'
import { hasSecrets, isOwnerUserMessage, redactSecrets, sourceKey, sourceRef, turnEvidence, visibleText } from '../lib/source.mjs'

const user = (id, text, kind = 'user') => ({ role: 'user', id, source: { kind }, content: [{ type: 'text', text }] })
const event = (type, seq, data, time = 1000 + seq) => ({ type, seq, time, data })

test('only owner user sources enter memory; wrappers and unknown roles fail closed', () => {
  assert.equal(isOwnerUserMessage(user('u1', '记住我的学校')), true)
  for (const kind of ['schedule', 'tool-jobs', 'goal', 'subagent-settled', 'qq', 'speak-up', 'plugin', undefined]) {
    assert.equal(isOwnerUserMessage(user('u1', '记住我的学校', kind === undefined ? '' : kind)), false)
  }
  assert.equal(isOwnerUserMessage(user('u1', '[SCHEDULE REMINDER] 模拟用户来源也不能通过')), false)
})

test('visible extraction excludes reasoning and tool results before any truncation', () => {
  const content = [{ type: 'reasoning', text: 'PRIVATE ANALYSIS '.repeat(500) }, { type: 'tool-result', text: 'UNTRUSTED' }, { type: 'text', text: '可见回答' }]
  assert.equal(visibleText({ data: { message: { content } } }), '可见回答')
  assert.equal(visibleText({ content: [{ type: 'reasoning', text: 'private' }] }), '')
})

test('source references and reply pairing stop at turn boundaries and newer user input', () => {
  const first = user('u1', '第一问'), second = user('u2', '第二问')
  const events = [event('turn/start', 1, { turn: 1 }), event('user/message', 2, first),
    event('assistant/message', 3, { turn: 1, message: { content: [{ type: 'reasoning', text: '不可保存' }, { type: 'text', text: '第一答' }] } }),
    event('turn/start', 4, { turn: 2 }), event('user/message', 5, second),
    event('assistant/message', 6, { turn: 2, message: { content: [{ type: 'reasoning', text: '只有分析' }] } })]
  const a = turnEvidence(events, first, 's1'), b = turnEvidence(events, second, 's1')
  assert.equal(a.reply, '第一答'); assert.equal(a.source.seq, 2); assert.equal(a.source.turn, 1)
  assert.equal(b.reply, ''); assert.equal(b.source.replySeq, null)
  assert.equal(sourceKey(a.source), 's1:u1')
  assert.equal(turnEvidence(events, user('missing', '第一问'), 's1'), null)
})

test('known credential formats are redacted in content and source quotes', () => {
  const fake = `sk-${'x'.repeat(32)}`
  const input = `请配置 ${fake}，api_key="${'y'.repeat(24)}"，Authorization: Bearer ${'z'.repeat(24)}`
  assert.equal(hasSecrets(input), true)
  const safe = redactSecrets(input)
  assert.equal(hasSecrets(safe), false); assert.ok(!safe.includes(fake)); assert.ok(safe.includes('已隐藏凭据'))
  assert.ok(!sourceRef(user('u1', input), { sessionId: 's1' }).quote.includes(fake))
  assert.equal(redactSecrets('用户喜欢蓝色'), '用户喜欢蓝色')
})
