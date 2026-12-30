// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { HookWriterRepositoryInspection, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import type { HookWriter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-registry'
import type { AdapterHookTarget, GitHookTarget, HookBindingState, NativeHookTarget, NativeHookTargetView, NativeHookTool } from '../../contract.js'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') ? value : undefined

export async function codexTargets(call: CallClientPlugin): Promise<NativeHookTargetView[]> {
  const value = await call('agent-adapter-codex', { action: 'adapter.probe' })
  const candidates = record(value) && Array.isArray(value.candidates) ? value.candidates : []
  const views: NativeHookTargetView[] = []
  for (const candidate of candidates) {
    if (!record(candidate) || candidate.kind !== 'cli') continue
    const entry = text(candidate.entry)
    if (!entry) continue
    const inspected = await call('agent-adapter-codex', { command: { action: 'codex.inspect', kind: 'cli', entry } })
    const item = record(inspected) && record(inspected.inspection) ? inspected.inspection : undefined
    const configRoot = item ? text(item.configRoot) : undefined
    const targetPath = item ? text(item.target) : undefined
    const version = item ? text(item.version) : undefined
    if (!configRoot || !targetPath || !version) continue
    views.push({ target: { tool: 'codex', entry, target: targetPath, configRoot, version }, label: 'Codex', writable: false, key: 'hooks.json' })
  }
  return views
}

export async function opencodeTargets(call: CallClientPlugin): Promise<NativeHookTargetView[]> {
  const value = await call('agent-adapter-opencode', { action: 'adapter.probe' })
  const probe = record(value) ? value : undefined
  const provider = probe && record(probe.provider) ? probe.provider : undefined
  const entry = probe ? text(probe.entry) : undefined
  const targetPath = probe ? text(probe.target) : undefined
  const version = provider ? text(provider.version) : undefined
  if (!provider || provider.health !== 'healthy' || !entry || !targetPath || !version) return []
  const listed = await call('agent-adapter-opencode', { action: 'configuration.list' })
  const configuration = record(listed) && record(listed.configuration) ? listed.configuration : undefined
  const configRoot = configuration ? text(configuration.root) : undefined
  return configRoot ? [{ target: { tool: 'opencode', entry, target: targetPath, configRoot, version }, label: 'OpenCode', writable: false, key: 'plugins' }] : []
}

export async function piTargets(call: CallClientPlugin): Promise<NativeHookTargetView[]> {
  const value = await call('agent-adapter-pi', { action: 'adapter.probe' })
  const provider = record(value) && record(value.provider) ? value.provider : undefined
  const version = provider ? text(provider.version) : undefined
  if (!provider || provider.health !== 'healthy' || !version) return []
  const read = await call('agent-adapter-pi', { action: 'pi.config' })
  const configuration = record(read) && record(read.configuration) ? read.configuration : undefined
  const configRoot = configuration ? text(configuration.configRoot) : undefined
  return configRoot ? [{ target: { tool: 'pi', entry: configRoot, target: configRoot, configRoot, version }, label: 'Pi', writable: false, key: 'extensions' }] : []
}

export async function dshTargets(call: CallClientPlugin): Promise<NativeHookTargetView[]> {
  const value = await call('agent-adapter-dsh', { action: 'adapter.probe' })
  const probe = record(value) ? value : undefined
  const provider = probe && record(probe.provider) ? probe.provider : undefined
  const entry = probe ? text(probe.entry) : undefined
  const targetPath = probe ? text(probe.target) : undefined
  const version = provider ? text(provider.version) : undefined
  if (!provider || provider.health !== 'healthy' || !entry || !targetPath || !version) return []
  const listed = await call('agent-adapter-dsh', { action: 'configuration.list', category: 'hook' })
  const configuration = record(listed) && record(listed.configuration) ? listed.configuration : undefined
  const configRoot = configuration ? text(configuration.root) : undefined
  return configRoot ? [{ target: { tool: 'dsh', entry, target: targetPath, configRoot, version }, label: 'DeepSeek Harness', writable: false, key: 'cordis.patch.yml' }] : []
}

type ProbedTool = 'claude-code' | 'agy'

async function adapterTargets(call: CallClientPlugin, tool: ProbedTool): Promise<NativeHookTargetView[]> {
  const probe = await call(`agent-adapter-${tool}`, { action: 'adapter.probe' })
  if (!record(probe) || !record(probe.provider) || probe.provider.health !== 'healthy') return []
  const entry = text(probe.entry)
  const target = text(probe.target)
  const version = text(probe.provider.version)
  const configRoot = text(probe.configRoot)
  if (!entry || !target || !version || !configRoot) return []
  return [{ target: { tool, entry, target, configRoot, version }, label: hookWriterLabel(tool), writable: false, key: hookWriterKind(tool) }]
}

export const claudeCodeTargets = (call: CallClientPlugin) => adapterTargets(call, 'claude-code')
export const agyTargets = (call: CallClientPlugin) => adapterTargets(call, 'agy')

const absolutePath = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)

type HookTargetSource = { targets(): Promise<HookWriterTarget[]>; inspectRepositories?(): Promise<HookWriterRepositoryInspection[]> }

async function assertGitBinding(source: HookTargetSource | undefined, target: GitHookTarget): Promise<void> {
  if (!source) throw new Error('The git Hook binding cannot be verified without its writer')
  if (!absolutePath(target.repo)) throw new Error('A complete git Hook binding is required')
  const declared = await source.targets()
  if (declared.some(item => item.tool === 'git' && item.kind === target.kind && item.binding.repo === target.repo)) return
  const judged = source.inspectRepositories === undefined ? undefined : gitRepositoryState(await source.inspectRepositories(), target.repo)
  if (judged === undefined || judged.state === 'undeclared' || judged.state === 'healthy') throw new Error('Git repository or hook kind is not declared by the hook-writer-git provider')
  throw new Error(judged.reason ?? 'The git Hook provider could not verify this binding')
}

