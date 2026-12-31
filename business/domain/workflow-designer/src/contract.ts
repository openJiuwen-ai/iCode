// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const WORKFLOW_DESIGNER_COMPONENT = 'workflow-designer'


export type MetaState = 'valid' | 'absent' | 'stale'

export type OnExhausted = 'continue' | 'fail'

export interface EngineManifestNode {
  id: string
  kind: 'agent' | 'python' | 'join' | 'loop'
  parent_loop: string | null
  timeout: number | null
  retry: { max_attempts: number; backoff: number }
  agent: { profile: string; model: string | null; instructions_suffix: string | null } | null
  callable: { name: string; arity: number; async: boolean } | null
  loop: {
    entry: string
    exit: string
    body: string[]
    until: string
    max_iterations: number
    on_exhausted: OnExhausted
  } | null
}

export interface EngineManifestEdge {
  id: string
  src: string
  dst: string
  conditional: boolean
  predicate: string | null
  switch: { group: string; position: number | null; default: boolean } | null
}

export interface EngineManifest {
  schema_version: number
  title: string
  description: string | null
  start: string
  outputs: string[]
  nodes: EngineManifestNode[]
  edges: EngineManifestEdge[]
  warnings: { code: string; node_id: string; message: string }[]
}

export function checkedManifest(value: unknown): EngineManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('运行图不是对象')
  const body = value as Record<string, unknown>
  for (const field of ['nodes', 'edges', 'outputs', 'warnings'] as const) {
    if (!Array.isArray(body[field])) throw new Error(`运行图缺少 ${field} 数组`)
  }
  if (typeof body.title !== 'string') throw new Error('运行图缺少 title')
  if (typeof body.start !== 'string') throw new Error('运行图缺少 start')
  for (const [index, node] of (body.nodes as unknown[]).entries()) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`运行图 nodes[${index}] 不是对象`)
    const id = (node as Record<string, unknown>).id
    if (typeof id !== 'string' || !id) throw new Error(`运行图 nodes[${index}] 缺少 id`)
  }
  for (const [index, edge] of (body.edges as unknown[]).entries()) {
    if (!edge || typeof edge !== 'object' || Array.isArray(edge)) throw new Error(`运行图 edges[${index}] 不是对象`)
    const record = edge as Record<string, unknown>
    if (typeof record.src !== 'string' || typeof record.dst !== 'string') throw new Error(`运行图 edges[${index}] 缺少 src/dst`)
  }
  return body as unknown as EngineManifest
}

export type AcpModeId = 'manual' | 'auto' | 'bypass'

export type CompareOperator = '==' | '!=' | '>' | '<'

export type Literal =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }

export type PredicateSource = 'data' | 'text'

export type PredicateForm =
  | { kind: 'always'; value: boolean }
  | { kind: 'compare'; source: PredicateSource; path: string[]; operator: CompareOperator; literal: Literal }
  | { kind: 'custom' }

export type ExpressiblePredicateForm = Exclude<PredicateForm, { kind: 'custom' }>

export interface RetrySpec {
  maxAttempts: number
  backoff: number
}

export const JOIN_NODE_PREFIX = 'join:'
export const EDGE_ID_SEPARATOR = '->'

export const CLIENT_MAX_ITERATIONS = 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const COMPARE_OPERATORS = new Set<string>(['==', '!=', '>', '<'])

function isLiteral(value: unknown): value is Literal {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'string':
      return typeof value.value === 'string'
    case 'number':
      return typeof value.value === 'number' && Number.isFinite(value.value)
    case 'boolean':
      return typeof value.value === 'boolean'
    case 'null':
      return true
    default:
      return false
  }
}

export function isExpressiblePredicateForm(value: unknown): value is ExpressiblePredicateForm {
  if (!isRecord(value)) return false
  if (value.kind === 'always') return typeof value.value === 'boolean'
  if (value.kind !== 'compare') return false
  if (value.source !== 'data' && value.source !== 'text') return false
  if (!Array.isArray(value.path) || value.path.some(step => typeof step !== 'string')) return false
  if (typeof value.operator !== 'string' || !COMPARE_OPERATORS.has(value.operator)) return false
  return isLiteral(value.literal)
}


