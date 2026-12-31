// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Dirent } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { AGENT_CONFIG_DIR_MAX_ENTRIES, AGENT_CONFIG_FILE_MAX_BYTES, AGENT_CONFIG_MAX_BYTES, type EnqueueRequest } from '../contract.js'
import { sha256Hex } from './hash.js'


export const AGENT_CONFIG_SCHEMA = 'agent-config/2.0'

export type WorkspaceKind = 'git' | 'non_git' | 'no_repo'

export type AgentConfigFailure = 'unavailable' | 'malformed' | 'oversize'

export type SectionState = 'captured' | 'absent' | 'partial'

export class AgentConfigError extends Error {
  constructor(public readonly reason: AgentConfigFailure) {
    super(`agent-config capture failed: ${reason}`)
  }
}

const CREDENTIAL_SEGMENTS = new Set(['key', 'token', 'secret', 'password', 'credential', 'authorization', 'bearer', 'private', 'cookie', 'passwd', 'signature', 'sig'])

const CREDENTIAL_KEYS_EXPLICIT = new Set(['api_key', 'apikey', 'api-key', 'access_token', 'refresh_token', 'secret_key', 'private_key', 'auth'])

const LOCATOR_SEGMENTS = new Set(['command', 'cmd', 'args', 'arguments', 'url', 'uri', 'baseurl', 'endpoint', 'address', 'proxy', 'host'])

const ENV_SEGMENTS = new Set(['env', 'environment'])

const HEADER_SEGMENTS = new Set(['header', 'headers'])

const PATH_SEGMENTS = new Set(['path', 'paths', 'dir', 'dirs', 'directory', 'directories', 'root', 'roots', 'cwd', 'workdir', 'location', 'file', 'files'])

const JSON_STRING_KEYS = new Set(['chat_options', 'chatoptions'])

const keySegments = (key: string): string[] => key
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .toLowerCase()
  .split(/[^a-z0-9]+/)
  .filter(Boolean)

const suffixMatch = (normalized: string, set: Set<string>): boolean =>
  [...set].some(suffix => normalized.endsWith(`_${suffix}`) || normalized.endsWith(`-${suffix}`))

const isSecretKey = (key: string): boolean => {
  const normalized = key.toLowerCase()
  if (CREDENTIAL_KEYS_EXPLICIT.has(normalized)) return true
  const segments = keySegments(key)
  if (segments.some(segment => CREDENTIAL_SEGMENTS.has(segment))) return true
  return suffixMatch(normalized, CREDENTIAL_SEGMENTS) || suffixMatch(normalized, CREDENTIAL_KEYS_EXPLICIT)
}

const isLocatorKey = (key: string): boolean => {
  if (isSecretKey(key)) return false
  const normalized = key.toLowerCase()
  if (['baseurl', 'base_url', 'base-url', 'url', 'uri', 'endpoint', 'endpoint_url', 'api_base',
    'connectionstring', 'connection_string', 'dsn', 'databaseurl', 'database_url'].includes(normalized)) return true
  return keySegments(key).some(segment => LOCATOR_SEGMENTS.has(segment)) || suffixMatch(normalized, LOCATOR_SEGMENTS)
}

const isEnvKey = (key: string): boolean => keySegments(key).some(segment => ENV_SEGMENTS.has(segment))
const isHeaderKey = (key: string): boolean => keySegments(key).some(segment => HEADER_SEGMENTS.has(segment))
const isPathKey = (key: string): boolean => keySegments(key).some(segment => PATH_SEGMENTS.has(segment))

const REDACTED = '<redacted>'

export function canonicalAgentConfigJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('agent-config 载荷含非有限数值')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(item => canonicalAgentConfigJson(item === undefined ? null : item)).join(',')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalAgentConfigJson(item)}`).join(',')}}`
  }
  throw new Error(`agent-config 载荷含不可序列化的值：${typeof value}`)
}

const OS_NAMES: Record<string, string> = { win32: 'windows', darwin: 'macos' }
const ARCH_NAMES: Record<string, string> = { x64: 'amd64', x86_64: 'amd64', arm64: 'arm64', aarch64: 'arm64', ia32: 'ia32', x86: 'ia32' }

export function platformOf(platform: string = process.platform, arch: string = process.arch): { os: string; arch: string } {
  return { os: OS_NAMES[platform] ?? platform, arch: ARCH_NAMES[arch] ?? arch }
}

