// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const IM_CHANNEL_CAPABILITY = 'im-channel-v1' as const

export const IM_CHANNEL_REQUIRED_DISPATCH_ACTIONS = [
  'im.capabilities.get',
  'im.connection.probe',
] as const

export const IM_CHANNEL_DISPATCH_ACTIONS = [
  'im.capabilities.get',
  'im.connection.probe',
  'im.message.send',
  'im.message.history',
  'im.conversation.recent',
  'im.directory.search-users',
  'im.directory.get-users',
] as const

export type IMChannelDispatchAction = typeof IM_CHANNEL_DISPATCH_ACTIONS[number]

export const imPeerActions = {
  capabilitiesGet: 'im.capabilities.get',
  connectionProbe: 'im.connection.probe',
  messageSend: 'im.message.send',
  messageHistory: 'im.message.history',
  conversationRecent: 'im.conversation.recent',
  directorySearchUsers: 'im.directory.search-users',
  directoryGetUsers: 'im.directory.get-users',
} as const

export type IMPeerAction = typeof imPeerActions[keyof typeof imPeerActions]

export const imErrorKinds = [
  'authentication-required',
  'unavailable',
  'rate-limited',
  'timeout',
  'invalid-request',
  'invalid-response',
  'unsupported',
  'budget-exceeded',
  'aborted',
] as const

export type IMErrorKind = typeof imErrorKinds[number]

const imErrorKindSet: ReadonlySet<string> = new Set(imErrorKinds)

const statusForKind: Record<IMErrorKind, number> = {
  'authentication-required': 401,
  'unavailable': 503,
  'rate-limited': 429,
  'timeout': 504,
  'invalid-request': 400,
  'invalid-response': 502,
  'unsupported': 501,
  'budget-exceeded': 413,
  'aborted': 499,
}

export const imErrorCode = (kind: IMErrorKind): string => `im.${kind}`

export interface IMErrorDetails {
  channel?: string
  providerCode?: string
  retryable?: boolean
}

export class IMChannelError extends Error {
  readonly kind: IMErrorKind
  readonly code: string
  readonly status: number
  readonly channel?: string
  readonly providerCode?: string
  readonly retryable?: boolean

  constructor(kind: IMErrorKind, message: string, details?: IMErrorDetails) {
    super(message)
    this.name = 'IMChannelError'
    this.kind = kind
    this.code = imErrorCode(kind)
    this.status = statusForKind[kind]
    if (details?.channel !== undefined) this.channel = details.channel
    if (details?.providerCode !== undefined) this.providerCode = details.providerCode
    if (details?.retryable !== undefined) this.retryable = details.retryable
  }
}

export function isIMErrorKind(value: unknown): value is IMErrorKind {
  return typeof value === 'string' && imErrorKindSet.has(value)
}

export function readIMChannelErrorKind(error: unknown): IMErrorKind | undefined {
  if (error instanceof IMChannelError) return error.kind
  if (!error || typeof error !== 'object') return undefined
  const record = error as { kind?: unknown; code?: unknown }
  if (isIMErrorKind(record.kind)) return record.kind
  if (typeof record.code === 'string' && record.code.startsWith('im.')) {
    const suffix = record.code.slice(3)
    if (isIMErrorKind(suffix)) return suffix
  }
  return undefined
}

export const knownIMChannelTypes = ['welink', 'feishu'] as const
export type KnownIMChannelType = typeof knownIMChannelTypes[number]
export type IMChannelType = KnownIMChannelType | (string & {})

export const imChannelTypePattern = /^[a-z][a-z0-9-]{0,31}$/
export const imConnectionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
export const imIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/

export interface IMConnectionRef {
  channel: IMChannelType
  connectionId: string
  tenantId?: string
}

export interface IMConversationScope {
  channel: IMChannelType
  connectionId: string
  conversationId: string
}

export interface IMMessageScope extends IMConversationScope {
  messageId: string
}

export const imConversationKey = (scope: IMConversationScope): string =>
  JSON.stringify([scope.channel, scope.connectionId, scope.conversationId])

export const imMessageKey = (scope: IMMessageScope): string =>
  JSON.stringify([scope.channel, scope.connectionId, scope.conversationId, scope.messageId])

export type IMIdentityKind = 'user' | 'app' | 'bot' | 'system' | 'unknown'

export interface IMIdentity {
  kind: IMIdentityKind
  id: string
  displayName?: string
  idKind?: string
  appId?: string
}

export type IMTarget =
  | { type: 'user'; id: string }
  | { type: 'group'; id: string }

export type IMConversationType = 'user' | 'group'