const sameBinding = (target: NativeHookTarget, item: HookWriterTarget): boolean => {
  if (target.tool === 'git' || item.tool !== target.tool) return false
  if (target.tool === 'chrys') return sameConfigRoot(item.binding.configRoot, target.configRoot)
  return item.binding.entry === target.entry && item.binding.target === target.target
    && item.binding.configRoot === target.configRoot && item.version === target.version
    && item.binding.runtimeBindingDigest === target.runtimeBindingDigest
}

export function sameConfigRoot(a: string, b: string): boolean {
  const normalize = (value: string): string => {
    const trimmed = value.replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }
  return normalize(a) === normalize(b)
}

export async function assertNativeHookTarget(call: CallClientPlugin | undefined, target: NativeHookTarget, source?: HookTargetSource): Promise<void> {
  if (!call) throw new Error('The Hook target binding cannot be verified without a client plugin channel')
  if (target.tool === 'git') return await assertGitBinding(source, target)
  if (!source) throw new Error('The Hook target binding cannot be verified without its writer')
  const declared = await source.targets()
  const message = target.tool === 'chrys'
    ? 'iCode instance or configuration changed; inspect the selected installation again'
    : 'Native Hook target changed; read the current targets again'
  if (!declared.some(item => sameBinding(target, item))) throw new Error(message)
}

export function gitRepositoryState(inspected: HookWriterRepositoryInspection[], repo: string): { state: HookBindingState; reason?: string } {
  const declared = inspected.find(item => item.path === repo)
  if (!declared) return { state: 'undeclared', reason: `The git repository ${repo} is no longer declared by the git Hook provider` }
  if (declared.state === 'ok') return { state: 'healthy' }
  if (declared.state === 'unsupported') return { state: 'unsupported', reason: declared.reason ?? `The git repository ${repo} is not usable through its default hooks directory` }
  if (declared.state === 'unknown') return { state: 'unknown', reason: declared.reason ?? `The git repository ${repo} could not be inspected` }
  return { state: 'vanished', reason: declared.reason ?? `The git repository ${repo} is unavailable` }
}

export async function gitBindingState(writer: HookWriter, repo: string): Promise<{ state: HookBindingState; reason?: string }> {
  if (writer.inspectRepositories === undefined) return { state: 'unknown', reason: 'The git Hook provider does not report its declared repositories' }
  try { return gitRepositoryState(await writer.inspectRepositories(), repo) }
  catch (error) { return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) } }
}

const writerLabels: Readonly<Record<string, string>> = { chrys: 'iCode', codex: 'Codex', opencode: 'OpenCode', pi: 'Pi', dsh: 'DeepSeek Harness', 'claude-code': 'Claude Code', agy: 'Antigravity CLI', git: 'Git' }
const writerKinds: Readonly<Record<string, string>> = { chrys: 'hooks', codex: 'hooks.json', opencode: 'plugins', pi: 'extensions', dsh: 'cordis.patch.yml', 'claude-code': 'settings.json', agy: 'hooks.json', git: 'hooks' }
export const hookWriterLabel = (tool: NativeHookTool): string => writerLabels[tool] ?? tool
export const hookWriterKind = (tool: NativeHookTool): string => writerKinds[tool] ?? 'hooks'
const gitWriterVersion = '1.0.0'

export const toWriterTarget = (view: NativeHookTargetView): HookWriterTarget => view.target.tool === 'git'
  ? { tool: 'git', kind: view.key ?? view.target.kind, label: view.label, version: gitWriterVersion, writable: view.writable, binding: { repo: view.target.repo } }
  : { tool: view.target.tool, kind: view.key ?? hookWriterKind(view.target.tool), label: view.label, version: view.target.version, writable: view.writable, binding: { entry: view.target.entry, target: view.target.target, configRoot: view.target.configRoot, ...(view.target.runtimeBindingDigest ? { runtimeBindingDigest: view.target.runtimeBindingDigest } : {}) } }
export const bindingTarget = (target: NativeHookTarget): HookWriterTarget => target.tool === 'git'
  ? { tool: 'git', kind: target.kind, label: hookWriterLabel('git'), version: gitWriterVersion, writable: true, binding: { repo: target.repo } }
  : { tool: target.tool, kind: hookWriterKind(target.tool), label: hookWriterLabel(target.tool), version: target.version, writable: target.tool === 'chrys', binding: { entry: target.entry, target: target.target, configRoot: target.configRoot, ...(target.runtimeBindingDigest ? { runtimeBindingDigest: target.runtimeBindingDigest } : {}) } }
export const toNativeTarget = (target: HookWriterTarget): NativeHookTarget => target.tool === 'git'
  ? { tool: 'git', kind: target.kind, repo: target.binding.repo }
  : { tool: target.tool as AdapterHookTarget['tool'], entry: target.binding.entry, target: target.binding.target, configRoot: target.binding.configRoot, version: target.version, ...(target.binding.runtimeBindingDigest ? { runtimeBindingDigest: target.binding.runtimeBindingDigest } : {}) }
export const toNativeView = (target: HookWriterTarget): NativeHookTargetView => ({
  target: toNativeTarget(target), label: target.label, writable: target.writable, key: target.kind,
})
