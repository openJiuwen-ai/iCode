// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  CLIENT_MAX_ITERATIONS, EDGE_ID_SEPARATOR, JOIN_NODE_PREFIX,
  type ExpressiblePredicateForm, type MetaState, type OnExhausted, type PredicateForm, type RetrySpec,
} from '../contract.js'

export type { CompareOperator, ExpressiblePredicateForm, Literal, PredicateForm, PredicateSource, RetrySpec } from '../contract.js'
export { CLIENT_MAX_ITERATIONS, EDGE_ID_SEPARATOR, JOIN_NODE_PREFIX }

export const ENGINE_SCHEMA_VERSION = 1

export const NODE_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

export const DEFAULT_PYTHON_TIMEOUT_SECONDS = 300
export const DEFAULT_PYTHON_MAX_ATTEMPTS = 1
export const DEFAULT_AGENT_MAX_ATTEMPTS = 3

export const MAX_SOURCE_BYTES = 4 * 1024 * 1024


export interface PredicateSpec {
  name: string
  form: PredicateForm
  body: string
  isAsync?: boolean
}


export type BodyArity = 1 | 2

export interface PythonNodeSpec {
  kind: 'python'
  id: string
  fn: string
  arity: BodyArity
  isAsync: boolean
  timeoutSeconds: number | null
  retry: RetrySpec
  body: string
}

export interface AgentNodeSpec {
  kind: 'agent'
  id: string
  profile: string
  model: string | null
  instructionsSuffix: string | null
  timeoutSeconds: number | null
  retry: RetrySpec
}

export type NodeSpec = PythonNodeSpec | AgentNodeSpec


export interface NodeStatement {
  kind: 'node'
  node: NodeSpec
}

export interface EdgeStatement {
  kind: 'edge'
  src: string
  dst: string
  when: PredicateSpec | null
}

export interface SwitchStatement {
  kind: 'switch'
  src: string
  cases: { when: PredicateSpec; dst: string }[]
  default: string
}

export interface JoinStatement {
  kind: 'join'
  sources: string[]
  dst: string
  combine: PredicateSpec | null
}

export interface ChainStatement {
  kind: 'chain'
  nodes: string[]
}

export interface LoopStatement {
  kind: 'loop'
  id: string
  bodyFn: string
  entry: string
  exit: string
  body: BodyStatement[]
  until: PredicateSpec
  maxIterations: number
  onExhausted: OnExhausted
}

export interface StartStatement {
  kind: 'start'
  node: string
}

export interface OutputStatement {
  kind: 'output'
  node: string
}

export type BodyStatement = NodeStatement | EdgeStatement | SwitchStatement | JoinStatement | ChainStatement

export type Statement =
  | NodeStatement
  | LoopStatement
  | EdgeStatement
  | SwitchStatement
  | JoinStatement
  | ChainStatement
  | StartStatement
  | OutputStatement

export interface ScriptModel {
  title: string
  description: string | null
  statements: Statement[]
}


export const META_LINE_PREFIX = '# @icode-teams:meta'
export const META_VERSION = 1

export interface ScriptMeta {
  v: number
  workflowId: string
  title: string
  digest: string
  predicates: Record<string, ExpressiblePredicateForm>
}

export interface MetaReport {
  state: MetaState
  meta: ScriptMeta | null
  reason: string | null
}


export const REGION_OPEN_PREFIX = '# >>> '
export const REGION_CLOSE_PREFIX = '# <<< '
export const REGION_NODE = 'node'
export const REGION_HELPERS = 'helpers'
export const REGION_WIRING = 'wiring'

export type RegionName = typeof REGION_NODE | typeof REGION_HELPERS | typeof REGION_WIRING

export function regionLabel(region: RegionName, name: string | null): string {
  return name === null ? region : `${region}:${name}`
}

export type ScriptPart =
  | { kind: 'raw'; text: string }
  | {
    kind: 'region'
    region: RegionName
    name: string | null
    text: string
    lineEnding?: string
  }


export interface ScriptDiagnostic {
  code: string
  message: string
  line: number
}

export interface ParsedScript {
  state: 'parsed' | 'unparsed'
  model: ScriptModel | null
  document: ScriptPart[]
  meta: MetaReport
  diagnostics: ScriptDiagnostic[]
  notes: ScriptDiagnostic[]
  functions: Record<string, string>
}


export interface ValidationIssue {
  code: string
  message: string
  subject: string | null
}

export function checkEngineNodeName(name: string): ValidationIssue | null {
  if (!name.trim()) {
    return { code: 'bad-name', message: '节点名必须是非空字符串', subject: name }
  }
  if (name.startsWith(JOIN_NODE_PREFIX)) {
    return { code: 'reserved-name', message: `节点名不能以 ${JOIN_NODE_PREFIX} 开头（保留给合成 join 节点）`, subject: name }
  }
  if (name.includes(EDGE_ID_SEPARATOR)) {
    return { code: 'reserved-name', message: `节点名不能含 ${EDGE_ID_SEPARATOR}（边 id 就是 src${EDGE_ID_SEPARATOR}dst）`, subject: name }
  }
  return null
}

export function checkClientNodeId(name: string): ValidationIssue | null {
  const engine = checkEngineNodeName(name)
  if (engine) return engine
  if (!NODE_ID_PATTERN.test(name)) {
    return { code: 'bad-name', message: '插件生成的节点名必须是 ^[a-z][a-z0-9_]{0,63}$ 的小写标识符', subject: name }
  }
  return null
}

export function checkRetry(retry: RetrySpec): ValidationIssue | null {
  if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
    return { code: 'bad-retry', message: 'retry.max_attempts 必须是 ≥ 1 的整数', subject: null }
  }
  if (!Number.isFinite(retry.backoff) || retry.backoff < 0) {
    return { code: 'bad-retry', message: 'retry.backoff 必须是 ≥ 0 的有限数', subject: null }
  }
  return null
}

export function checkTimeout(timeoutSeconds: number | null): ValidationIssue | null {
  if (timeoutSeconds === null) return null
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    return { code: 'bad-timeout', message: 'timeout 必须是 None 或有限正数（秒）', subject: null }
  }
  return null
}

export function checkMaxIterations(maxIterations: number): ValidationIssue | null {
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    return { code: 'bad-iterations', message: 'max_iterations 必须是 ≥ 1 的整数', subject: null }
  }
  if (maxIterations > CLIENT_MAX_ITERATIONS) {
    return {
      code: 'iterations-over-client-cap',
      message: `max_iterations 超过编辑期护栏 ${CLIENT_MAX_ITERATIONS}（Chrys 本身没有上限，这是插件为了拦住误填）`,
      subject: null,
    }
  }
  return null
}

export function isDefaultRetry(spec: RetrySpec, fallbackAttempts: number): boolean {
  return spec.maxAttempts === fallbackAttempts && spec.backoff === 0
}