export interface StatusRequest {
  action: 'status'
}

export interface EngineStatusRequest {
  action: 'engine.status'
}

export interface WorkflowListRequest {
  action: 'workflow.list'
  directory?: string
}

export interface ScriptsOverviewRequest {
  action: 'scripts.overview'
  directory?: string
}

export interface ScriptsEnterRequest {
  action: 'scripts.enter'
  scriptPath: string
  workflowId: string
  title: string
  source: string
}

export interface ScriptCreateRequest {
  action: 'script.create'
  title: string
  workflowId: string
  scriptPath: string
  confirmOverwrite?: boolean
  sourcePath?: string
}

export type ScriptCreateResult =
  | { created: true; entry: ScriptEntry }
  | { created: false; needsConfirmation: { message: string } }

export interface ScriptDeleteRequest {
  action: 'script.delete'
  key: string
  discovered?: { scriptPath: string; source: string }
}

export interface ScriptReadRequest {
  action: 'script.read'
  key: string
}

export interface ScriptPreviewRequest {
  action: 'script.preview'
  key: string
}

export type WorkflowDesignerRequest =
  | StatusRequest
  | EngineStatusRequest
  | WorkflowListRequest
  | ScriptsOverviewRequest
  | ScriptsEnterRequest
  | ScriptCreateRequest
  | ScriptReadRequest
  | ScriptPreviewRequest
  | ScriptEditRequest
  | ScriptRefreshRequest
  | ScriptSaveRequest
  | ScriptDeleteRequest
  | SessionPrepareRequest
  | SessionSendRequest
  | SessionReadRequest
  | SessionStopRequest
  | SessionAnswerRequest
  | SessionAnswerInputRequest
  | SessionModeRequest
  | SessionReleaseRequest
  | DirectoryListRequest


export interface SessionPrepareRequest {
  action: 'session.prepare'
  key: string
}

export interface SessionSendRequest {
  action: 'session.send'
  key: string
  text: string
}

export interface SessionReadRequest {
  action: 'session.read'
  key: string
  cursor?: number
}

export interface SessionStopRequest {
  action: 'session.stop'
  key: string
}

export interface SessionAnswerRequest {
  action: 'session.answer'
  key: string
  requestKey: string
  decision: 'allow' | 'reject' | 'cancel'
}

export interface SessionAnswerInputRequest {
  action: 'session.answerInput'
  key: string
  requestKey: string
  answers: ChatAnswer[] | null
}

export interface SessionModeRequest {
  action: 'session.mode'
  key: string
  modeId: AcpModeId
}

export interface SessionReleaseRequest {
  action: 'session.release'
  key: string
}


export type ScriptEdit =
  | {
    kind: 'agent'
    nodeId: string
    profile: string
    model: string | null
    instructionsSuffix: string | null
    timeoutSeconds: number | null
    retry: RetrySpec
  }
  | { kind: 'python'; nodeId: string; timeoutSeconds: number | null; retry: RetrySpec }
  | { kind: 'loop'; nodeId: string; maxIterations: number; onExhausted: OnExhausted }
  | { kind: 'predicate'; name: string; form: ExpressiblePredicateForm }

export interface ScriptEditRequest {
  action: 'script.edit'
  key: string
  edit: ScriptEdit
  expectedDigest?: string
}

export interface ScriptRefreshRequest {
  action: 'script.refresh'
  key: string
}

export interface ScriptSaveRequest {
  action: 'script.save'
  key: string
  confirmOverwrite?: boolean
}

export interface DirectoryListRequest {
  action: 'directory.list'
  path?: string
}


export interface WorkflowDesignerStatus {
  componentId: string
  version: string
  storageReady: boolean
}

export type EngineSource = 'override' | 'selected' | 'official'

export interface EngineStatus {
  state: 'ready' | 'missing' | 'unsupported' | 'probe-failed'
  path?: string
  source?: EngineSource
  version?: string
  problem?: string
  notes?: string[]
}

export interface WorkflowEntry {
  id: string
  source: string
  title: string
  path: string
}

export interface WorkflowListResult {
  workflows: WorkflowEntry[]
}