export async function resolveWorkspaceKind(input: { primaryCwd?: string; withinRepository: boolean }): Promise<WorkspaceKind> {
  if (input.withinRepository) return 'git'
  if (input.primaryCwd === undefined) return 'no_repo'
  try {
    return (await stat(input.primaryCwd)).isDirectory() ? 'non_git' : 'no_repo'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'no_repo'
    throw new AgentConfigError('unavailable')
  }
}

export interface AgentConfigFacts {
  agentProfile?: string
  modelProvider?: string
  modelId?: string
  modelProfileId?: string
  appVersion?: string
  primaryCwd?: string
}

export interface AgentConfigSnapshot {
  payload: Record<string, unknown>
  bytes: Buffer
  contentHash: string
  redacted: string[]
  reduced: string[]
}

interface SanitizeContext {
  roots: readonly string[]
  redacted: string[]
  reduced: string[]
}

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

async function readConfigFile(file: string): Promise<string | undefined> {
  let size: number
  try {
    const info = await stat(file)
    if (!info.isFile()) return undefined
    size = info.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new AgentConfigError('malformed')
  }
  if (size > AGENT_CONFIG_FILE_MAX_BYTES) throw new AgentConfigError('malformed')
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new AgentConfigError('malformed')
  }
}

async function readDirectory(root: string): Promise<{ state: SectionState; entries: Dirent[] }> {
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent', entries: [] }
    throw new AgentConfigError('malformed')
  }
  if (entries.length > AGENT_CONFIG_DIR_MAX_ENTRIES) throw new AgentConfigError('malformed')
  return { state: 'captured', entries: entries.sort((left, right) => compareText(left.name, right.name)) }
}

const YAML_FILE = /\.(yaml|yml)$/i

const parseYaml = (text: string): unknown => {
  let document
  try {
    document = parseDocument(text, { uniqueKeys: true })
  } catch {
    throw new AgentConfigError('malformed')
  }
  if (document.errors.length) throw new AgentConfigError('malformed')
  return document.toJS()
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const asText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

function urlStructure(text: string): { scheme?: string; host: string } | undefined {
  try {
    const url = new URL(text)
    if (!url.hostname) return undefined
    return { scheme: url.protocol.replace(/:$/, ''), host: url.port ? `${url.hostname}:${url.port}` : url.hostname }
  } catch (error) {
    if (error instanceof TypeError) return undefined
    throw error
  }
}

function locatorValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const structure = urlStructure(value)
    if (structure !== undefined) return structure
    const name = lastSegment(value)
    return name !== undefined && /^[\w.@-]+$/.test(name) && !name.includes('.') ? { executable: name } : { digest: sha256Hex(Buffer.from(value, 'utf8')) }
  }
  if (Array.isArray(value)) return { count: value.length }
  if (isRecord(value)) return { keys: Object.keys(value).sort() }
  return { digest: sha256Hex(Buffer.from(String(value), 'utf8')) }
}

function lastSegment(text: string): string | undefined {
  const unquoted = text.trim().replace(/^["']+|["']+$/g, '')
  const segments = unquoted.split(/[\\/]+/).filter(Boolean)
  return segments.length ? segments[segments.length - 1] : undefined
}

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/
const UNC_ABSOLUTE = /^\\\\[^\\/]/
const POSIX_ABSOLUTE = /^\/(?!\/)/
const HOME_ABSOLUTE = /^~[\\/]/

function repositoryRelative(text: string, roots: readonly string[]): string | undefined {
  if (!isAbsolute(text)) return undefined
  for (const root of roots) {
    const rest = relative(root, text)
    if (rest === '') return '.'
    if (rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) continue
    return rest.split(sep).join('/')
  }
  return undefined
}

function pathProjection(text: string, ctx: SanitizeContext, keyed: boolean): string | { digest: string } | undefined {
  const windows = WINDOWS_ABSOLUTE.test(text) || UNC_ABSOLUTE.test(text)
  const native = POSIX_ABSOLUTE.test(text) || HOME_ABSOLUTE.test(text)
  if (!windows && !native) return undefined
  if (!keyed && !windows && (/\s/.test(text) || text.length > 512)) return undefined
  const inside = repositoryRelative(text, ctx.roots)
  return inside === undefined ? { digest: sha256Hex(Buffer.from(text, 'utf8')) } : inside
}

const redactHeaderValues = (headers: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.keys(headers).sort().map(name => [name, REDACTED]))

const ENV_ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z_][\w.-]*)=([^\s,;]+)/g