export interface IMConversation {
  channel: IMChannelType
  connectionId: string
  conversationId: string
  type: IMConversationType
  title?: string
}

export interface IMMessageReference {
  messageId: string
  sender?: IMIdentity
  textSnapshot?: string
}

export type IMRecallState = 'active' | 'recalled' | 'unknown'

export interface IMTextContent {
  kind: 'text'
  text: string
}

export interface IMRichTextContent {
  kind: 'rich-text'
  text: string
}

export interface IMMediaContent {
  kind: 'image' | 'file' | 'media'
  text?: string
  mediaRef?: string
}

export interface IMUnsupportedContent {
  kind: 'unsupported'
  reason: string
  fallbackText?: string
}

export interface IMMalformedContent {
  kind: 'malformed'
  reason: string
}

export type IMMessageContent =
  | IMTextContent
  | IMRichTextContent
  | IMMediaContent
  | IMUnsupportedContent
  | IMMalformedContent

export interface IMMessage {
  messageId: string
  conversationId: string
  channel: IMChannelType
  connectionId: string
  sender: IMIdentity
  createdAtMs?: number
  rawMessageType: string
  content: IMMessageContent
  recallState: IMRecallState
  mentions?: IMIdentity[]
  replyTo?: IMMessageReference
  rawContent?: string
}

export type IMCursorDirection = 'older' | 'newer'

export interface IMBoundCursorPayload {
  v: 1
  channel: IMChannelType
  connectionId: string
  conversationId: string
  direction: IMCursorDirection
  token: string
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const base64Lookup = new Map<string, number>([...base64Alphabet].map((char, index) => [char, index]))

function toBase64Url(bytes: Uint8Array): string {
  let output = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!
    const b = index + 1 < bytes.length ? bytes[index + 1]! : 0
    const c = index + 2 < bytes.length ? bytes[index + 2]! : 0
    const triple = (a << 16) | (b << 8) | c
    output += base64Alphabet[(triple >> 18) & 0x3f]!
    output += base64Alphabet[(triple >> 12) & 0x3f]!
    if (index + 1 < bytes.length) output += base64Alphabet[(triple >> 6) & 0x3f]!
    if (index + 2 < bytes.length) output += base64Alphabet[triple & 0x3f]!
  }
  return output
}

function fromBase64Url(encoded: string): Uint8Array {
  if (!encoded || encoded.length % 4 === 1) throw new IMChannelError('invalid-request', 'invalid IM history cursor encoding')
  const bytes: number[] = []
  for (let index = 0; index < encoded.length; index += 4) {
    const c0 = base64Lookup.get(encoded[index]!)
    const c1 = base64Lookup.get(encoded[index + 1]!)
    const c2 = index + 2 < encoded.length ? base64Lookup.get(encoded[index + 2]!) : undefined
    const c3 = index + 3 < encoded.length ? base64Lookup.get(encoded[index + 3]!) : undefined
    if (c0 === undefined || c1 === undefined || (index + 2 < encoded.length && c2 === undefined) || (index + 3 < encoded.length && c3 === undefined)) {
      throw new IMChannelError('invalid-request', 'invalid IM history cursor characters')
    }
    const triple = (c0 << 18) | (c1 << 12) | ((c2 ?? 0) << 6) | (c3 ?? 0)
    bytes.push((triple >> 16) & 0xff)
    if (c2 !== undefined) bytes.push((triple >> 8) & 0xff)
    if (c3 !== undefined) bytes.push(triple & 0xff)
  }
  return new Uint8Array(bytes)
}

const maxIMCursorLength = 1024
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export function encodeIMCursor(payload: Omit<IMBoundCursorPayload, 'v'>): string {
  if (!imChannelTypePattern.test(payload.channel) || !imConnectionIdPattern.test(payload.connectionId)
    || !payload.conversationId || !payload.token || (payload.direction !== 'older' && payload.direction !== 'newer')) {
    throw new IMChannelError('invalid-request', 'cannot encode malformed IM history cursor')
  }
  const encoded = JSON.stringify({ v: 1, ...payload })
  const cursor = `imcur1.${toBase64Url(textEncoder.encode(encoded))}`
  if (cursor.length > maxIMCursorLength) {
    throw new IMChannelError('invalid-request', `IM history cursor exceeds ${maxIMCursorLength} characters`, { channel: payload.channel })
  }
  return cursor
}