export interface ScriptEntry {
  key: string
  source: 'global' | 'project' | 'builtin' | 'draft'
  workflowId: string
  title: string
  path?: string
  entered: boolean
  unsavedChanges?: boolean
  targetMissing?: boolean
  copyProblem?: string
  metaState?: MetaState
}

export interface ScriptsOverview {
  engine: { available: boolean; reason?: string }
  globalWorkflowsDirectory: string
  entries: ScriptEntry[]
}


export interface ChatModes {
  available: Array<{ id: string; name: string; description?: string }>
  current: string
}

export interface ChatModels {
  available: Array<{ modelId: string; name: string }>
  current?: string
}

export interface ChatSession {
  sessionId: string
  resumed: boolean
  notice?: string
  modes?: ChatModes
  models?: ChatModels
}

export type ChatEvent =
  | { kind: 'message'; role: 'user' | 'agent'; text: string; messageId?: string; turnId?: string }
  | { kind: 'thought'; text: string; messageId?: string; channel?: 'reasoning' | 'reasoning_summary' }
  | { kind: 'tool'; toolCallId: string; title?: string; status?: string; toolKind?: string }
  | { kind: 'plan'; entries: Array<{ content: string; status?: string; priority?: string }> }
  | { kind: 'mode'; modeId: string }
  | { kind: 'info'; title: string }
  | { kind: 'usage'; used?: number; size?: number }
  | { kind: 'runtime'; memoryFiles: string[] }
  | { kind: 'turnStarted'; turnId: string; turnNumber: number; isRetry: boolean; userMessageId?: string }
  | { kind: 'retry'; scope?: string; attempt?: number; maxAttempts?: number; delaySeconds?: number; message?: string }
  | { kind: 'retracted'; messageIds: string[] }
  | { kind: 'notice'; level: 'warning' | 'error'; message: string }
  | { kind: 'restored'; sessionId: string }
  | { kind: 'turn'; stopReason: string; error?: string; turnId?: string; turnNumber?: number }
  | { kind: 'exit'; code: number | null }

export interface ChatPermission {
  requestKey: string
  toolCall: { toolCallId: string; title?: string; toolKind?: string; rawInput?: unknown }
  options: Array<{ optionId: string; name: string }>
}

export interface ChatQuestionOption { label: string; description?: string }

export interface ChatQuestion {
  question: string
  header?: string
  multiSelect: boolean
  options: ChatQuestionOption[]
}

export interface ChatInputRequest {
  requestKey: string
  requestId: string
  callerName?: string
  questions: ChatQuestion[]
}

export interface ChatAnswer { values: string[]; note?: string }

export type ChatPreparation =
  | { state: 'preparing' }
  | { state: 'ready'; session: ChatSession }
  | { state: 'failed'; problem: string }

export interface ChatRead {
  events: ChatEvent[]
  cursor: number
  truncated: boolean
  streaming: boolean
  unknownUpdates: number
  sessionId?: string
  modes?: ChatModes
  error?: string
  permissions: ChatPermission[]
  inputs: ChatInputRequest[]
  preparation: ChatPreparation
}


export type ScriptScope = 'global' | 'project'

export interface ScriptView {
  key: string
  title: string
  workflowId: string
  scriptScope: ScriptScope
  scriptPath?: string
  sessionScriptPath: string
  workingDigest?: string
  unsavedChanges: boolean
  metaState: MetaState
  state: 'parsed' | 'unparsed'
  diagnostics: Array<{ code: string; message: string; line: number }>
  manifest: EngineManifest | null
  errors: Array<{ code: string; message: string }>
  warnings: Array<{ code: string; nodeId: string; message: string }>
  notes: string[]
  regions: string[]
  predicates: Record<string, ExpressiblePredicateForm>
}

export interface ScriptSaveResult {
  saved: boolean
  needsConfirmation?: { message: string }
  path?: string
  replaced?: boolean
  bytes?: number
  view: ScriptView
  notices?: string[]
}

export type PreviewOrigin = 'engine-sdk' | 'static'

export interface ScriptPreview {
  key: string
  digest: string
  manifest?: EngineManifest
  origin: PreviewOrigin
  interpreter?: { path: string; source: string }
  sdkDigest?: string
  failure?: { code: string; message: string; line?: number; column?: number }
  reconcile: string[]
  reconcileState: 'compared' | 'no-static-model' | 'no-engine-graph'
  cached: boolean
}