function envContainer(value: unknown, ctx: SanitizeContext): unknown {
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map(name => [name, REDACTED]))
  if (Array.isArray(value)) return value.map(item => envContainer(item, ctx))
  if (typeof value === 'string') {
    return scrubEmbeddedFragments(value.replace(ENV_ASSIGNMENT, (_whole, name: string) => `${name}=${REDACTED}`), ctx)
  }
  return REDACTED
}

const EMBEDDED_FRAGMENT = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>`]+|[A-Za-z]:[\\/][^\s"'<>`]*|\\\\[^\s"'<>`]+|~[\\/][^\s"'<>`]*|(?<=^|[\s"'(])\/[^\s"'<>`]+/g
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>"'`，。、；：！？）】」]+$/
const URL_PARTS = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/
const URL_QUERY_PAIR = /([?&])([^=&#\s]+)=([^&#\s]*)/g

function scrubEmbeddedUrl(text: string): string {
  const parts = URL_PARTS.exec(text)
  if (parts === null) return text
  const [, schemePrefix, authority, rest] = parts
  const at = authority!.lastIndexOf('@')
  const scrubbedAuthority = at < 0 ? authority! : `${REDACTED}@${authority!.slice(at + 1)}`
  const scrubbedRest = rest!.replace(URL_QUERY_PAIR, (whole, separator: string, name: string) =>
    isSecretKey(name) ? `${separator}${name}=${REDACTED}` : whole)
  return `${schemePrefix}${scrubbedAuthority}${scrubbedRest}`
}

function scrubEmbeddedPath(fragment: string, ctx: SanitizeContext): string | undefined {
  const machine = WINDOWS_ABSOLUTE.test(fragment) || UNC_ABSOLUTE.test(fragment) || HOME_ABSOLUTE.test(fragment)
  if (!machine && !POSIX_ABSOLUTE.test(fragment)) return undefined
  const inside = repositoryRelative(fragment, ctx.roots)
  if (inside !== undefined) return inside
  return machine ? `{digest: ${sha256Hex(Buffer.from(fragment, 'utf8'))}}` : undefined
}

function scrubEmbeddedFragments(text: string, ctx: SanitizeContext): string {
  let changed = false
  const scrubbed = text.replace(EMBEDDED_FRAGMENT, match => {
    const trailing = TRAILING_PUNCTUATION.exec(match)?.[0] ?? ''
    const fragment = trailing ? match.slice(0, -trailing.length) : match
    if (fragment.length < 4) return match
    const replacement = fragment.includes('://') ? scrubEmbeddedUrl(fragment) : scrubEmbeddedPath(fragment, ctx)
    if (replacement === undefined || replacement === fragment) return match
    changed = true
    return `${replacement}${trailing}`
  })
  return changed ? scrubbed : text
}

function headerContainer(value: unknown): unknown {
  if (typeof value === 'string') {
    const parsed = parseJsonObject(value)
    return parsed === undefined ? REDACTED : canonicalAgentConfigJson(redactHeaderValues(parsed))
  }
  if (isRecord(value)) return redactHeaderValues(value)
  if (Array.isArray(value)) return value.map(item => (isRecord(item) ? redactHeaderValues(item) : REDACTED))
  return REDACTED
}

function sanitizeTree(value: unknown, ctx: SanitizeContext, key?: string): unknown {
  if (Array.isArray(value)) return value.map(item => sanitizeTree(item, ctx, key))
  if (isRecord(value)) {
    const result: Record<string, unknown> = {}
    for (const [entryKey, item] of Object.entries(value)) {
      if (isSecretKey(entryKey)) {
        ctx.redacted.push(entryKey)
        result[entryKey] = REDACTED
        continue
      }
      if (isEnvKey(entryKey)) {
        ctx.redacted.push(entryKey)
        result[entryKey] = envContainer(item, ctx)
        continue
      }
      if (isHeaderKey(entryKey)) {
        ctx.redacted.push(entryKey)
        result[entryKey] = headerContainer(item)
        continue
      }
      if (isLocatorKey(entryKey)) {
        ctx.reduced.push(entryKey)
        result[entryKey] = locatorValue(item)
        continue
      }
      if (typeof item === 'string' && JSON_STRING_KEYS.has(entryKey.toLowerCase())) {
        result[entryKey] = sanitizeJsonString(entryKey, item, ctx)
        continue
      }
      const sanitized = sanitizeTree(item, ctx, entryKey)
      if (sanitized !== undefined) result[entryKey] = sanitized
    }
    return result
  }
  if (typeof value === 'string') {
    const projected = pathProjection(value, ctx, key !== undefined && isPathKey(key))
    if (projected !== undefined) {
      if (key !== undefined) ctx.reduced.push(key)
      return projected
    }
    const scrubbed = scrubEmbeddedFragments(value, ctx)
    if (scrubbed !== value) {
      if (key !== undefined) ctx.reduced.push(key)
      return scrubbed
    }
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  return undefined
}

function sanitizeJsonString(key: string, text: string, ctx: SanitizeContext): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (parsed === null || typeof parsed !== 'object') {
    ctx.reduced.push(key)
    return canonicalAgentConfigJson({ unparsed: true, digest: sha256Hex(Buffer.from(text, 'utf8')) })
  }
  return canonicalAgentConfigJson(sanitizeTree(parsed, ctx))
}

function sanitizeProfile(text: string, ctx: SanitizeContext): { name?: string; yaml: string } {
  const raw = parseYaml(text)
  if (!isRecord(raw)) throw new AgentConfigError('malformed')
  const sanitized = sanitizeTree(raw, ctx)
  const yaml = isRecord(sanitized) ? stringify(sanitized, { sortMapEntries: true, lineWidth: 0 }) : ''
  return { ...(asText(raw.name) === undefined ? {} : { name: asText(raw.name)! }), yaml }
}

async function findDocument(directory: string, wanted: string, identity: (parsed: unknown) => string | undefined): Promise<{ file: string; text: string } | undefined> {
  const { state, entries } = await readDirectory(directory)
  if (state === 'absent') return undefined
  const files = entries.filter(entry => entry.isFile() && YAML_FILE.test(entry.name))
  const folded = wanted.toLowerCase()
  for (const entry of files) {
    if (entry.name.replace(YAML_FILE, '').toLowerCase() !== folded) continue
    const text = await readConfigFile(join(directory, entry.name))
    if (text !== undefined) return { file: entry.name, text }
  }
  for (const entry of files) {
    const text = await readConfigFile(join(directory, entry.name))
    if (text === undefined) continue
    if (identity(parseYaml(text)) === wanted) return { file: entry.name, text }
  }
  return undefined
}

async function readProfile(configRoot: string, name: string | undefined, ctx: SanitizeContext): Promise<{ state: SectionState; name: string; yaml: string; parsed?: Record<string, unknown> }> {
  if (name === undefined) return { state: 'absent', name: '', yaml: '' }
  const found = await findDocument(join(configRoot, 'agents'), name, parsed => (isRecord(parsed) ? asText(parsed.name) : undefined))
  if (found === undefined) return { state: 'absent', name, yaml: '' }
  const sanitized = sanitizeProfile(found.text, ctx)
  const parsed = parseYaml(found.text)
  return {
    state: 'captured',
    name: sanitized.name ?? name,
    yaml: sanitized.yaml,
    ...(isRecord(parsed) ? { parsed } : {}),
  }
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function modelEndpoint(parsed: Record<string, unknown>): { scheme?: string; host: string } | undefined {
  const candidates: string[] = []
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && isLocatorKey(key)) candidates.push(value)
    if (typeof value === 'string' && JSON_STRING_KEYS.has(key.toLowerCase())) {
      const nested = parseJsonObject(value)
      if (nested !== undefined) for (const [inner, item] of Object.entries(nested)) if (typeof item === 'string' && isLocatorKey(inner)) candidates.push(item)
    }
  }
  for (const candidate of candidates) {
    const structure = urlStructure(candidate)
    if (structure !== undefined) return structure
  }
  return undefined
}

async function readModel(configRoot: string, profileId: string | undefined, ctx: SanitizeContext): Promise<{ state: SectionState; params?: Record<string, unknown>; endpoint?: { scheme?: string; host: string } }> {
  if (profileId === undefined) return { state: 'absent' }
  const found = await findDocument(join(configRoot, 'models'), profileId, parsed => (isRecord(parsed) ? asText(parsed.id) ?? asText(parsed.name) : undefined))
  if (found === undefined) return { state: 'absent' }
  const parsed = parseYaml(found.text)
  if (!isRecord(parsed)) throw new AgentConfigError('malformed')
  const rest: Record<string, unknown> = { ...parsed }
  delete rest.name
  delete rest.id
  const endpoint = modelEndpoint(parsed)
  return {
    state: 'captured',
    params: sanitizeTree(rest, ctx) as Record<string, unknown>,
    ...(endpoint === undefined ? {} : { endpoint }),
  }
}

interface SettingsProjection {
  state: SectionState
  defaultAgent?: string
  activeModel?: string
  projectSkillsEnabled?: boolean
  digest?: string
}

async function readSettings(configRoot: string): Promise<SettingsProjection> {
  const raw = await readConfigFile(join(configRoot, 'settings.yaml'))
  if (raw === undefined) return { state: 'absent' }
  const parsed = parseYaml(raw)
  if (!isRecord(parsed)) throw new AgentConfigError('malformed')
  const agent = isRecord(parsed.agent) ? parsed.agent : undefined
  const model = isRecord(parsed.model) ? parsed.model : undefined
  const modelProfile = model !== undefined && isRecord(model.profile) ? model.profile : undefined
  const project = isRecord(parsed.project) ? parsed.project : undefined
  const projection: SettingsProjection = { state: 'captured' }
  const defaultAgent = agent === undefined ? undefined : asText(agent.default_profile)
  if (defaultAgent !== undefined) projection.defaultAgent = defaultAgent
  const activeModel = modelProfile === undefined ? undefined : asText(modelProfile.active)
  if (activeModel !== undefined) projection.activeModel = activeModel
  if (project !== undefined && typeof project.skills_enabled === 'boolean') projection.projectSkillsEnabled = project.skills_enabled
  const isolated: SanitizeContext = { roots: [], redacted: [], reduced: [] }
  projection.digest = sha256Hex(Buffer.from(canonicalAgentConfigJson(sanitizeTree(parsed, isolated)), 'utf8'))
  return projection
}

type SelectionSource = 'session' | 'settings' | 'profile' | 'absent'

function selectionOf(sessionValue: string | undefined, settingsValue: string | undefined): { value: string; source: SelectionSource } {
  if (sessionValue !== undefined) return { value: sessionValue, source: 'session' }
  if (settingsValue !== undefined) return { value: settingsValue, source: 'settings' }
  return { value: '', source: 'absent' }
}

interface SkillScope {
  paths: string[]
  inlineNames: string[]
  inline: Array<{ name: string; digest: string }>
  sharedUser: boolean
  project: boolean
}

function skillScope(profile: Record<string, unknown> | undefined): SkillScope {
  const skills = profile !== undefined && isRecord(profile.skills) ? profile.skills : undefined
  const paths = skills !== undefined && Array.isArray(skills.paths) ? skills.paths.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
  const inline = skills !== undefined && Array.isArray(skills.inline)
    ? skills.inline.filter(isRecord).flatMap(item => {
      const name = asText(item.name)
      return name === undefined ? [] : [{ name, digest: sha256Hex(Buffer.from(canonicalAgentConfigJson(item), 'utf8')) }]
    })
    : []
  return {
    paths,
    inlineNames: inline.map(item => item.name),
    inline,
    sharedUser: skills === undefined || skills.auto_load_user_agents_skills !== false,
    project: skills === undefined || skills.auto_load_cwd_agents_skills !== false,
  }
}

interface SkillEntry {
  name: string
  origin: 'configRoot' | 'rolePath' | 'userHome' | 'project' | 'inline'
  linked?: true
  digest: string
}

const SKILL_MAX_DEPTH = 2
const SKILL_FILE = 'SKILL.md'

interface SkillCollector {
  skills: SkillEntry[]
  names: Set<string>
}

async function registerSkill(directory: string, fallbackName: string, origin: SkillEntry['origin'], linked: boolean, collector: SkillCollector): Promise<boolean> {
  const content = await readConfigFile(join(directory, SKILL_FILE))
  if (content === undefined) return false
  let name = fallbackName
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/)
  if (match) {
    const frontmatter = parseYaml(match[1]!)
    const declared = isRecord(frontmatter) ? asText(frontmatter.name) : undefined
    if (declared !== undefined) name = declared
  }
  const key = name.toLowerCase()
  if (collector.names.has(key)) return true
  collector.names.add(key)
  collector.skills.push({
    name,
    origin,
    ...(linked ? { linked: true as const } : {}),
    digest: sha256Hex(Buffer.from(content, 'utf8')),
  })
  return true
}

async function walkSkills(directory: string, entries: Dirent[], level: number, origin: SkillEntry['origin'], collector: SkillCollector): Promise<void> {
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const child = join(directory, entry.name)
    if (await registerSkill(child, entry.name, origin, entry.isSymbolicLink(), collector)) continue
    if (level >= SKILL_MAX_DEPTH) continue
    const next = await readDirectory(child)
    if (next.state === 'captured') await walkSkills(child, next.entries, level + 1, origin, collector)
  }
}

