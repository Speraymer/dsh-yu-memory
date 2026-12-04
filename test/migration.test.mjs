import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { migrateDirectory, migrateLegacyChat, readSessionEvents, rollbackMigration } from '../scripts/migrate-memory.mjs'

const user = { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '我的好友叫 Lin' }] }
const events = [
  { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, time: 2, data: user },
  { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, message: { content: [{ type: 'reasoning', text: 'private analysis' }, { type: 'text', text: '好的' }] } } },
]
const legacy = { version: 1, entries: [
  { id: 'good', sid: 'session-test', at: 5, user: '我的好友叫 Lin', reply: 'private analysis', hits: 999 },
  { id: 'system', sid: 'session-test', at: 6, user: '[SCHEDULE REMINDER] 来干活', reply: 'ok', hits: 100 },
  { id: 'secret', sid: 'session-test', at: 7, user: `sk-${'x'.repeat(32)}`, reply: '', hits: 30 },
  { id: 'unknown', sid: 'session-test', at: 8, user: '别人说的话', reply: '未核对', hits: 10 },
] }

test('legacy repair reconstructs visible replies and quarantines system, secret and unknown sources', () => {
  const { chat, stats } = migrateLegacyChat(legacy, () => events, 10)
  assert.equal(chat.entries.length, 1); assert.equal(chat.deleted.length, 3)
  assert.equal(chat.entries[0].reply, '好的'); assert.equal(chat.entries[0].source.seq, 2)
  assert.equal(chat.entries[0].hits, 0); assert.equal(chat.entries[0].legacyExposureCount, 999)
  assert.equal(stats.reasoningRepliesReplaced, 1)
  assert.equal(stats.system, 1); assert.equal(stats.sensitive, 1); assert.equal(stats.unknownSource, 1)
  assert.ok(!JSON.stringify(chat).includes('x'.repeat(32)))
})

test('multi-frame sessions, dry-run immutability, recoverable apply and rollback', () => {
  // Test artifacts are retained; no irreversible filesystem cleanup is performed.
  const directory = mkdtempSync(join(tmpdir(), 'dsh-memory-migration-'))
  const root = join(directory, 'global-memory'), sessions = join(directory, 'sessions')
  mkdirSync(join(root, 'backups'), { recursive: true })
  mkdirSync(join(sessions, 'workspace', 'session-test'), { recursive: true })
  const source = join(sessions, 'workspace', 'session-test', 'session.v4.jsonl.zstd')
  writeFileSync(source, Buffer.concat(events.map((e) => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n')))))
  assert.deepEqual(readSessionEvents(source), events)
  const original = JSON.stringify(legacy)
  writeFileSync(join(root, 'chat.json'), original); writeFileSync(join(root, 'chat.json.bak'), original)
  writeFileSync(join(root, 'backups', 'old-chat.json'), original)
  const dry = migrateDirectory(root, sessions)
  assert.equal(dry.dryRun, true); assert.equal(readFileSync(join(root, 'chat.json'), 'utf8'), original)
  assert.throws(() => migrateDirectory(root, sessions, { apply: true }), /offline/)
  const applied = migrateDirectory(root, sessions, { apply: true, offline: true })
  assert.equal(applied.dryRun, false)
  assert.ok(!readFileSync(join(root, 'chat.json'), 'utf8').includes('x'.repeat(32)))
  assert.ok(!readFileSync(join(root, 'chat.json.bak'), 'utf8').includes('x'.repeat(32)))
  assert.equal(existsSync(join(root, 'backups', 'old-chat.json')), false)
  assert.equal(readFileSync(join(applied.archive, 'files', 'chat.json'), 'utf8'), original)
  rollbackMigration(applied.archive, { offline: true })
  assert.equal(readFileSync(join(root, 'chat.json'), 'utf8'), original)
  assert.equal(readFileSync(join(root, 'backups', 'old-chat.json'), 'utf8'), original)
})

test('migration excludes QQ adapter session files before opening them', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-memory-qq-exclusion-'))
  const root = join(directory, 'global-memory'), sessions = join(directory, 'sessions')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(sessions, '--workspace-QQ~5BF9~8BDD--', 'session-test'), { recursive: true })
  writeFileSync(join(root, 'chat.json'), JSON.stringify({ entries: [legacy.entries[0]] }))
  // An invalid frame would raise sourceErrors if opened at all.
  writeFileSync(join(sessions, '--workspace-QQ~5BF9~8BDD--', 'session-test', 'session.v4.jsonl.zstd'), 'not-zstd')
  const result = migrateDirectory(root, sessions)
  assert.equal(result.unknownSource, 1)
  assert.equal(result.sourceErrors, 0)
  assert.equal(result.kept, 0)
})
