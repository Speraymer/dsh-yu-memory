export const GRAPH_SOURCE = 'plugin:dsh-yu-memory-graph'

export function messageOf(value) {
  if (!value || typeof value !== 'object') return value
  if (value.message) return messageOf(value.message)
  if (value.payload) return messageOf(value.payload)
  if (value.data) return messageOf(value.data)
  return value
}

export function sourceKindOf(value) { return String(messageOf(value)?.source?.kind || '') }
export function isGraphInjected(value) { return sourceKindOf(value) === GRAPH_SOURCE }

export function visibleText(value) {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(visibleText).filter(Boolean).join('\n')
  if (value.type && value.type !== 'text' && !value.message && !value.data && !value.payload) return ''
  if (typeof value.text === 'string') return value.text
  const message = messageOf(value)
  return message !== value ? visibleText(message) : visibleText(value.content)
}

const CREDENTIAL_LABEL = String.raw`(?:smtp[_ -]?(?:password|auth(?:orization)?[_ -]?code)|(?:SMTP|邮箱|客户端)?授权码|api[_ -]?key|access[_ -]?token|password|passwd|secret|密码|密钥)`
const SECRET_PATTERNS = [
  /\b(?:sk|ghp|github_pat|glpat|xox[baprs])[-_][A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}={0,2}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  new RegExp(String.raw`(${CREDENTIAL_LABEL}[ \t]*[=:：]?[ \t]*\r?\n(?:[ \t]*\x60{3}[^\r\n]*\r?\n)?[ \t]*)[^\r\n]+`, 'gi'),
  new RegExp(String.raw`(${CREDENTIAL_LABEL}[ \t]*[=:：][ \t]*["']?)[^\s"'\x60,;，；]+`, 'gi'),
]

export function redactSecrets(text) {
  let result = String(text || '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[已隐藏私钥]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[已隐藏凭据]@')
  for (const pattern of SECRET_PATTERNS) result = result.replace(pattern, (_match, prefix) => typeof prefix === 'string' ? `${prefix}[已隐藏凭据]` : '[已隐藏凭据]')
  return result
}
export function hasSecrets(text) { return redactSecrets(text) !== String(text || '') }

export function isSystemText(text) {
  return /^(?:\[SCHEDULE REMINDER\]|Background subagent\b|background job\b|<goal_(?:round|blocked)>|<system-reminder>|system-reminder|【QQ 群外部内容|<QQ_GROUP_CONTENT>|【(?:系统|全局记忆|对话记忆|可能值得记进长期记忆)|忽然想起来了 —— 不知道这会儿在忙什么，去看看他。)/i.test(String(text || '').trim())
}

export function isOwnerUserMessage(value) {
  const message = messageOf(value)
  return message?.source?.kind === 'user' && (!message.role || message.role === 'user') && !!visibleText(message).trim() && !isSystemText(visibleText(message))
}

export function sourceRef(value, { sessionId, seq, turn, at = Date.now() } = {}) {
  const message = messageOf(value)
  return {
    kind: sourceKindOf(value), sessionId: String(sessionId || ''),
    messageId: message?.id || null,
    seq: Number.isFinite(seq ?? value?.seq) ? (seq ?? value.seq) : null,
    turn: Number.isFinite(turn) ? turn : null,
    at: Number.isFinite(value?.time) ? value.time : at,
    quote: redactSecrets(visibleText(message)).slice(0, 4000),
  }
}

export function sourceKey(source) {
  if (!source?.sessionId) return ''
  const key = source.messageId || (Number.isFinite(source.seq) ? `seq:${source.seq}` : '')
  return key ? `${source.sessionId}:${key}` : ''
}

/** Pair a visible response only with the user message and turn that produced it. */
export function turnEvidence(events, userMessage, sessionId) {
  const message = messageOf(userMessage)
  if (!isOwnerUserMessage(message) || !message.id) return null
  const index = events.findLastIndex((event) => event.type === 'user/message' && messageOf(event)?.id === message.id)
  if (index < 0) return null
  let turn = null
  for (let i = index; i >= 0; i--) if (events[i].type === 'turn/start') { turn = (events[i].data || events[i].payload)?.turn; break }
  let reply = '', replySeq = null
  for (let i = index + 1; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'turn/start' || (event.type === 'user/message' && isOwnerUserMessage(event))) break
    if (event.type !== 'assistant/message') continue
    const data = event.data || event.payload || {}
    if (turn != null && data.turn != null && data.turn !== turn) continue
    const text = visibleText(data)
    if (text) { reply = text; replySeq = event.seq ?? null }
  }
  return { user: visibleText(message), reply, source: { ...sourceRef(events[index], { sessionId, turn }), replySeq } }
}