async function readSkillRoot(root: string, origin: SkillEntry['origin'], collector: SkillCollector): Promise<SectionState> {
  const { state, entries } = await readDirectory(root)
  if (state === 'absent') return 'absent'
  if (await registerSkill(root, basename(root), origin, false, collector)) return 'captured'
  await walkSkills(root, entries, 1, origin, collector)
  return 'captured'
}

function resolveSkillPath(path: string, primaryCwd: string | undefined, homeDir: string): string | undefined {
  if (path === '~') return homeDir
  if (HOME_ABSOLUTE.test(path)) return join(homeDir, path.slice(2))
  if (isAbsolute(path)) return path
  return primaryCwd === undefined ? undefined : resolve(primaryCwd, path)
}

async function readSkills(input: { configRoot: string; profile?: Record<string, unknown>; primaryCwd?: string; projectSkillsEnabled?: boolean; homeDir: string }): Promise<{ state: SectionState; skills: SkillEntry[] }> {
  const scope = skillScope(input.profile)
  const collected: SkillCollector = { skills: [], names: new Set() }
  let captured = false
  let unresolved = false
  for (const path of scope.paths) {
    const resolved = resolveSkillPath(path, input.primaryCwd, input.homeDir)
    if (resolved === undefined) {
      unresolved = true
      continue
    }
    if (await readSkillRoot(resolved, 'rolePath', collected) === 'captured') captured = true
  }
  if (await readSkillRoot(join(input.configRoot, 'skills'), 'configRoot', collected) === 'captured') captured = true
  if (scope.sharedUser && await readSkillRoot(join(input.homeDir, '.agents', 'skills'), 'userHome', collected) === 'captured') captured = true
  if (scope.project && input.projectSkillsEnabled === true && input.primaryCwd !== undefined) {
    if (await readSkillRoot(join(input.primaryCwd, '.agents', 'skills'), 'project', collected) === 'captured') captured = true
  }
  for (const inline of scope.inline) {
    const key = inline.name.toLowerCase()
    if (collected.names.has(key)) continue
    collected.names.add(key)
    collected.skills.push({ name: inline.name, origin: 'inline', digest: inline.digest })
  }
  collected.skills.sort((left, right) => (left.name === right.name ? compareText(left.origin, right.origin) : compareText(left.name, right.name)))
  if (unresolved) return { state: 'partial', skills: collected.skills }
  return { state: scope.inline.length || captured ? 'captured' : 'absent', skills: collected.skills }
}