export function decodeIMCursor(
  cursor: string,
  expected: { channel: IMChannelType; connectionId: string; conversationId: string; direction: IMCursorDirection },
): IMBoundCursorPayload {
  if (typeof cursor !== 'string' || !cursor.startsWith('imcur1.') || cursor.length > maxIMCursorLength) {
    throw new IMChannelError('invalid-request', 'invalid IM history cursor format', { channel: expected.channel })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(textDecoder.decode(fromBase64Url(cursor.slice(7))))
  } catch (error) {
    if (error instanceof IMChannelError) throw error
    throw new IMChannelError('invalid-request', 'corrupted IM history cursor payload', { channel: expected.channel })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new IMChannelError('invalid-request', 'invalid IM history cursor object', { channel: expected.channel })
  }
  const value = parsed as Record<string, unknown>
  if (value.v !== 1 || typeof value.channel !== 'string' || typeof value.connectionId !== 'string'
    || typeof value.conversationId !== 'string' || (value.direction !== 'older' && value.direction !== 'newer')
    || typeof value.token !== 'string' || !value.token) {
    throw new IMChannelError('invalid-request', 'incomplete IM history cursor payload', { channel: expected.channel })
  }
  if (value.channel !== expected.channel || value.connectionId !== expected.connectionId
    || value.conversationId !== expected.conversationId || value.direction !== expected.direction) {
    throw new IMChannelError('invalid-request', 'IM history cursor does not match channel, connection, conversation, or direction', { channel: expected.channel })
  }
  return {
    v: 1,
    channel: value.channel,
    connectionId: value.connectionId,
    conversationId: value.conversationId,
    direction: value.direction,
    token: value.token,
  }
}

export const imCapabilityNames = [
  'connection.probe',
  'message.send',
  'history.cursor',
  'history.window',
  'conversation.recent',
  'directory.search-users',
  'directory.get-users',
  'events.stream',
] as const

export type IMCapabilityName = typeof imCapabilityNames[number]

export type IMExecutionLocation = 'client' | 'service'
export type IMAuthModel = 'user-interactive' | 'app-bot'

export interface IMSendConstraints {
  supportsText: boolean
  supportsImage: boolean
  supportsFile: boolean
  imageAndFileMutuallyExclusive?: boolean
  localPathAttachments?: boolean
  maxTextLength?: number
  maxAttachments?: number
}

export interface IMChannelDescriptor {
  channel: IMChannelType
  pluginId: string
  execution: IMExecutionLocation
  authModel: IMAuthModel
  capabilities: readonly IMCapabilityName[]
  sendConstraints?: IMSendConstraints
}

export const hasIMCapability = (descriptor: Pick<IMChannelDescriptor, 'capabilities'>, capability: IMCapabilityName): boolean =>
  descriptor.capabilities.includes(capability)

export type IMConnectionProbeMode = 'active' | 'status'

export interface IMConnectionProbeInput {
  mode?: IMConnectionProbeMode
}

export type IMConnectionStatus =
  | { state: 'ready'; channel: IMChannelType; connectionId: string; identity: IMIdentity; checkedAtMs: number }
  | { state: 'not-installed'; channel: IMChannelType; reason: string; checkedAtMs: number }
  | { state: 'login-required'; channel: IMChannelType; reason: string; identity?: IMIdentity; checkedAtMs: number }
  | { state: 'unavailable'; channel: IMChannelType; reason: string; checkedAtMs: number }

export interface IMConnectionProbe {
  probe(input?: IMConnectionProbeInput): Promise<IMConnectionStatus>
}

export interface IMLocalAttachment {
  kind: 'image' | 'file'
  localPath: string
}

export interface IMSendRequest {
  target: IMTarget
  text?: string
  attachments?: IMLocalAttachment[]
}

export type IMSendDeliveryState = 'accepted' | 'sent'

export interface IMSendResult {
  channel: IMChannelType
  connectionId: string
  target: IMTarget
  deliveryState: IMSendDeliveryState
  messageIds?: string[]
  serverTimestampMs?: string
}

export interface IMMessageSender {
  send(input: IMSendRequest): Promise<IMSendResult>
}

export interface IMConsumptionCheckpoint {
  channel: IMChannelType
  connectionId: string
  conversationId: string
  highWaterMessageId?: string
  lowWaterMessageId?: string
}

export interface IMCursorHistoryQuery {
  target: IMTarget
  direction: IMCursorDirection
  limit: number
  cursor?: string
}

export interface IMCursorHistoryPage {
  channel: IMChannelType
  connectionId: string
  conversationId: string
  direction: IMCursorDirection
  messages: IMMessage[]
  nextCursor?: string
  checkpoint?: IMConsumptionCheckpoint
  reportedCount?: number
}

