import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { blankChatStore, migrateChatStore } from '../lib/chat.mjs'
import { hasSecrets, isOwnerUserMessage, isSystemText, messageOf, redactSecrets, sourceKey, turnEvidence, visibleText } from '../lib/source.mjs'

const normalizePreview = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240)
const sanitize = (value) => typeof value === 'string' ? redactSecrets(value) : Array.isArray(value) ? value.map(sanitize) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)])) : value

export function readSessionEvents(file) {
  const buffer = readFileSync(file), events = []
  let offset = 0
  while (offset < buffer.length) {
    const result = zstdDecompressSync(buffer.subarray(offset), { info: true })
    if (!result.engine.bytesWritten) throw new Error('无法前进的压缩帧')
    offset += result.engine.bytesWritten
    events.push(...result.buffer.toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
  }
  return events
}

export function migrateLegacyChat(input, loadEvents, now = Date.now()) {
  const output = blankChatStore()
  output.deleted = sanitize(input.deleted || [])
  output.tombstones = sanitize(input.tombstones || [])
  const stats = { total: (input.entries || []).length, kept: 0, reconstructed: 0, system: 0, sensitive: 0, unknownSource: 0, reasoningRepliesReplaced: 0, sourceErrors: 0 }
  for (const old of input.entries || []) {
    let reason = null, events = [], evidence = null
    if (isSystemText(old.user)) reason = 'system'
    else if (hasSecrets(old.user) || hasSecrets(old.reply)) reason = 'sensitive'
    else if (old.source?.kind === 'user' && sourceKey(old.source) && !old.needsReview) {
      output.entries.push(sanitize(old)); stats.kept++; continue
    } else {
      try { events = loadEvents(old.sid) || [] } catch { stats.sourceErrors++ }
      const candidates = events.filter((event) => event.type === 'user/message' && isOwnerUserMessage(event) && normalizePreview(visibleText(event)) === old.user && (!event.time || event.time <= old.at + 1000))
      const source = candidates.sort((a, b) => Math.abs((a.time || 0) - old.at) - Math.abs((b.time || 0) - old.at))[0]
      if (source) evidence = turnEvidence(events, messageOf(source), old.sid)
      if (!evidence) reason = 'unknownSource'
    }
    if (reason) {
      stats[reason]++
      output.deleted.push({ ...sanitize(old), reply: '', needsReview: true, deletedAt: now, deletionReason: `legacy-${reason}` })
      continue
    }
    const oldReply = normalizePreview(old.reply)
    if (events.some((event) => event.type === 'assistant/message' && (messageOf(event)?.content || []).some((block) => block.type === 'reasoning' && normalizePreview(block.text) === oldReply))) stats.reasoningRepliesReplaced++
    output.entries.push({
      ...sanitize(old), user: redactSecrets(evidence.user).slice(0, 4000), reply: redactSecrets(evidence.reply).slice(0, 4000),
      source: evidence.source, needsReview: false, truncated: evidence.user.length > 4000 || evidence.reply.length > 4000,
      legacyExposureCount: old.hits || 0, hits: 0, uses: 0, lastHitAt: 0, lastUsedAt: 0, recallTurns: [], usedTurns: [],
    })
    stats.kept++; stats.reconstructed++
  }
  migrateChatStore(output)
  return { chat: output, stats }
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    const account = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
    execFileSync('icacls.exe', [path, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F'], { windowsHide: true, stdio: 'pipe' })
  }
}

function checkedChild(parent, path) {
  const suffix = relative(resolve(parent), resolve(path))
  if (!suffix || suffix.startsWith('..') || isAbsolute(suffix)) throw new Error('归档路径越界')
  return path
}

function atomicWrite(file, content) {
  const temp = `${file}.${randomUUID()}.tmp`
  writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' })
  renameSync(temp, file)
}

export function migrateDirectory(root, sessionsRoot, { apply = false, offline = false, archiveRoot = `${root}-quarantine` } = {}) {
  root = realpathSync(root)
  if (apply && !offline) throw new Error('应用迁移前必须停用宿主，并显式传入 --offline')
  const input = JSON.parse(readFileSync(join(root, 'chat.json'), 'utf8'))
  // QQ adapter conversations are third-party material, not owner dialogue.
  // Exclude the directory before opening any session file.
  const directories = sessionsRoot && existsSync(sessionsRoot) ? readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && !/QQ(?:~5BF9~8BDD|对话)/i.test(d.name)).map((d) => d.name) : []
  const cache = new Map()
  const loadEvents = (sid) => {
    if (!/^[A-Za-z0-9_-]+$/.test(String(sid))) return []
    if (!cache.has(sid)) {
      const file = directories.map((directory) => join(sessionsRoot, directory, String(sid), 'session.v4.jsonl.zstd')).find(existsSync)
      cache.set(sid, file ? readSessionEvents(file) : [])
    }
    return cache.get(sid)
  }
  const result = migrateLegacyChat(input, loadEvents)
  if (!apply) return { dryRun: true, ...result.stats }
  const archive = resolve(archiveRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`)
  const archiveRelative = relative(root, archive)
  if (!archiveRelative.startsWith('..') || archiveRelative === '..') throw new Error('隔离归档必须位于正常记忆目录之外')
  privateDirectory(archive)
  const originals = join(archive, 'files'); mkdirSync(originals)
  const names = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
  const manifest = { version: 1, root, files: [], backupsMoved: false, stats: result.stats }
  for (const name of names) {
    const source = checkedChild(root, join(root, name)), target = checkedChild(originals, join(originals, name))
    copyFileSync(source, target)
    manifest.files.push({ name, sha256: createHash('sha256').update(readFileSync(source)).digest('hex') })
  }
  writeFileSync(join(archive, 'manifest.json'), JSON.stringify(manifest, null, 2))
  const backups = checkedChild(root, join(root, 'backups'))
  if (existsSync(backups)) {
    renameSync(backups, checkedChild(archive, join(archive, 'backups')))
    manifest.backupsMoved = true
    writeFileSync(join(archive, 'manifest.json'), JSON.stringify(manifest, null, 2))
  }
  mkdirSync(backups, { recursive: true })
  for (const name of names.filter((name) => /\.json(?:\.bak)?$/.test(name))) {
    const file = join(root, name)
    let data
    try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new Error(`${name} 解析失败；原文件已保留于隔离归档`) }
    const value = /^chat\.json(?:\.bak)?$/.test(name) ? result.chat : sanitize(data)
    atomicWrite(file, JSON.stringify(value, null, 2) + '\n')
  }
  if (!names.includes('chat.json.bak')) atomicWrite(join(root, 'chat.json.bak'), JSON.stringify(result.chat, null, 2) + '\n')
  if (existsSync(join(root, 'diag.log'))) atomicWrite(join(root, 'diag.log'), redactSecrets(readFileSync(join(root, 'diag.log'), 'utf8')))
  writeFileSync(join(archive, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return { dryRun: false, ...result.stats, archive }
}

export function rollbackMigration(archive, { offline = false } = {}) {
  if (!offline) throw new Error('回滚前必须停用宿主，并显式传入 --offline')
  archive = realpathSync(archive)
  const manifest = JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8'))
  const root = realpathSync(manifest.root)
  const current = join(archive, `before-rollback-${randomUUID()}`)
  privateDirectory(current)
  for (const item of manifest.files) {
    const original = checkedChild(join(archive, 'files'), join(archive, 'files', item.name))
    if (createHash('sha256').update(readFileSync(original)).digest('hex') !== item.sha256) throw new Error('原文件校验失败，停止回滚')
  }
  for (const item of manifest.files) {
    const target = checkedChild(root, join(root, item.name))
    if (existsSync(target)) copyFileSync(target, checkedChild(current, join(current, item.name)))
    copyFileSync(join(archive, 'files', item.name), target)
  }
  if (manifest.backupsMoved && existsSync(join(archive, 'backups'))) {
    if (existsSync(join(root, 'backups'))) renameSync(checkedChild(root, join(root, 'backups')), checkedChild(current, join(current, 'backups')))
    renameSync(checkedChild(archive, join(archive, 'backups')), checkedChild(root, join(root, 'backups')))
  }
  return { restored: true, root, preservedCurrent: current }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2), get = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined
  try {
    if (get('--rollback')) console.log(JSON.stringify(rollbackMigration(get('--rollback'), { offline: args.includes('--offline') }), null, 2))
    else {
      const root = get('--root')
      if (!root || !isAbsolute(root)) throw new Error('用法：node scripts/migrate-memory.mjs --root <绝对记忆目录> [--sessions-root <会话目录>] [--apply --offline]')
      console.log(JSON.stringify(migrateDirectory(root, get('--sessions-root'), { apply: args.includes('--apply'), offline: args.includes('--offline'), archiveRoot: get('--archive-root') || `${root}-quarantine` }), null, 2))
    }
  } catch (error) { console.error(redactSecrets(error.message)); process.exitCode = 1 }
}