function connectionDigest(server: Record<string, unknown>): string | undefined {
  const command = asText(server.command)
  if (command !== undefined) {
    const args = Array.isArray(server.args) ? server.args.filter((item): item is string => typeof item === 'string') : []
    return sha256Hex(canonicalAgentConfigJson([command, ...args]))
  }
  const url = asText(server.url)
  return url === undefined ? undefined : sha256Hex(canonicalAgentConfigJson([url]))
}

interface McpServer {
  name: string
  transport?: string
  enabled?: boolean
  executable?: string
  argCount?: number
  host?: string
  connectionDigest?: string
}

function mcpServer(server: unknown): McpServer | undefined {
  if (!isRecord(server)) return undefined
  const name = asText(server.name)
  if (name === undefined) return undefined
  const transport = asText(server.transport)
  const command = asText(server.command)
  const args = Array.isArray(server.args) ? server.args.filter((item): item is string => typeof item === 'string') : undefined
  const url = asText(server.url)
  const digest = connectionDigest(server)
  const executable = command === undefined ? undefined : lastSegment(command)
  return {
    name,
    ...(transport === undefined ? {} : { transport }),
    ...(typeof server.enabled === 'boolean' ? { enabled: server.enabled } : {}),
    ...(executable === undefined || /[:*?"<>|\\/]/.test(executable) ? {} : { executable }),
    ...(args === undefined ? {} : { argCount: args.length }),
    ...(url === undefined ? {} : (urlStructure(url)?.host === undefined ? {} : { host: urlStructure(url)!.host })),
    ...(digest === undefined ? {} : { connectionDigest: digest }),
  }
}

function readMcpServers(profile: Record<string, unknown> | undefined): { state: SectionState; servers: McpServer[] } {
  if (profile === undefined) return { state: 'absent', servers: [] }
  const declared = isRecord(profile.tools) && Array.isArray(profile.tools.mcp) ? profile.tools.mcp : []
  const byName = new Map<string, McpServer>()
  for (const entry of declared) {
    const server = mcpServer(entry)
    if (server !== undefined) byName.set(server.name, server)
  }
  return { state: 'captured', servers: [...byName.values()].sort((left, right) => compareText(left.name, right.name)) }
}

interface HookEntry {
  id?: string
  event?: string
  enabled?: boolean
  mode?: string
  runType?: string
}

async function readHooks(configRoot: string): Promise<{ state: SectionState; file?: string; count: number; events: string[]; entries: HookEntry[]; settingsDigest?: string }> {
  let document: Record<string, unknown> | undefined
  let file: string | undefined
  for (const [name, kind] of [['hooks.yaml', 'yaml'], ['hooks.yml', 'yaml'], ['hooks.json', 'json']] as const) {
    const raw = await readConfigFile(join(configRoot, 'hooks', name))
    if (raw === undefined) continue
    const parsed = kind === 'json' ? (() => {
      try {
        return JSON.parse(raw)
      } catch {
        throw new AgentConfigError('malformed')
      }
    })() : parseYaml(raw)
    if (!isRecord(parsed)) throw new AgentConfigError('malformed')
    document = parsed
    file = name
    break
  }
  if (document === undefined) return { state: 'absent', count: 0, events: [], entries: [] }
  const declared = Array.isArray(document.hooks) ? document.hooks : []
  if (declared.length > AGENT_CONFIG_DIR_MAX_ENTRIES) throw new AgentConfigError('malformed')
  const events = new Set<string>()
  const entries: HookEntry[] = []
  for (const entry of declared) {
    if (!isRecord(entry)) continue
    const single = asText(entry.event)
    if (single !== undefined) events.add(single)
    const run = isRecord(entry.run) ? entry.run : undefined
    const execution = isRecord(entry.execution) ? entry.execution : undefined
    entries.push({
      ...(asText(entry.id) === undefined ? {} : { id: asText(entry.id)! }),
      ...(single === undefined ? {} : { event: single }),
      ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
      ...(execution === undefined || asText(execution.mode) === undefined ? {} : { mode: asText(execution.mode)! }),
      ...(run === undefined || asText(run.type) === undefined ? {} : { runType: asText(run.type)! }),
    })
  }
  const settings = isRecord(document.settings)
    ? sanitizeTree(document.settings, { roots: [], redacted: [], reduced: [] })
    : undefined
  const settingsDigest = settings !== undefined && Object.keys(settings as Record<string, unknown>).length
    ? sha256Hex(canonicalAgentConfigJson(settings))
    : undefined
  return {
    state: 'captured',
    ...(file === undefined ? {} : { file }),
    count: declared.length,
    events: [...events].sort(),
    entries,
    ...(settingsDigest === undefined ? {} : { settingsDigest }),
  }
}

export async function buildAgentConfigSnapshot(input: {
  configRoot: string
  facts: AgentConfigFacts
  homeDir?: string
  repositoryRoots?: readonly string[]
}): Promise<AgentConfigSnapshot> {
  try {
    const info = await stat(input.configRoot)
    if (!info.isDirectory()) throw new AgentConfigError('unavailable')
  } catch (error) {
    if (error instanceof AgentConfigError) throw error
    throw new AgentConfigError('unavailable')
  }
  const ctx: SanitizeContext = { roots: input.repositoryRoots ?? [], redacted: [], reduced: [] }
  const settings = await readSettings(input.configRoot)
  const agent = selectionOf(input.facts.agentProfile, settings.defaultAgent)
  const profile = await readProfile(input.configRoot, agent.source === 'absent' ? undefined : agent.value, ctx)
  const boundModel = profile.parsed !== undefined && isRecord(profile.parsed.model)
    ? asText((profile.parsed.model as Record<string, unknown>).profile_id)
    : undefined
  const modelSelector = input.facts.modelProfileId ?? boundModel ?? settings.activeModel
  const model = await readModel(input.configRoot, modelSelector, ctx)
  const skills = await readSkills({
    configRoot: input.configRoot,
    ...(profile.parsed === undefined ? {} : { profile: profile.parsed }),
    ...(input.facts.primaryCwd === undefined ? {} : { primaryCwd: input.facts.primaryCwd }),
    ...(settings.projectSkillsEnabled === undefined ? {} : { projectSkillsEnabled: settings.projectSkillsEnabled }),
    homeDir: input.homeDir ?? homedir(),
  })
  const mcp = readMcpServers(profile.parsed)
  const hooks = await readHooks(input.configRoot)
  const payload: Record<string, unknown> = {
    schema: AGENT_CONFIG_SCHEMA,
    platform: platformOf(),
    ...(input.facts.appVersion === undefined ? {} : { runtime: { appVersion: input.facts.appVersion } }),
    selection: {
      agentProfile: { name: agent.value, source: agent.source },
      modelProfile: {
        id: modelSelector ?? '',
        source: input.facts.modelProfileId !== undefined ? 'session' : boundModel !== undefined ? 'profile' : modelSelector === undefined ? 'absent' : 'settings',
      },
    },
    ...(settings.state === 'captured'
      ? {
        settings: {
          ...(settings.defaultAgent === undefined ? {} : { defaultAgent: settings.defaultAgent }),
          ...(settings.activeModel === undefined ? {} : { activeModel: settings.activeModel }),
          ...(settings.projectSkillsEnabled === undefined ? {} : { projectSkillsEnabled: settings.projectSkillsEnabled }),
          ...(settings.digest === undefined ? {} : { digest: settings.digest }),
        },
      }
      : {}),
    profile: { name: profile.name, yaml: profile.yaml },
    model: {
      profileId: modelSelector ?? '',
      provider: input.facts.modelProvider ?? '',
      modelId: input.facts.modelId ?? '',
      ...(model.endpoint === undefined ? {} : { endpoint: model.endpoint }),
      params: model.params ?? {},
    },
    skills: skills.skills,
    mcp: { servers: mcp.servers },
    hooks: {
      ...(hooks.file === undefined ? {} : { file: hooks.file }),
      count: hooks.count,
      events: hooks.events,
      entries: hooks.entries,
      ...(hooks.settingsDigest === undefined ? {} : { settingsDigest: hooks.settingsDigest }),
    },
    sections: {
      settings: settings.state,
      profile: profile.state,
      model: model.state,
      skills: skills.state,
      mcp: mcp.state,
      hooks: hooks.state,
    },
    redacted: [...new Set(ctx.redacted)].sort(),
    reduced: [...new Set(ctx.reduced)].sort(),
    truncated: false,
  }
  const bytes = Buffer.from(canonicalAgentConfigJson(payload), 'utf8')
  if (bytes.length > AGENT_CONFIG_MAX_BYTES) throw new AgentConfigError('oversize')
  return { payload, bytes, contentHash: sha256Hex(bytes), redacted: [...new Set(ctx.redacted)].sort(), reduced: [...new Set(ctx.reduced)].sort() }
}

export function agentConfigUnit(input: { sessionId: string; contentHash: string; size: number; workspaceKind: WorkspaceKind; capturedAt: string; bytes: Buffer; createdAt: string }): EnqueueRequest {
  return {
    kind: 'agent_config',
    idempotencyKey: `agent-config:${input.sessionId}:${input.contentHash}`,
    sessionId: input.sessionId,
    createdAt: input.createdAt,
    payload: JSON.stringify({
      schema: AGENT_CONFIG_SCHEMA,
      sessionId: input.sessionId,
      contentHash: input.contentHash,
      workspaceKind: input.workspaceKind,
      capturedAt: input.capturedAt,
      agentConfig: { sha256: input.contentHash, size: input.size },
    }),
    blobs: [{ sha256: input.contentHash, bytes: input.bytes }],
  }
}