export interface IMCursorHistoryReader {
  history(query: IMCursorHistoryQuery): Promise<IMCursorHistoryPage>
}

export interface IMWindowHistoryQuery {
  conversationId: string
  startUtcMs: number
  endUtcMs: number
}

export interface IMWindowHistoryPage {
  channel: IMChannelType
  connectionId: string
  conversationId: string
  order: 'create-time-asc' | 'create-time-desc'
  pageNo: number
  messages: IMMessage[]
  nextPageToken?: string
}

export interface IMWindowHistoryReader {
  readonly order: 'create-time-asc' | 'create-time-desc'
  listWindow(
    query: IMWindowHistoryQuery,
    onPage: (page: IMWindowHistoryPage) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void>
}

export interface IMConversationReader {
  listRecent(query?: { limit?: number }): Promise<IMConversation[]>
}

export interface IMDirectoryUser {
  channel: IMChannelType
  connectionId: string
  identity: IMIdentity
  displayName: string
  externalIds?: Record<string, string>
  department?: string
}

export interface IMDirectoryReader {
  searchUsers?(query: { text: string; limit?: number }): Promise<IMDirectoryUser[]>
  getUsers?(query: { ids: string[] }): Promise<IMDirectoryUser[]>
}

export type IMChannelCommand =
  | { action: 'im.capabilities.get' }
  | { action: 'im.connection.probe'; mode?: IMConnectionProbeMode }
  | { action: 'im.message.send'; target: IMTarget; text?: string; attachments?: IMLocalAttachment[] }
  | { action: 'im.message.history'; target: IMTarget; direction: IMCursorDirection; limit: number; cursor?: string }
  | { action: 'im.conversation.recent'; limit?: number }
  | { action: 'im.directory.search-users'; text: string; limit?: number }
  | { action: 'im.directory.get-users'; ids: string[] }

function fail(message: string): never {
  throw new IMChannelError('invalid-request', `invalid IM command: ${message}`)
}

const exactKeys = (input: Record<string, unknown>, allowed: readonly string[]): void => {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) fail(`unexpected field "${key}"`)
  }
}

const checkedTarget = (value: unknown): IMTarget => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('target must be an object')
  const target = value as Record<string, unknown>
  exactKeys(target, ['type', 'id'])
  if (target.type !== 'user' && target.type !== 'group') fail('target.type must be "user" or "group"')
  if (typeof target.id !== 'string' || !imIdentifierPattern.test(target.id)) fail('target.id is invalid')
  return { type: target.type, id: target.id }
}

const checkedAttachments = (value: unknown): IMLocalAttachment[] | undefined => {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) fail('attachments must be a non-empty array of at most 10 items')
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(`attachments[${index}] must be an object`)
    const attachment = item as Record<string, unknown>
    exactKeys(attachment, ['kind', 'localPath'])
    if (attachment.kind !== 'image' && attachment.kind !== 'file') fail(`attachments[${index}].kind must be "image" or "file"`)
    if (typeof attachment.localPath !== 'string' || attachment.localPath.length === 0 || attachment.localPath.length > 1024 || attachment.localPath.includes('\0')) {
      fail(`attachments[${index}].localPath is invalid`)
    }
    return { kind: attachment.kind, localPath: attachment.localPath }
  })
}

const checkedPositiveInt = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function isIMChannelAction(action: unknown): action is IMPeerAction {
  return typeof action === 'string' && (IM_CHANNEL_DISPATCH_ACTIONS as readonly string[]).includes(action)
}