export interface DirectoryListing {
  path: string
  parent: string | null
  directories: Array<{ name: string; path: string }>
  truncated: boolean
}


export const MAX_INPUT_BYTES = 64 * 1024

export const MAX_ASK_QUESTIONS = 5
export const MAX_ASK_OPTIONS = 8

export const SCRIPT_KEY_PATTERN = /^(?:[0-9a-f]{16}|draft-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
const SESSION_REFERENCE_PATTERN = /^(?:[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
export const REQUEST_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const WORKFLOW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
}

export function contractError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status })
}

function checkedString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw contractError(400, `${field} is required`)
  return value
}

function checkedObservedTitle(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw contractError(400, 'title must be a string')
  return value
}

export function checkedDirectory(value: unknown): string {
  const text = checkedString(value, 'directory')
  if (!isAbsolutePath(text)) throw contractError(400, `directory must be an absolute path: ${text}`)
  return text
}

export function checkedWorkflowId(value: unknown): string {
  const text = checkedString(value, 'workflowId')
  if (!WORKFLOW_ID_PATTERN.test(text)) throw contractError(400, `invalid workflow id: ${text}`)
  return text
}

function checkedNodeId(value: unknown): string {
  const text = checkedString(value, 'nodeId')
  if (text.startsWith(JOIN_NODE_PREFIX)) throw contractError(400, `node id cannot start with ${JOIN_NODE_PREFIX}: ${text}`)
  if (text.includes(EDGE_ID_SEPARATOR)) throw contractError(400, `node id cannot contain ${EDGE_ID_SEPARATOR}: ${text}`)
  return text
}

function checkedPredicateName(value: unknown): string {
  const text = checkedString(value, 'predicate name')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) throw contractError(400, `predicate name must be a python identifier: ${text}`)
  return text
}

export function checkedScriptKey(value: unknown): string {
  const text = checkedString(value, 'key')
  if (!SCRIPT_KEY_PATTERN.test(text)) throw contractError(400, `invalid script key: ${text}`)
  return text
}

export function checkedRequestKey(value: unknown): string {
  const text = checkedString(value, 'requestKey')
  if (!REQUEST_KEY_PATTERN.test(text)) throw contractError(400, `invalid request key: ${text}`)
  return text
}

export function checkedSessionReference(value: unknown): string {
  const text = checkedString(value, 'sessionId')
  if (!SESSION_REFERENCE_PATTERN.test(text)) throw contractError(400, `invalid chat session id: ${text}`)
  return text
}

function checkedChatText(value: unknown): string {
  const text = checkedString(value, 'text')
  if (new TextEncoder().encode(text).length > MAX_INPUT_BYTES) throw contractError(400, `text exceeds ${MAX_INPUT_BYTES} bytes`)
  return text
}

function checkedDecision(value: unknown): 'allow' | 'reject' | 'cancel' {
  if (value !== 'allow' && value !== 'reject' && value !== 'cancel') throw contractError(400, `invalid permission decision: ${String(value)}`)
  return value
}

function checkedInputAnswers(value: unknown): ChatAnswer[] | null {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value)) throw contractError(400, 'answers must be an array or null')
  if (value.length > MAX_ASK_QUESTIONS) throw contractError(400, `answers exceeds ${MAX_ASK_QUESTIONS} entries`)
  return value.map(entry => {
    if (!isRecord(entry)) throw contractError(400, 'answer must be an object with values')
    const values = entry.values
    if (!Array.isArray(values) || values.some(item => typeof item !== 'string')) throw contractError(400, 'answer.values must be an array of strings')
    if (values.length > MAX_ASK_OPTIONS) throw contractError(400, `answer.values exceeds ${MAX_ASK_OPTIONS} entries`)
    const answer: ChatAnswer = { values: values as string[] }
    if (entry.note !== undefined) {
      if (typeof entry.note !== 'string') throw contractError(400, 'answer.note must be a string')
      answer.note = entry.note
    }
    return answer
  })
}

function checkedModeId(value: unknown): AcpModeId {
  if (value !== 'manual' && value !== 'auto' && value !== 'bypass') throw contractError(400, `invalid approval mode: ${String(value)}`)
  return value
}

