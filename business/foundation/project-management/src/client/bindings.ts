// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep, win32 } from 'node:path'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { BindingInventory, DirectoryBindingMatch, DirectoryBinding, DirectoryBindingSnapshot, DirectoryResolution, DirectorySelection, DirectorySnapshotVerification, MemberDirectoryBinding, Project, ProjectLocalCommand } from '../contract.js'
import { fail, object, keys, id, revision, canonicalJson } from '../shared/validation.js'
import { checkoutMembership, inspectDirectory, inspectRepository, resolveGitEnvironment, sameCanonicalPath, siblingCheckoutRoots } from './repository.js'
interface State { schema: 2; bindings: DirectoryBinding[]; selections: Record<string, DirectorySelection>; operations: Record<string, { request: string; result: unknown }> }
const queues = new Map<string, Promise<void>>()
type LocalBinding = DirectoryBinding & { lifecycleId: string | null }
const bindingFields = ['projectId', 'bindingId', 'revision', 'root']
const bindingKey = (binding: Pick<DirectoryBinding, 'projectId' | 'bindingId'>) => JSON.stringify([binding.projectId, binding.bindingId])

function bindingSnapshots(state: State, include: (binding: DirectoryBinding) => boolean) {
  const bindings = new Map<string, LocalBinding>()
  for (const binding of state.bindings) {
    if (include(binding)) bindings.set(bindingKey(binding), { ...binding, lifecycleId: null })
  }
  if (!bindings.size) return bindings
  const creations = new Map<string, { ids: string[]; includesRoot: boolean }>()
  const removals = new Map<string, number>()
  for (const [operationId, operation] of Object.entries(state.operations)) {
    const request = JSON.parse(operation.request)
    if (request?.action !== 'binding.remove' && request?.action !== 'binding.set') continue
    const key = bindingKey(request)
    const binding = bindings.get(key)
    if (!binding) continue
    if (request.action === 'binding.remove') {
      removals.set(key, (removals.get(key) ?? 0) + 1)
      continue
    }
    if (request.expectedRevision !== 0 || request.operationId !== operationId
      || typeof request.root !== 'string' || !isAbsolute(request.root) || request.root.includes('\0')) continue
    const result = operation.result as Partial<DirectoryBinding> | null
    if (result?.projectId !== binding.projectId || result.bindingId !== binding.bindingId || result.revision !== 1
      || Object.keys(result).some(field => !bindingFields.includes(field))
      || typeof result.root !== 'string' || !isAbsolute(result.root) || result.root.includes('\0')
      || (request.requireCanonical && request.root !== result.root)) continue
    const evidence = creations.get(key) ?? { ids: [], includesRoot: false }
    evidence.ids.push(operationId)
    if (result.root === binding.root) evidence.includesRoot = true
    creations.set(key, evidence)
  }
  for (const [key, { ids, includesRoot }] of creations) {
    const binding = bindings.get(key)!
    if (ids.length <= (removals.get(key) ?? 0) || (binding.revision === 1 && !includesRoot)) continue
    binding.lifecycleId = createHash('sha256').update(canonicalJson(ids.sort())).digest('hex')
  }
  return bindings
}

function matchesSnapshot(binding: LocalBinding, expected: LocalBinding | undefined) {
  return expected !== undefined && binding.revision === expected.revision && binding.root === expected.root && binding.lifecycleId === expected.lifecycleId
}

async function inspectBoundDirectory(binding: DirectoryBinding) {
  const inspected = await inspectDirectory(binding.root, binding)
  if (inspected.valid && inspected.root !== binding.root) {
    return { contractVersion: 1, valid: false, reason: 'directory-root-changed', diagnostic: 'Configured directory now resolves to another real path', binding } satisfies DirectoryResolution
  }
  return inspected
}

async function inspectMemberDirectory(binding: DirectoryBinding) {
  try {
    return await inspectBoundDirectory(binding)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      return { contractVersion: 1, valid: false, reason: 'directory-inaccessible', diagnostic: '项目目录存在循环链接，无法访问' } satisfies DirectoryResolution
    }
    return fail(500, 'directory-inspection-failed', '无法核实项目工作目录')
  }
}

export interface PathBindingMatch {
  binding: DirectoryBinding
  selected: boolean
  exact: boolean
  depth: number
  matchKind: DirectoryBindingMatch['matchKind']
}