export function checkedIMCommand(value: unknown): IMChannelCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('command must be an object')
  const input = value as Record<string, unknown>
  const action = input.action

  if (action === 'im.capabilities.get') {
    exactKeys(input, ['action'])
    return { action }
  }

  if (action === 'im.connection.probe') {
    exactKeys(input, ['action', 'mode'])
    if (input.mode !== undefined && input.mode !== 'active' && input.mode !== 'status') {
      fail('mode must be "active" or "status"')
    }
    return input.mode === undefined ? { action } : { action, mode: input.mode }
  }

  if (action === 'im.message.send') {
    exactKeys(input, ['action', 'target', 'text', 'attachments'])
    const target = checkedTarget(input.target)
    if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length < 1 || input.text.length > 4096)) {
      fail('text must be a string of 1..4096 characters')
    }
    const attachments = checkedAttachments(input.attachments)
    if (input.text === undefined && attachments === undefined) {
      fail('at least one of text or attachments is required')
    }
    return {
      action,
      target,
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(attachments === undefined ? {} : { attachments }),
    }
  }

  if (action === 'im.message.history') {
    exactKeys(input, ['action', 'target', 'direction', 'limit', 'cursor'])
    const target = checkedTarget(input.target)
    if (input.direction !== 'older' && input.direction !== 'newer') {
      fail('direction must be "older" or "newer"')
    }
    const limit = checkedPositiveInt(input.limit, 'limit', 1, 100)
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length === 0 || input.cursor.length > maxIMCursorLength)) {
      fail(`cursor must be a non-empty string up to ${maxIMCursorLength} characters`)
    }
    return {
      action,
      target,
      direction: input.direction,
      limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    }
  }

  if (action === 'im.conversation.recent') {
    exactKeys(input, ['action', 'limit'])
    const limit = input.limit === undefined ? undefined : checkedPositiveInt(input.limit, 'limit', 1, 50)
    return limit === undefined ? { action } : { action, limit }
  }

  if (action === 'im.directory.search-users') {
    exactKeys(input, ['action', 'text', 'limit'])
    if (typeof input.text !== 'string' || input.text.length < 1 || input.text.length > 128) {
      fail('text must be a string of 1..128 characters')
    }
    const limit = input.limit === undefined ? undefined : checkedPositiveInt(input.limit, 'limit', 1, 50)
    return limit === undefined ? { action, text: input.text } : { action, text: input.text, limit }
  }

  if (action === 'im.directory.get-users') {
    exactKeys(input, ['action', 'ids'])
    if (!Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > 20
      || !input.ids.every(id => typeof id === 'string' && imIdentifierPattern.test(id))) {
      fail('ids must be an array of 1..20 valid identifiers')
    }
    return { action, ids: input.ids as string[] }
  }

  fail(`unknown action "${String(action)}"`)
}

export function checkedIMChannelDescriptor(value: unknown): IMChannelDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new IMChannelError('invalid-response', 'IM channel descriptor must be an object')
  }
  const d = value as Record<string, unknown>
  if (typeof d.channel !== 'string' || !imChannelTypePattern.test(d.channel)) {
    throw new IMChannelError('invalid-response', 'IM channel descriptor has invalid channel')
  }
  if (typeof d.pluginId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(d.pluginId)) {
    throw new IMChannelError('invalid-response', 'IM channel descriptor has invalid pluginId')
  }
  if (d.execution !== 'client' && d.execution !== 'service') {
    throw new IMChannelError('invalid-response', 'IM channel descriptor has invalid execution location')
  }
  if (d.authModel !== 'user-interactive' && d.authModel !== 'app-bot') {
    throw new IMChannelError('invalid-response', 'IM channel descriptor has invalid authModel')
  }
  const validCapabilities: ReadonlySet<string> = new Set(imCapabilityNames)
  if (!Array.isArray(d.capabilities) || d.capabilities.some(item => typeof item !== 'string' || !validCapabilities.has(item))) {
    throw new IMChannelError('invalid-response', 'IM channel descriptor has invalid capabilities')
  }
  return d as unknown as IMChannelDescriptor
}

export function checkedIMConnectionStatus(value: unknown): IMConnectionStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new IMChannelError('invalid-response', 'IM connection status must be an object')
  }
  const s = value as Record<string, unknown>
  if (typeof s.channel !== 'string' || !imChannelTypePattern.test(s.channel)) {
    throw new IMChannelError('invalid-response', 'IM connection status has invalid channel')
  }
  if (typeof s.checkedAtMs !== 'number' || !Number.isSafeInteger(s.checkedAtMs) || s.checkedAtMs <= 0) {
    throw new IMChannelError('invalid-response', 'IM connection status has invalid checkedAtMs')
  }
  if (s.state === 'ready') {
    if (typeof s.connectionId !== 'string' || !imConnectionIdPattern.test(s.connectionId)) {
      throw new IMChannelError('invalid-response', 'ready IM connection status requires valid connectionId')
    }
    const id = s.identity as Record<string, unknown> | undefined
    if (!id || typeof id !== 'object' || typeof id.kind !== 'string' || typeof id.id !== 'string') {
      throw new IMChannelError('invalid-response', 'ready IM connection status requires identity')
    }
    return s as unknown as IMConnectionStatus
  }
  if (s.state === 'not-installed' || s.state === 'login-required' || s.state === 'unavailable') {
    if (typeof s.reason !== 'string' || !s.reason) {
      throw new IMChannelError('invalid-response', `${s.state} IM connection status requires reason`)
    }
    return s as unknown as IMConnectionStatus
  }
  throw new IMChannelError('invalid-response', `unknown IM connection status state "${String(s.state)}"`)
}