function checkedRetrySpec(value: unknown): RetrySpec {
  if (!isRecord(value)) throw contractError(400, 'retry must be an object with maxAttempts and backoff')
  const { maxAttempts, backoff } = value
  if (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw contractError(400, 'retry.maxAttempts must be an integer ≥ 1')
  }
  if (typeof backoff !== 'number' || !Number.isFinite(backoff) || backoff < 0) {
    throw contractError(400, 'retry.backoff must be a finite number ≥ 0')
  }
  return { maxAttempts, backoff }
}

function checkedNodeTimeout(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw contractError(400, 'timeout must be null (no deadline) or a finite positive number of seconds')
  }
  return value
}

function checkedScriptEdit(value: unknown): ScriptEdit {
  if (!isRecord(value)) throw contractError(400, 'edit must be an object with a kind')
  switch (value.kind) {
    case 'agent':
      return {
        kind: 'agent',
        nodeId: checkedNodeId(value.nodeId),
        profile: checkedString(value.profile, 'profile'),
        model: value.model === null ? null : checkedString(value.model, 'model'),
        instructionsSuffix: value.instructionsSuffix === null ? null : checkedString(value.instructionsSuffix, 'instructionsSuffix'),
        timeoutSeconds: checkedNodeTimeout(value.timeoutSeconds),
        retry: checkedRetrySpec(value.retry),
      }
    case 'python':
      return { kind: 'python', nodeId: checkedNodeId(value.nodeId), timeoutSeconds: checkedNodeTimeout(value.timeoutSeconds), retry: checkedRetrySpec(value.retry) }
    case 'loop': {
      const { maxIterations, onExhausted } = value
      if (typeof maxIterations !== 'number' || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > CLIENT_MAX_ITERATIONS) {
        throw contractError(400, `maxIterations must be an integer within 1..${CLIENT_MAX_ITERATIONS}`)
      }
      if (onExhausted !== 'continue' && onExhausted !== 'fail') throw contractError(400, `invalid onExhausted: ${String(onExhausted)}`)
      return { kind: 'loop', nodeId: checkedNodeId(value.nodeId), maxIterations, onExhausted }
    }
    case 'predicate': {
      const form = value.form
      if (!isExpressiblePredicateForm(form)) throw contractError(400, 'predicate form must be the expressible subset (always, or one comparison)')
      return { kind: 'predicate', name: checkedPredicateName(value.name), form }
    }
    default:
      throw contractError(400, `unsupported script edit: ${String(value.kind)}`)
  }
}

function checkedCursor(value: unknown): number {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw contractError(400, 'cursor must be a non-negative integer')
  return value
}


export const SCRIPT_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
export const MAX_TITLE_CHARS = 120
export const DIRECTORY_ENTRY_LIMIT = 500

export function checkedTitle(value: unknown): string {
  const text = checkedString(value, 'title')
  if (text.length > MAX_TITLE_CHARS) throw contractError(400, `title exceeds ${MAX_TITLE_CHARS} characters`)
  return text
}

export function checkedScriptId(value: unknown): string {
  const text = checkedString(value, 'workflowId')
  if (!SCRIPT_ID_PATTERN.test(text)) throw contractError(400, `invalid script id: ${text}（必须是 ^[a-z][a-z0-9_]{0,63}$）`)
  return text
}

export function checkedEntrySource(value: unknown): string {
  if (value !== 'global' && value !== 'project' && value !== 'builtin') throw contractError(400, `invalid workflow source: ${String(value)}`)
  return value
}

function checkedScriptPath(value: unknown): string {
  const text = checkedString(value, 'scriptPath')
  if (!isAbsolutePath(text)) throw contractError(400, `scriptPath must be an absolute path: ${text}`)
  return text
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/

function checkedExpectedDigest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    throw contractError(400, 'expectedDigest must be a 64-character lowercase hex SHA-256 digest')
  }
  return value
}