function trimTrailingSeparators(value: string, separator: string): string {
  if (separator === '\\') {
    const normalized = win32.normalize(value)
    const root = win32.parse(normalized).root
    return normalized === root ? normalized : normalized.replace(/\\+$/, '')
  }
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}
export function directoryMatchKind(cwd: string, root: string, platform: NodeJS.Platform = process.platform): 'exact' | 'ancestor' | null {
  if (platform === 'win32') {
    const normCwd = trimTrailingSeparators(cwd, '\\').toLowerCase()
    const normRoot = trimTrailingSeparators(root, '\\').toLowerCase()
    if (normCwd === normRoot) return 'exact'
    const rel = win32.relative(normRoot, normCwd)
    if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('..\\') && !win32.isAbsolute(rel)) return 'ancestor'
    return null
  }
  const normCwd = trimTrailingSeparators(cwd, '/')
  const normRoot = trimTrailingSeparators(root, '/')
  if (normCwd === normRoot) return 'exact'
  const rel = relative(normRoot, normCwd)
  if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) return 'ancestor'
  return null
}
export function bindingStore(dataDir: string, authority: string, subject: string) {
  const directory = join(dataDir, 'bindings', createHash('sha256').update(JSON.stringify([authority, subject])).digest('hex'))
  const file = join(directory, 'state.json')
  const read = async (): Promise<State> => {
    let raw: string
    try { raw = await readFile(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema: 2, bindings: [], selections: {}, operations: {} }; throw error }
    const v = object(JSON.parse(raw)); keys(v, ['schema', 'bindings', 'selections', 'operations'])
    if ((v.schema !== 1 && v.schema !== 2) || !Array.isArray(v.bindings)) throw new Error('Invalid local project binding store')
    for (const raw of v.bindings) {
      const b = object(raw); keys(b, v.schema === 1 ? [...bindingFields, 'repositoryId'] : bindingFields)
      id(b.projectId); if (v.schema === 1) { id(b.repositoryId); delete b.repositoryId } id(b.bindingId); revision(b.revision, 1)
      if (typeof b.root !== 'string' || !isAbsolute(b.root) || b.root.includes('\0')) throw new Error('Invalid stored directory')
    }
    if (new Set(v.bindings.map(b => JSON.stringify([b.projectId, b.bindingId]))).size !== v.bindings.length) throw new Error('Duplicate stored bindings')
    const selections = object(v.selections), operations = object(v.operations)
    for (const [key, raw] of Object.entries(selections)) {
      id(key); const s = object(raw); keys(s, ['revision', 'bindingId']); revision(s.revision, 1); if (s.bindingId !== null) id(s.bindingId)
      if (s.bindingId !== null && !v.bindings.some(b => b.projectId === key && b.bindingId === s.bindingId)) throw new Error('Selection points to missing binding')
    }
    for (const [key, raw] of Object.entries(operations)) { id(key); const op = object(raw); keys(op, ['request', 'result']); if (typeof op.request !== 'string' || !Object.hasOwn(op, 'result')) throw new Error('Invalid stored operation'); JSON.parse(op.request) }
    if (v.schema === 1) {
      for (const raw of Object.values(operations)) {
        const op = object(raw), request = object(JSON.parse(String(op.request)))
        if (request.action === 'binding.set' || request.action === 'binding.select') {
          id(request.repositoryId); delete request.repositoryId; op.request = canonicalJson(request)
          if (request.action === 'binding.set') { const result = object(op.result); id(result.repositoryId); delete result.repositoryId }
        }
      }
    }
    v.schema = 2
    return v as unknown as State
  }
  const selected = (s: State, projectId: string): DirectorySelection => Object.hasOwn(s.selections, projectId) ? s.selections[projectId]! : { revision: 0, bindingId: null }
  const run = async (request: ProjectLocalCommand, project: Project): Promise<unknown> => {
    const state = await read()
    if ((request.action === 'binding.resolve' || request.action === 'binding.verify-snapshot') && request.expectedLifecycleId !== undefined) {
      const target = (binding: DirectoryBinding) => binding.projectId === request.projectId && binding.bindingId === request.bindingId
      const current = bindingSnapshots(state, target).values().next().value
      if (!current) return { contractVersion: 1, valid: false, reason: 'binding-missing', diagnostic: '项目目录已解绑' } satisfies DirectoryResolution
      if (!current.lifecycleId) return { contractVersion: 1, valid: false, reason: 'binding-lifecycle-unverified', diagnostic: '无法核实项目目录的创建记录' } satisfies DirectoryResolution
      const { lifecycleId, ...binding } = current
      const conflict = { contractVersion: 1, valid: false, reason: 'binding-revision-conflict', diagnostic: '项目目录绑定已变化，请重新选择' } satisfies DirectoryResolution
      const revision = request.action === 'binding.resolve' ? request.expectedRevision : request.revision
      const root = request.action === 'binding.resolve' ? request.expectedRoot : request.root
      if (lifecycleId !== request.expectedLifecycleId || binding.revision !== revision || binding.root !== root) return conflict
      const inspected = await inspectMemberDirectory(binding)
      if (!inspected.valid) return inspected
      if (!matchesSnapshot(current, bindingSnapshots(await read(), target).get(bindingKey(binding)))) return conflict
      const resolved = { ...inspected, subject, lifecycleId } satisfies DirectoryResolution
      return request.action === 'binding.resolve' ? resolved
        : { ...resolved, bindingState: 'unchanged', currentRevision: binding.revision } satisfies DirectorySnapshotVerification
    }
    if (request.action === 'binding.list') return { contractVersion: 1, bindings: state.bindings.filter(b => b.projectId === project.projectId), selection: selected(state, project.projectId) } satisfies BindingInventory
    if (request.action === 'binding.selected') {
      const selection = selected(state, project.projectId)
      const binding = state.bindings.find(item => item.projectId === project.projectId && item.bindingId === selection.bindingId)
      if (!binding) return { contractVersion: 1, valid: false, subject, reason: 'binding-missing', diagnostic: '请先设置本机项目根目录。', selection }
      const inspected = await inspectDirectory(binding.root, binding)
      if (!inspected.valid) return { ...inspected, subject, selection }
      if (inspected.root !== binding.root) return { contractVersion: 1, valid: false, subject, reason: 'directory-root-changed', diagnostic: 'Configured directory now resolves to another real path', selection }
      const current = await read()
      if (canonicalJson(selected(current, project.projectId)) !== canonicalJson(selection) || !current.bindings.some(item => canonicalJson(item) === canonicalJson(binding))) {
        return { contractVersion: 1, valid: false, subject, reason: 'binding-revision-conflict', diagnostic: 'Project directory selection changed; inspect it again', selection }
      }
      return { ...inspected, subject, selection }
    }
    if (request.action === 'binding.verify-snapshot' || request.action === 'binding.repository-resolve') {
      const original: DirectoryBinding = { projectId: request.projectId, bindingId: request.bindingId, revision: request.revision, root: request.root }
      const inspected = await inspectDirectory(request.root, original)
      if (!inspected.valid) return inspected
      if (inspected.root !== request.root) return { contractVersion: 1, valid: false, reason: 'directory-root-changed', diagnostic: 'Original directory now resolves to a different root', binding: original } satisfies DirectorySnapshotVerification
      if (request.action === 'binding.repository-resolve') {
        const configured = project.repositories.find(repo => repo.repositoryId === request.repositoryId)
        if (!configured) return fail(400, 'repository-reference-mismatch', 'repository is not in project')
        const repository = await inspectRepository(request.root, configured, original)
        return repository.valid ? { ...repository, subject } : repository
      }
      const current = state.bindings.find(b => b.projectId === request.projectId && b.bindingId === request.bindingId)
      const bindingState = !current ? 'missing' : current.revision === request.revision && current.root === request.root ? 'unchanged' : 'changed'
      return { ...inspected, subject, bindingState, ...(current ? { currentRevision: current.revision } : {}) } satisfies DirectorySnapshotVerification
    }
    const bindingId = request.action === 'binding.resolve' ? request.bindingId ?? selected(state, project.projectId).bindingId : request.bindingId
    const binding = state.bindings.find(b => b.projectId === project.projectId && b.bindingId === bindingId)
    if (request.action === 'binding.resolve') {
      if (!binding) return { contractVersion: 1, valid: false, reason: 'binding-missing', diagnostic: 'Configure a local project root directory' } satisfies DirectoryResolution
      if (request.expectedRevision !== undefined && request.expectedRevision !== binding.revision) return { contractVersion: 1, valid: false, reason: 'binding-revision-conflict', diagnostic: 'Binding changed; read the current revision', binding } satisfies DirectoryResolution
      const result = await inspectBoundDirectory(binding)
      return result.valid ? { ...result, subject } satisfies DirectoryResolution : result
    }
    const serialized = canonicalJson(request)
    const previous = Object.hasOwn(state.operations, request.operationId) ? state.operations[request.operationId] : undefined
    if (previous) { if (previous.request !== serialized) return fail(409, 'operation-conflict', 'operationId was used for another request'); return previous.result }
    let result: DirectoryBinding | DirectorySelection | { removed: DirectoryBinding; selection: DirectorySelection }
    if (request.action === 'binding.set') {
      if ((binding?.revision ?? 0) !== request.expectedRevision) return fail(409, 'revision-conflict', 'binding changed')
      if (request.expectedSelectionRevision !== undefined && selected(state, project.projectId).revision !== request.expectedSelectionRevision) return fail(409, 'revision-conflict', 'selection changed')
      const inspected = await inspectDirectory(request.root)
      if (!inspected.valid) return inspected
      if (request.requireCanonical && inspected.root !== request.root) return fail(409, 'directory-root-changed', '本机目录已变化')
      result = { projectId: project.projectId, bindingId: request.bindingId, revision: (binding?.revision ?? 0) + 1, root: inspected.root }
      state.bindings = [...state.bindings.filter(b => !(b.projectId === project.projectId && b.bindingId === request.bindingId)), result]
      if (request.expectedSelectionRevision !== undefined) Object.defineProperty(state.selections, project.projectId, { value: { revision: request.expectedSelectionRevision + 1, bindingId: result.bindingId }, enumerable: true, writable: true, configurable: true })
    } else if (request.action === 'binding.remove') {
      if (!binding) return fail(404, 'binding-missing', 'binding does not exist')
      const selection = selected(state, project.projectId)
      if (binding.revision !== request.expectedRevision || selection.revision !== request.expectedSelectionRevision) return fail(409, 'revision-conflict', 'binding or selection changed')
      state.bindings = state.bindings.filter(b => b !== binding)
      const next = selection.bindingId === binding.bindingId ? { revision: selection.revision + 1, bindingId: null } : selection
      if (next !== selection) Object.defineProperty(state.selections, project.projectId, { value: next, enumerable: true, writable: true, configurable: true })
      result = { removed: binding, selection: next }
    } else {
      if (!binding) return fail(404, 'binding-missing', 'binding does not exist')
      if (selected(state, project.projectId).revision !== request.expectedRevision) return fail(409, 'revision-conflict', 'selection changed')
      result = { revision: request.expectedRevision + 1, bindingId: binding.bindingId }
      Object.defineProperty(state.selections, project.projectId, { value: result, enumerable: true, writable: true, configurable: true })
    }
    Object.defineProperty(state.operations, request.operationId, { value: { request: serialized, result }, enumerable: true, writable: true, configurable: true })
    const staged = `${file}.${randomUUID()}.tmp`
    try {
      const handle = await open(staged, 'wx', 0o600)
      try { await handle.writeFile(JSON.stringify(state)); await handle.sync() } finally { await handle.close() }
      await rename(staged, file)
    } finally { await rm(staged, { force: true }) }
    return result
  }
  const pathCandidates = async (state: State, cwd: string): Promise<PathBindingMatch[]> => {
    let gitEnvironment: ReturnType<typeof resolveGitEnvironment> | undefined
    const environment = () => gitEnvironment ??= resolveGitEnvironment()
    const membership = await checkoutMembership(cwd, environment)
    const siblings = membership ? await siblingCheckoutRoots(membership) : []
    const matches: PathBindingMatch[] = []
    for (const binding of state.bindings) {
      let matchKind: DirectoryBindingMatch['matchKind'] | null = directoryMatchKind(cwd, binding.root)
      if (!matchKind && membership && siblings.some(candidate => directoryMatchKind(binding.root, candidate) === 'exact')) {
        const inspected = await inspectDirectory(binding.root, binding)
        if (!inspected.valid) {
          if (inspected.reason === 'directory-missing') continue
          return fail(422, inspected.reason, inspected.diagnostic)
        }
        if (!sameCanonicalPath(inspected.root, binding.root)) return fail(409, 'directory-root-changed', 'Configured directory now resolves to another real path')
        const bound = await checkoutMembership(inspected.root, environment)
        if (bound && sameCanonicalPath(bound.root, inspected.root) && sameCanonicalPath(bound.common, membership.common) && (bound.linked || membership.linked)) matchKind = 'worktree'
      }
      if (matchKind) matches.push({ binding, matchKind, selected: selected(state, binding.projectId).bindingId === binding.bindingId, exact: matchKind === 'exact', depth: matchKind === 'worktree' ? 0 : binding.root.length })
    }
    return matches
  }
  return {
    async memberList(requested: DirectoryBindingSnapshot[] | undefined, loadMembers: () => Promise<Map<string, string>>): Promise<MemberDirectoryBinding[]> {
      const filter = requested && new Map(requested.map(item => [bindingKey(item), item]))
      const requestedBinding = (binding: DirectoryBinding) => !filter || filter.has(bindingKey(binding))
      if (filter?.size === 0 || !(await read()).bindings.some(requestedBinding)) return []
      const members = await loadMembers()
      const include = (binding: DirectoryBinding) => members.has(binding.projectId) && requestedBinding(binding)
      const bindings = [...bindingSnapshots(await read(), include).values()]
        .filter(binding => !filter || matchesSnapshot(binding, filter.get(bindingKey(binding))))
      if (!bindings.length) return []
      const inspect = async (binding: LocalBinding): Promise<MemberDirectoryBinding> => {
        const projectName = members.get(binding.projectId)!
        const { lifecycleId, ...directory } = binding
        if (!lifecycleId) return { ...directory, projectName, lifecycleId, valid: false, reason: 'binding-lifecycle-unverified' }
        const result = await inspectMemberDirectory(directory)
        return result.valid ? { ...directory, projectName, lifecycleId, valid: true }
          : { ...directory, projectName, lifecycleId, valid: false, reason: result.reason }
      }
      const results: MemberDirectoryBinding[] = []
      const concurrency = 8
      for (let start = 0; start < bindings.length; start += concurrency) {
        results.push(...await Promise.all(bindings.slice(start, start + concurrency).map(inspect)))
      }
      const current = bindingSnapshots(await read(), include)
      return results.filter(item => matchesSnapshot(item, current.get(bindingKey(item))))
    },
    async inventory(): Promise<{ count: number; fingerprint: string }> {
      const state = await read()
      return { count: state.bindings.length, fingerprint: createHash('sha256').update(canonicalJson({ bindings: [...state.bindings].sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))), selections: state.selections })).digest('hex') }
    },
    async findByPath(canonicalPath: string): Promise<PathBindingMatch[]> {
      const state = await read()
      const matches = await pathCandidates(state, canonicalPath)
      matches.sort((a, b) => (b.depth - a.depth) || (Number(b.selected) - Number(a.selected)) || a.binding.projectId.localeCompare(b.binding.projectId) || a.binding.bindingId.localeCompare(b.binding.bindingId))
      return matches
    },
    async match(cwd: string): Promise<
      | { contractVersion: 1; valid: true; cwd: string; candidates: Array<{ matchKind: DirectoryBindingMatch['matchKind']; binding: DirectoryBinding; selected: boolean }> }
      | Extract<DirectoryResolution, { valid: false }>
    > {
      const inspected = await inspectDirectory(cwd)
      if (!inspected.valid) return inspected
      const state = await read()
      const candidates = (await pathCandidates(state, inspected.root)).map(({ matchKind, binding, selected }) => ({ matchKind, binding, selected }))
      return { contractVersion: 1, valid: true, cwd: inspected.root, candidates }
    },
    async call(request: ProjectLocalCommand, project: Project): Promise<unknown> {
      if (request.action === 'binding.selected' || request.action === 'binding.list' || request.action === 'binding.resolve' || request.action === 'binding.verify-snapshot' || request.action === 'binding.repository-resolve') return run(request, project)
      const previous = queues.get(file) ?? Promise.resolve()
      const next = previous.then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const release = await acquireFileLock(join(directory, 'write.lock'))
        try { return await run(request, project) } finally { await release() }
      })
      const settled = next.then(() => undefined, () => undefined)
      queues.set(file, settled)
      void settled.then(() => { if (queues.get(file) === settled) queues.delete(file) })
      return next
    },
  }
}