export function checkedRequest(input: unknown): WorkflowDesignerRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw contractError(400, 'workflow designer request must be an object')
  const body = input as Record<string, unknown>
  switch (body.action) {
    case 'status':
      return { action: 'status' }
    case 'engine.status':
      return { action: 'engine.status' }
    case 'workflow.list': {
      const request: WorkflowListRequest = { action: 'workflow.list' }
      if (body.directory !== undefined) request.directory = checkedDirectory(body.directory)
      return request
    }
    case 'scripts.overview': {
      const request: ScriptsOverviewRequest = { action: 'scripts.overview' }
      if (body.directory !== undefined) request.directory = checkedDirectory(body.directory)
      return request
    }
    case 'scripts.enter':
      return {
        action: 'scripts.enter',
        scriptPath: checkedScriptPath(body.scriptPath),
        workflowId: checkedWorkflowId(body.workflowId),
        title: checkedObservedTitle(body.title),
        source: checkedEntrySource(body.source),
      }
    case 'script.create': {
      const request: ScriptCreateRequest = { action: 'script.create', title: checkedTitle(body.title), workflowId: checkedScriptId(body.workflowId), scriptPath: checkedScriptPath(body.scriptPath) }
      if (body.sourcePath !== undefined) request.sourcePath = checkedScriptPath(body.sourcePath)
      if (body.confirmOverwrite !== undefined) {
        if (typeof body.confirmOverwrite !== 'boolean') throw contractError(400, 'confirmOverwrite must be a boolean')
        request.confirmOverwrite = body.confirmOverwrite
      }
      return request
    }
    case 'script.delete': {
      const request: ScriptDeleteRequest = { action: 'script.delete', key: checkedScriptKey(body.key) }
      if (body.discovered !== undefined) {
        const discovered = body.discovered as { scriptPath?: unknown; source?: unknown } | null
        if (!discovered || typeof discovered !== 'object' || Array.isArray(discovered)) throw contractError(400, 'discovered must be an object')
        request.discovered = { scriptPath: checkedScriptPath(discovered.scriptPath), source: checkedEntrySource(discovered.source) }
      }
      return request
    }
    case 'script.read':
      return { action: 'script.read', key: checkedScriptKey(body.key) }
    case 'script.preview':
      return { action: 'script.preview', key: checkedScriptKey(body.key) }
    case 'script.edit': {
      const request: ScriptEditRequest = { action: 'script.edit', key: checkedScriptKey(body.key), edit: checkedScriptEdit(body.edit) }
      if (body.expectedDigest !== undefined) request.expectedDigest = checkedExpectedDigest(body.expectedDigest)
      return request
    }
    case 'script.refresh':
      return { action: 'script.refresh', key: checkedScriptKey(body.key) }
    case 'script.save': {
      const request: ScriptSaveRequest = { action: 'script.save', key: checkedScriptKey(body.key) }
      if (body.confirmOverwrite !== undefined) {
        if (typeof body.confirmOverwrite !== 'boolean') throw contractError(400, 'confirmOverwrite must be a boolean')
        request.confirmOverwrite = body.confirmOverwrite
      }
      return request
    }
    case 'session.prepare':
      return { action: 'session.prepare', key: checkedScriptKey(body.key) }
    case 'session.send':
      return { action: 'session.send', key: checkedScriptKey(body.key), text: checkedChatText(body.text) }
    case 'session.read':
      return { action: 'session.read', key: checkedScriptKey(body.key), cursor: checkedCursor(body.cursor) }
    case 'session.stop':
      return { action: 'session.stop', key: checkedScriptKey(body.key) }
    case 'session.answer':
      return { action: 'session.answer', key: checkedScriptKey(body.key), requestKey: checkedRequestKey(body.requestKey), decision: checkedDecision(body.decision) }
    case 'session.answerInput':
      return { action: 'session.answerInput', key: checkedScriptKey(body.key), requestKey: checkedRequestKey(body.requestKey), answers: checkedInputAnswers(body.answers) }
    case 'session.mode':
      return { action: 'session.mode', key: checkedScriptKey(body.key), modeId: checkedModeId(body.modeId) }
    case 'session.release':
      return { action: 'session.release', key: checkedScriptKey(body.key) }
    case 'directory.list': {
      const request: DirectoryListRequest = { action: 'directory.list' }
      if (body.path !== undefined) request.path = checkedDirectory(body.path)
      return request
    }
    default:
      throw contractError(400, `unsupported workflow designer action: ${String(body.action)}`)
  }
}
