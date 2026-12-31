// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { MAX_DISCOVERED_REPOSITORIES } from '@icode-teams/internal-data-tools/repository-discovery'
import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { nativeHookPeerActions } from '../../../foundation/hook-management/src/contract.js'
import { parseIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { chrysHookProviderBundle } from '../../support/chrys-hook-provider.js'
import {
  hookTargets, ICODE_HOOKS, inspectHooks,
  projectHookStatus, readExecutions, registerIcodeHooks, rememberSessionRepositories, rememberTurnRepositories, removeOwnedHooks, repairOwnedHook,
} from '../../../../business/domain/data-platform/src/client/hook-registration.js'
import {
  createHookTargetsCache, discardOwnedBinding, forgetOwnedHook, readBindings,
  type HookChannel, type HookTarget, type IcodeHookTargets as HookTargets,
} from '@icode-teams/internal-data-tools/hook-registration'
import {
  cleanupUnlistedGitBindings, declarableRepositories, declareGitRepositories, hookTargets as attributionHookTargets, registerGitHooks,
  type HookTargets as AttributionHookTargets,
} from '../../../../business/domain/code-attribution/src/client/hook-registration.js'
import { gitAiInstallButtonState } from '../../../../business/domain/code-attribution/src/client/ui/settings.js'
import { GIT_AI_HOOKS } from '../../../../business/domain/code-attribution/src/client/git-ai-hook-definitions.js'
import { inspectGitAiHooks, registerGitAiHooks, removeGitAiHooks, writeGitAiHookHandler } from '../../../../business/domain/code-attribution/src/client/git-ai-hook.js'
import { createGitAiService } from '../../../../business/domain/code-attribution/src/client/git-ai-service.js'
import { LocalStore as AttributionStore } from '../../../../business/domain/code-attribution/src/client/store.js'
import type { ClientPluginConfig } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { createHookLifecycle } from '../../../../business/domain/data-platform/src/client/hook-lifecycle.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import type { CollectionResult, ConsentResult, HookInspection, HookStatus, HooksResult, StatusProjection } from '../../../../business/domain/data-platform/src/contract.js'


const ICODE_TOOL = { tool: 'chrys', entry: '/e', target: '/e', configRoot: '/c', version: '0.28.0' } as HookTarget
const gitTarget = (kind: string, repo = '/repo'): HookTarget => ({ tool: 'git', kind, repo })
const ICODE_SLUGS = ['session-start', 'after-turn', 'session-end']
const ICODE_EVENTS = ['session_start', 'after_turn', 'session_end']
const REV = (marker: string): string => marker.repeat(64)
const exists = async (path: string): Promise<boolean> => {
  try { await stat(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

interface FakeOptions {
  targets?: HookTarget[]
  failures?: Array<{ tool?: string; message: string }>
  registrations?: (target: HookTarget) => Array<Record<string, unknown>>
  source?: string
  offline?: string
  checked?: Array<Record<string, unknown>>
  checkOffline?: string
  executions?: Array<Record<string, unknown>>
  bindings?: Array<Record<string, unknown>>
  bindingsOffline?: string
  discarded?: Array<Record<string, unknown>>
  discardOffline?: string
}

const fakeManager = (options: FakeOptions = {}) => {
  const calls: Array<Record<string, any>> = []
  const call = (async (_target: string, input: Record<string, any>) => {
    calls.push(input)
    switch (input.action) {
      case 'hook.targets.list':
        if (options.offline) throw new Error(options.offline)
        return { failures: options.failures, targets: (options.targets ?? []).map(target => ({ target, label: 'x', writable: true })) }
      case 'hook.targets.declare':
        return { repositories: input.repositories }
      case 'hooks.list':
        return { registrations: options.registrations?.(input.target) ?? [], revision: REV('0'), source: options.source ?? '/tmp/hooks.yaml' }
      case 'hooks.check':
        if (options.checkOffline) throw new Error(options.checkOffline)
        return { registrations: options.checked ?? [], healthy: true }
      case 'hooks.repair':
        return { repaired: true, revision: REV('4') }
      case 'hooks.executions':
        return { executions: options.executions ?? [] }
      case 'hooks.bindings':
        if (options.bindingsOffline) throw new Error(options.bindingsOffline)
        return { bindings: options.bindings ?? [] }
      case 'hooks.discard':
        if (options.discardOffline) throw new Error(options.discardOffline)
        return { discarded: options.discarded ?? [], revision: REV('e') }
      case 'hooks.plan-deliveries':
        return { source: options.source ?? '/tmp/hooks.yaml', revision: REV('a'), conflicts: [] }
      case 'hooks.commit-deliveries':
        return { source: options.source ?? '/tmp/hooks.yaml', revision: REV('b'), registered: input.deliveries.map((item: { registrationId: string }) => item.registrationId) }
      case 'hooks.register': return { registration: { registrationId: input.registrationId }, revision: REV('1') }
      case 'hooks.update': return { registration: { registrationId: input.registrationId }, revision: REV('2') }
      case 'hooks.remove': return { revision: REV('3') }
      default: throw new Error(`unexpected peer action: ${String(input.action)}`)
    }
  }) as unknown as HookChannel
  return { call, calls }
}

const own = (registrationId: string, revision: string, state = 'configured', owner = 'data-platform'): Record<string, unknown> =>
  ({ registrationId, owner, revision, state })

const checked = (registrationId: string, target: HookTarget, state = 'configured', extra: Record<string, unknown> = {}, owner = 'data-platform'): Record<string, unknown> =>
  ({ registrationId, owner, revision: REV('c'), state, enabled: true, target, source: `/tmp/${registrationId}`, ...extra })

const deadEntry = (registrationId: string, target: HookTarget, reasonCode: string, owner = 'data-platform'): Record<string, unknown> =>
  ({ registrationId, owner, state: 'conflict', conflict: 'Git repository or hook kind is not declared by the hook-writer-git provider', reasonCode, target, source: `/tmp/${registrationId}`, enabled: true })

const binding = (repo: string, kind: string, state = 'healthy', extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ tool: 'git', repo, kind, state, revision: REV('b'), ...extra })

interface AttributionService {
  version: string
  health(): unknown
  call(input: unknown, callPlugin?: HookChannel): Promise<unknown>
}

async function startCodeAttribution(dataDir: string, dependenciesCall?: HookChannel): Promise<{ service: AttributionService; dispose(): Promise<void> }> {
  let service: AttributionService | undefined
  const disposers: Array<() => void | Promise<void>> = []
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
  const { default: codeAttributionClient } = await import('../../../../business/domain/code-attribution/src/client/index.js')
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    effect: (setup: () => void | (() => void | Promise<void>)) => {
      const cleanup = setup()
      if (cleanup) disposers.push(cleanup)
    },
    provide: (_id: string, value: AttributionService) => { service = value },
    observe: {
      run: async (_name: string, _attributes: unknown, work: (operation: { event: () => void; result: () => void }) => Promise<unknown>) =>
        await work({ event: () => {}, result: () => {} }),
    },
  } as unknown as Context
  await codeAttributionClient(ctx, {
    dataDir,
    businessUrl: 'https://hub.example.invalid',
    ...(dependenciesCall ? { dependencies: { call: dependenciesCall } } : {}),
  } as ClientPluginConfig)
  if (!service) throw new Error('code-attribution plugin did not provide its service')
  return {
    service,
    dispose: async () => { for (const cleanup of disposers.splice(0).reverse()) await cleanup() },
  }
}

caseTest('hookTargets keeps only the iCode binding in data-platform and post-commit git bindings in code-attribution', {
  category: 'unit', reason: 'Pure filtering over the `hook.targets.list` response; unrelated tools and git kinds must be dropped, not coerced.',
}, async () => {
  const { call } = fakeManager({ targets: [ICODE_TOOL, { tool: 'codex', entry: '/e', target: '/e', configRoot: '/c', version: '1' }, gitTarget('pre-commit'), gitTarget('post-commit'), gitTarget('commit-msg')] })
  const dpTargets = await hookTargets(call)
  checkpoint.equal(dpTargets.icode?.tool, 'chrys')
  checkpoint.equal(Object.hasOwn(dpTargets, 'git'), false)

  const caTargets = await attributionHookTargets(call)
  checkpoint.equal(caTargets.icode?.tool, 'chrys')
  checkpoint.deepEqual(caTargets.git.map(target => target.kind), ['post-commit'])

  const onlyGitCall = fakeManager({ targets: [gitTarget('post-commit')] }).call
  checkpoint.equal((await hookTargets(onlyGitCall)).icode, undefined)
  const none = await attributionHookTargets(onlyGitCall)
  checkpoint.equal(none.icode, undefined)
  checkpoint.equal(none.git.length, 1)

  await checkpoint.rejects(hookTargets((async () => ({ targets: 'nope' })) as unknown as HookChannel), /绑定清单非法/)
  await checkpoint.rejects(attributionHookTargets((async () => ({ targets: 'nope' })) as unknown as HookChannel), /绑定清单非法/)
})

caseTest('Hook target snapshots are shared within the TTL, invalidated by declarations, and refreshed explicitly', {
  category: 'unit', reason: 'The settings page and one attribution-source switch call hook.targets.list several times; each call probes installed agents (seconds). A per-instance snapshot must keep those reads consistent, while declarations invalidate it and an explicit refresh bypasses it. Failures must not be cached.',
}, async () => {
  let now = 0
  let loads = 0
  let fail = false
  const { call } = fakeManager({ targets: [ICODE_TOOL] })
  const cache = createHookTargetsCache(async () => {
    loads += 1
    if (fail) throw new Error('manager offline')
    return { icode: ICODE_TOOL }
  }, 1_000, () => now)

  const [first, concurrent] = await Promise.all([cache.read(call), cache.read(call)])
  checkpoint.equal(loads, 1, '并发读取共享同一次探测')
  checkpoint.equal(first.icode?.tool, 'chrys')
  checkpoint.equal(concurrent, first)

  now = 999
  await cache.read(call)
  checkpoint.equal(loads, 1, 'TTL 内复用快照')

  cache.invalidate()
  await cache.read(call)
  checkpoint.equal(loads, 2, '声明完成后必须重新探测')

  now += 1_000
  await cache.read(call)
  checkpoint.equal(loads, 3, 'TTL 到期后重新探测')

  await cache.read(call, { refresh: true })
  checkpoint.equal(loads, 4, '显式重新检测绕过快照')

  cache.invalidate()
  now += 1_000
  fail = true
  await checkpoint.rejects(cache.read(call), /manager offline/)
  fail = false
  await cache.read(call)
  checkpoint.equal(loads, 6, '探测失败不写入缓存，下一次必须重试')
})

caseTest('Hook discovery ignores obsolete completions after declarations change', {
  category: 'unit', reason: 'A new declaration must detach an in-flight probe before the next read.',
}, async () => {
  const { call } = fakeManager()
  let finishOld!: (result: HookTargets) => void
  const old = new Promise<HookTargets>(resolve => { finishOld = resolve })
  let loads = 0
  const cache = createHookTargetsCache(() => ++loads === 1 ? old : Promise.resolve({ icode: ICODE_TOOL }))
  const previous = cache.read(call)
  cache.invalidate()
  const fresh = cache.read(call)
  checkpoint.equal(loads, 2)
  checkpoint.equal((await fresh).icode, ICODE_TOOL)
  finishOld({})
  await previous
  checkpoint.equal((await cache.read(call)).icode, ICODE_TOOL)
  checkpoint.equal(loads, 2)
})

caseTest('Partial Hook discovery cannot turn configured registrations into stale cleanup candidates', {
  category: 'unit', reason: 'Only failures outside the collection tools are safe to ignore. Uncertain results must be retried.',
}, async () => {
  const cache = createHookTargetsCache(hookTargets)
  for (const tool of ['chrys', undefined]) {
    const { call } = fakeManager({
      failures: [{ tool, message: 'writer offline' }],
      checked: ICODE_HOOKS.map(hook => checked(hook.slug, ICODE_TOOL)),
    })
    const result = await inspectHooks(call, { consent: true, knownRoots: [], loadTargets: () => cache.read(call) })
    checkpoint.equal(result.state, 'unavailable')
    checkpoint.match(result.detail ?? '', /writer offline/)
    checkpoint.deepEqual(result.entries, [])
  }
  const { call } = fakeManager({ targets: [ICODE_TOOL], failures: [{ tool: 'pi', message: 'pi offline' }, { tool: 'git', message: 'git offline' }] })
  checkpoint.equal((await cache.read(call)).icode, ICODE_TOOL)

  for (const tool of ['chrys', 'git', undefined]) {
    const failed = fakeManager({ failures: [{ tool, message: 'writer offline' }] })
    await checkpoint.rejects(attributionHookTargets(failed.call), /writer offline/)
  }
  const caOk = fakeManager({ targets: [ICODE_TOOL, gitTarget('post-commit')], failures: [{ tool: 'pi', message: 'pi offline' }] })
  const caTargets = await attributionHookTargets(caOk.call)
  checkpoint.equal(caTargets.icode, ICODE_TOOL)
  checkpoint.equal(caTargets.git.length, 1)
})

caseTest('Git AI install button switches from install to installing, then to a disabled installed state', {
  category: 'unit', reason: 'The settings page must not offer a second install once Git AI is present, and a long install must be visibly in progress rather than leaving the primary action unchanged.',
}, () => {
  const idle = gitAiInstallButtonState({ installing: false, installed: false, available: true, busy: false })
  checkpoint.equal(idle.label, '一键安装')
  checkpoint.equal(idle.disabled, false)
  checkpoint.match(idle.className, /ui-button-primary/)

  const installing = gitAiInstallButtonState({ installing: true, installed: false, available: true, busy: true })
  checkpoint.equal(installing.label, '正在安装')
  checkpoint.equal(installing.disabled, true)
  checkpoint.equal(installing.busy, true)
  checkpoint.match(installing.className, /ca-git-ai-installing/)

  const installed = gitAiInstallButtonState({ installing: false, installed: true, available: true, busy: false })
  checkpoint.equal(installed.label, '已安装')
  checkpoint.equal(installed.disabled, true)
  checkpoint.equal(installed.busy, false)
  checkpoint.equal(/ui-button-primary/.test(installed.className), false, '已安装必须回到中性灰按钮')

  const unavailable = gitAiInstallButtonState({ installing: false, installed: false, available: false, busy: false })
  checkpoint.equal(unavailable.label, '一键安装')
  checkpoint.equal(unavailable.disabled, true)

  const otherBusy = gitAiInstallButtonState({ installing: false, installed: false, available: true, busy: true })
  checkpoint.equal(otherBusy.label, '一键安装')
  checkpoint.equal(otherBusy.disabled, true)
})

caseTest('declareGitRepositories forwards the usable declaration verbatim and returns the accepted set', {
  category: 'unit', reason: 'The plugin only owns the request shape (and drops paths the provider would reject); deduplication and validation belong to the git provider behind hook-management.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-declare-'))
  try {
    const repo = join(root, 'repo'); await mkdir(repo); execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })
    const { call, calls } = fakeManager()
    const accepted = await declareGitRepositories(call, [repo, repo, join(root, 'plain')])
    checkpoint.deepEqual(accepted, [repo, repo])
    checkpoint.deepEqual(calls.at(-1), { action: 'hook.targets.declare', tool: 'git', repositories: [repo, repo] })
    await checkpoint.rejects(declareGitRepositories((async () => ({ repositories: [1] })) as unknown as HookChannel, [repo]), /仓库声明非法/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('registerIcodeHooks bounds session start, runs turns in the background and drains session end on exit', {
  category: 'unit', reason: 'The native session drains async hooks at shutdown. A background delivery may remain pending after the process exits.',
}, async () => {
  const { call, calls } = fakeManager()
  await registerIcodeHooks(call, ICODE_TOOL)
  checkpoint.deepEqual(calls.map(item => item.action), ['hooks.plan-deliveries', 'hooks.commit-deliveries'])
  checkpoint.deepEqual(calls[0].deliveries, calls[1].deliveries)
  checkpoint.equal(calls[1].expectedRevision, REV('a'))
  const register = calls[1].deliveries as Array<Record<string, any>>
  checkpoint.equal(register.length, 3)
  checkpoint.deepEqual(register.map(entry => entry.registrationId), ICODE_SLUGS)
  checkpoint.deepEqual(register.map(entry => entry.definition.event), ICODE_EVENTS)
  checkpoint.deepEqual(register[0].definition, {
    event: 'session_start', enabled: true, description: '会话开始时自动记录',
    execution: { mode: 'blocking', timeout_seconds: 3, on_error: 'warn' },
  })
  checkpoint.deepEqual(register[1].definition.execution, { mode: 'fire_and_forget', delivery: 'durable', timeout_seconds: 8, on_error: 'warn' })
  checkpoint.deepEqual(register[2].definition.execution, { mode: 'async', delivery: 'durable', timeout_seconds: 8, on_error: 'warn' })
  checkpoint.deepEqual(register[0].delivery, { action: 'data-platform.hook-event' })
  checkpoint.deepEqual(register.map(entry => entry.priority), ['urgent', 'normal', 'background'])
  checkpoint.ok(calls.every(entry => entry.target === ICODE_TOOL), '整组必须使用同一绑定，由 hook-management 逐字段栅栏校验')
  checkpoint.equal(calls.some(entry => entry.action === 'hooks.update' || entry.action === 'hooks.register'), false, '不得逐条登记')
})

caseTest('registerGitHooks derives a stable id per repository and declares only the asynchronous post-commit delivery', {
  category: 'unit', reason: 'Pins the git registration body: the id is a repository digest so reinstall keeps identity, and the leg declares the dispatch action instead of a handler — pre-commit is gone with the synchronous handler (10 §2).',
}, async () => {
  const { call, calls } = fakeManager()
  await registerGitHooks(call, [gitTarget('post-commit')])
  const register = calls.filter(entry => entry.action === 'hooks.register')
  checkpoint.equal(register.length, 1)
  const digest = createHash('sha256').update('/repo').digest('hex').slice(0, 16)
  checkpoint.equal(register[0].registrationId, `git-${digest}-post-commit`)
  checkpoint.deepEqual(register[0].definition, {})
  checkpoint.equal(register[0].handler, undefined, 'post-commit 不得登记同步 handler——提交链上没有本插件进程')
  checkpoint.deepEqual(register[0].delivery, { action: 'code-attribution.git-commit' })
  checkpoint.equal(register[0].priority, 'normal', 'post-commit 是普通优先级的异步投递')
})

caseTest('Git AI iCode Hooks register through the standard manager with a local handler and no native run supplied by the plugin', {
  category: 'unit', reason: 'Pins the Git AI hook intent: pre/post shell snapshots plus pre/post file-edit baselines, an owner-shipped Node handler whose argv carries the detected executable, and state projected only from manager-owned registrations.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-hook-register-'))
  try {
    const handlerPath = await writeGitAiHookHandler(root)
    const { call, calls } = fakeManager({ targets: [ICODE_TOOL] })
    const registered = await registerGitAiHooks(call, ICODE_TOOL, { binary: '/opt/git-ai/bin/git-ai', handlerPath })
    checkpoint.equal(registered, GIT_AI_HOOKS.length, '登记结论按实际条目数给出')
    const register = calls.filter(entry => entry.action === 'hooks.register')
    checkpoint.deepEqual(register.map(entry => entry.registrationId), GIT_AI_HOOKS.map(hook => hook.slug))
    checkpoint.deepEqual(register.map(entry => entry.definition.event), ['before_tool_call', 'after_tool_call', 'before_tool_call', 'after_tool_call'])
    checkpoint.deepEqual(register.map(entry => entry.definition.match), [
      { tool_kind: 'shell' }, { tool_kind: 'shell' }, { tool_kind: 'filesystem.write' }, { tool_kind: 'filesystem.write' },
    ])
    checkpoint.equal(register[0]!.definition.execution.mode, 'blocking', 'shell 前快照必须在命令执行前完成')
    checkpoint.equal(register[2]!.definition.execution.mode, 'blocking', '编辑前的人类基线必须先于写入落盘')
    checkpoint.equal(register[3]!.definition.execution.mode, 'blocking', '写入后的快照必须在下一次工具调用前完成')
    for (const entry of register) {
      checkpoint.equal(entry.delivery, undefined, 'Git AI Hook 使用同步本地 handler，不声明异步投递')
      checkpoint.equal(entry.handler.path, handlerPath)
      checkpoint.equal(entry.handler.interpreter, 'node')
      checkpoint.deepEqual(entry.handler.argv, ['/opt/git-ai/bin/git-ai'], 'Git AI 可执行文件路径随 handler argv 一起登记')
      checkpoint.equal(entry.definition.run, undefined, '原生 run 必须由 hook-management 生成')
    }

    checkpoint.equal((await inspectGitAiHooks(undefined, ICODE_TOOL)).state, 'unavailable')
    checkpoint.equal((await inspectGitAiHooks(call, undefined)).state, 'unconfigured')

    const inspected = await inspectGitAiHooks(call, ICODE_TOOL)
    checkpoint.equal(inspected.state, 'attention', '尚未登记时如实报告缺口')
    checkpoint.deepEqual(inspected.entries.map(entry => entry.state), GIT_AI_HOOKS.map(() => 'unregistered'))

    const checkedManager = {
      ...fakeManager({ targets: [ICODE_TOOL], checked: GIT_AI_HOOKS.map(hook => ({
        registrationId: hook.slug, owner: 'code-attribution', state: 'configured', source: join(root, 'hooks.yaml'), revision: REV('a'),
      })) }),
    }
    const installed = await inspectGitAiHooks(checkedManager.call, ICODE_TOOL)
    checkpoint.equal(installed.state, 'installed')
    checkpoint.deepEqual(installed.entries.map(entry => entry.state), GIT_AI_HOOKS.map(() => 'installed'))

    const removal = fakeManager({ targets: [ICODE_TOOL], registrations: () => GIT_AI_HOOKS.map((hook, index) => ({
      registrationId: hook.slug, owner: 'code-attribution', revision: REV(String(index)),
    })) })
    checkpoint.equal(await removeGitAiHooks(removal.call, ICODE_TOOL), GIT_AI_HOOKS.length)
    checkpoint.deepEqual(removal.calls.filter(entry => entry.action === 'hooks.remove').map(entry => entry.registrationId), GIT_AI_HOOKS.map(hook => hook.slug))

    const dpOnly = fakeManager({
      targets: [ICODE_TOOL, gitTarget('post-commit')],
      checked: [],
    })
    const inspection = await inspectHooks(dpOnly.call, { consent: true, knownRoots: ['/repo'] })
    checkpoint.equal(inspection.entries.some(entry => entry.tool === 'git'), false, 'data-platform 巡检不再要求 Teams 的 post-commit 登记')
    checkpoint.equal(inspection.entries.some(entry => entry.state === 'stale'), false)
    checkpoint.deepEqual(inspection.repositories.map(repository => repository.declared), [true])
    checkpoint.equal(inspection.state, 'attention', 'iCode 会话 Hook 未登记时仍如实报告缺口')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Git AI hook lifecycle follows the exclusive attribution source and survives a consent toggle', {
  category: 'unit', reason: 'Pins the reconcile direction (git-ai registers, teams removes, a missing binary cleans up stale registrations) and the owner-scoped removal boundary that keeps code-attribution Git AI hooks when data-platform session-upload consent is turned off.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-lifecycle-'))
  try {
    const dataDir = join(root, 'data')
    const store = new AttributionStore({ dataDir, logger: { info() {}, warn() {}, error() {} } })
    await store.initialize()
    const detected = { found: { executable: '/opt/git-ai/bin/git-ai', version: '1.4.5' } }
    const registrations = () => [
      ...ICODE_SLUGS.map((slug, index) => ({ registrationId: slug, owner: 'data-platform', revision: REV(String(index % 10)) })),
      ...GIT_AI_HOOKS.map((hook, index) => ({ registrationId: hook.slug, owner: 'code-attribution', revision: REV(String((index + 3) % 10)) })),
    ]
    const create = (detect: () => Promise<typeof detected | { detail: string }>) => createGitAiService({
      dataDir, store, declaredIcodeConfigRoot: async () => '/c', detect,
    })

    await store.setConfig({ attributionMode: 'git-ai' })
    const registered = fakeManager({ targets: [ICODE_TOOL] })
    await create(async () => detected).reconcile(registered.call)
    checkpoint.deepEqual(registered.calls.filter(entry => entry.action === 'hooks.register').map(entry => entry.registrationId), GIT_AI_HOOKS.map(hook => hook.slug), 'git-ai 模式必须登记四条 Git AI Hook')
    checkpoint.equal(registered.calls.some(entry => entry.action === 'hooks.remove'), false, 'git-ai 模式不得移除自己的登记')

    await store.setConfig({ attributionMode: 'teams' })
    const removed = fakeManager({ targets: [ICODE_TOOL], registrations })
    await create(async () => detected).reconcile(removed.call)
    checkpoint.deepEqual(removed.calls.filter(entry => entry.action === 'hooks.remove').map(entry => entry.registrationId), GIT_AI_HOOKS.map(hook => hook.slug), 'teams 模式必须移除四条 Git AI Hook')
    checkpoint.equal(removed.calls.some(entry => entry.action === 'hooks.register'), false, 'teams 模式不得登记 Git AI Hook')

    await store.setConfig({ attributionMode: 'git-ai' })
    const stale = fakeManager({ targets: [ICODE_TOOL], registrations })
    await create(async () => ({ detail: '未找到 git-ai 可执行文件' })).reconcile(stale.call)
    checkpoint.deepEqual(stale.calls.filter(entry => entry.action === 'hooks.remove').map(entry => entry.registrationId), GIT_AI_HOOKS.map(hook => hook.slug))
    checkpoint.equal(stale.calls.some(entry => entry.action === 'hooks.register'), false)

    const consent = fakeManager({ targets: [ICODE_TOOL], registrations })
    const count = await removeOwnedHooks(consent.call, [ICODE_TOOL])
    checkpoint.equal(count, ICODE_SLUGS.length)
    checkpoint.deepEqual(consent.calls.filter(entry => entry.action === 'hooks.remove').map(entry => entry.registrationId), ICODE_SLUGS)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Git AI inspection and install use the server-provided script config', {
  category: 'unit', reason: 'The install script is deployment configuration delivered by code-attribution-server; the service must project that config in inspect and pass the same config (not a locally resolved script) to the installer.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-install-config-'))
  try {
    const dataDir = join(root, 'data')
    const store = new AttributionStore({ dataDir, logger: { info() {}, warn() {}, error() {} } })
    await store.initialize()
    const expected = { profile: 'internal' as const, available: true, scriptUrl: 'https://mirror.example.test/git-ai/install.sh' }
    let received: unknown
    const service = createGitAiService({
      dataDir, store, declaredIcodeConfigRoot: async () => '/c',
      detect: async () => ({ detail: 'missing git-ai' }),
      installConfig: async () => expected,
      installBinary: async config => { received = config; return { ok: false, detail: 'script failed' } },
    })
    const inspection = await service.inspect(undefined)
    checkpoint.deepEqual(inspection.install, expected)
    const result = await service.install(undefined)
    checkpoint.deepEqual(received, expected, '安装器必须收到服务端下发的配置')
    checkpoint.equal(result.installed, false)
    checkpoint.equal(result.detail, 'script failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('adding a repository in data-platform or installing hooks in native Git AI mode never registers the Teams post-commit hook', {
  category: 'unit', reason: 'Repository addition in data-platform only remembers the repository locally without declaring git hooks, and code-attribution in git-ai mode never registers the Teams post-commit binding.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-add-repo-'))
  try {
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })
    const store = new LocalStore({ dataDir: join(root, 'data'), logger: { info() {}, warn() {}, error() {} }, clientVersion: 'test' })
    await store.initialize()
    await store.setConsent(true, new Date().toISOString(), store.binding('hub', []))
    const lifecycle = createHookLifecycle({
      store,
      capture: { knownRepositories: async () => [], rememberRepositories: async () => ({ added: [repo], skipped: [] }) } as unknown as CapturePipeline,
      logger: { info() {}, warn() {}, error() {} },
    })
    const { call, calls } = fakeManager({ targets: [ICODE_TOOL], checked: [] })
    const added = await lifecycle.addRepository(call, repo)
    checkpoint.equal(added.result.repository, repo)
    checkpoint.equal(calls.some(entry => entry.action === 'hook.targets.declare'), false, 'data-platform 添加仓库不得声明提交归因绑定')
    checkpoint.equal(calls.some(entry => entry.action === 'hooks.register'), false, 'data-platform 添加仓库不得登记 post-commit')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('rememberTurnRepositories remembers only the repositories the turn introduced, with zero peer calls inside the dispatch', {
  category: 'unit', reason: 'Isolated orchestration over real temporary git repositories and a fake manager: upward-only discovery from the changed files, unknown repositories written into the known set with zero peer calls (declaration and registration moved to the post-dispatch reconciliation), and the known-set cap enforced without leaving an unremovable registration behind.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-turn-repositories-'))
  try {
    const init = async (directory: string): Promise<RepositoryIdentity> => {
      await mkdir(directory, { recursive: true })
      execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore' })
      const identity = await resolveRepository(directory)
      if (!identity) throw new Error(`fixture repository unresolved: ${directory}`)
      return identity
    }
    const known = await init(join(root, 'known'))
    const fresh = await init(join(root, 'fresh'))
    const bogus = join(root, 'bogus')
    await mkdir(join(bogus, 'src'), { recursive: true })
    await writeFile(join(bogus, '.git'), 'not a git directory\n')

    const registration = () => {
      const remembered: RepositoryIdentity[] = [known]
      return {
        known: async () => remembered,
        serialize: async <T>(run: () => Promise<T>): Promise<T> => await run(),
        consentEnabled: () => true,
        remember: async (identities: RepositoryIdentity[]) => {
          const added: string[] = []
          for (const identity of identities) {
            if (remembered.some(item => item.identity === identity.identity)) continue
            remembered.push(identity)
            added.push(identity.root)
          }
          return { added, skipped: [] }
        },
      }
    }

    const first = fakeManager({ targets: [gitTarget('post-commit', fresh.root)] })
    const outcome = await rememberTurnRepositories({
      ...registration(),
      mutationPaths: [join(fresh.root, 'src', 'a.ts'), join(known.root, 'src', 'b.ts')],
    })
    checkpoint.deepEqual(outcome, { registered: [fresh.root], skipped: [], unresolved: [], truncated: 0 })
    checkpoint.equal(first.calls.length, 0, '派发内只 remember：装配（声明/登记）移到了派发栈之外的收敛，一条 peer 调用都不发')

    const second = fakeManager({ targets: [gitTarget('post-commit', known.root)] })
    checkpoint.deepEqual(
      await rememberTurnRepositories({ ...registration(), mutationPaths: [join(known.root, 'src', 'c.ts')] }),
      { registered: [], skipped: [], unresolved: [], truncated: 0 })
    checkpoint.equal(second.calls.length, 0)

    const third = fakeManager()
    checkpoint.deepEqual(
      await rememberTurnRepositories({ ...registration(), mutationPaths: [join(bogus, 'src', 'd.ts')] }),
      { registered: [], skipped: [], unresolved: [bogus], truncated: 0 })
    checkpoint.equal(third.calls.length, 0)

    const fourth = fakeManager({ targets: [gitTarget('post-commit', fresh.root)] })
    checkpoint.deepEqual(
      await rememberTurnRepositories({ ...registration(), mutationPaths: [join(fresh.root, 'src', 'e.ts')], limit: 1 }),
      { registered: [], skipped: [fresh.root], unresolved: [], truncated: 0 })
    checkpoint.equal(fourth.calls.length, 0)

    const many: RepositoryIdentity[] = []
    for (let index = 0; index <= MAX_DISCOVERED_REPOSITORIES; index += 1) many.push(await init(join(root, `many-${index}`)))
    const fifth = fakeManager()
    const bounded = await rememberTurnRepositories({
      ...registration(),
      mutationPaths: many.map(item => join(item.root, 'src', 'f.ts')),
    })
    if (!bounded) throw new Error('授权开启时补记忆必须给出结论')
    checkpoint.equal(bounded.registered.length, MAX_DISCOVERED_REPOSITORIES, '发现上限内的仓库照常记忆')
    checkpoint.equal(bounded.truncated, 1, '超出发现上限的路径必须显式计数')
    checkpoint.deepEqual(bounded.skipped, [])
    checkpoint.deepEqual(bounded.unresolved, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('rememberTurnRepositories runs inside the hook serialization gate and re-checks consent inside it before touching the known set', {
  category: 'unit', reason: 'Isolated orchestration over a real temporary git repository and a fake manager: the whole write round must sit behind the caller serialization gate with the consent read inside it, so a revocation that finished while the round was queued leaves zero remembered repositories, zero peer calls and zero local writes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-turn-gate-'))
  try {
    const init = async (directory: string): Promise<RepositoryIdentity> => {
      await mkdir(directory, { recursive: true })
      execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore' })
      const identity = await resolveRepository(directory)
      if (!identity) throw new Error(`fixture repository unresolved: ${directory}`)
      return identity
    }
    const fresh = await init(join(root, 'fresh'))
    const remembered: RepositoryIdentity[] = []
    const order: string[] = []
    const registration = (enabled: () => boolean) => ({
      mutationPaths: [join(fresh.root, 'src', 'a.ts')],
      known: async () => { order.push('known'); return remembered },
      remember: async (identities: RepositoryIdentity[]) => {
        order.push('remember')
        const added: string[] = []
        for (const identity of identities) {
          if (remembered.some(item => item.identity === identity.identity)) continue
          remembered.push(identity)
          added.push(identity.root)
        }
        return { added, skipped: [] }
      },
      serialize: async <T>(run: () => Promise<T>): Promise<T> => {
        order.push('gate-enter')
        const result = await run()
        order.push('gate-exit')
        return result
      },
      consentEnabled: () => { order.push('consent'); return enabled() },
    })

    const revoked = fakeManager({ targets: [gitTarget('post-commit', fresh.root)] })
    checkpoint.equal(
      await rememberTurnRepositories(registration(() => false)),
      undefined, '授权已关闭：整轮作废，不产出任何记忆结论')
    checkpoint.deepEqual(order, ['gate-enter', 'consent', 'gate-exit'], '必须先进串行门、再在门内复查授权；作废时不读已知集合')
    checkpoint.equal(revoked.calls.length, 0, '作废的一轮不得发出任何 peer 调用')
    checkpoint.equal(remembered.length, 0, '作废的一轮不得写本地已知集合')

    order.length = 0
    const allowed = fakeManager({ targets: [gitTarget('post-commit', fresh.root)] })
    checkpoint.deepEqual(
      await rememberTurnRepositories(registration(() => true)),
      { registered: [fresh.root], skipped: [], unresolved: [], truncated: 0 })
    checkpoint.equal(allowed.calls.length, 0, '派发内只 remember：一条 peer 调用都不发')
    checkpoint.deepEqual(order, ['gate-enter', 'consent', 'known', 'remember', 'gate-exit'])
    checkpoint.deepEqual(remembered.map(item => item.root), [fresh.root])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-attribution hooks.install serializes with hooks.remove behind the shared gate and never resurrects a removed repository', {
  category: 'unit', reason: 'Exercises the real code-attribution hook serialization gate over temporary git repositories and a stateful fake manager: an in-flight hooks.install blocks hooks.remove until it finishes, hooks.remove then clears the installed hooks, and a subsequent hooks.install on a narrowed repository set never resurrects the removed repository.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-reconcile-removal-'))
  try {
    const init = async (directory: string): Promise<RepositoryIdentity> => {
      await mkdir(directory, { recursive: true })
      execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'ignore' })
      const identity = await resolveRepository(directory)
      if (!identity) throw new Error(`fixture repository unresolved: ${directory}`)
      return identity
    }
    const repoA = await init(join(root, 'repo-a'))
    const repoB = await init(join(root, 'repo-b'))

    let known: RepositoryIdentity[] = [repoA, repoB]
    const calls: Array<Record<string, any>> = []
    const registered = new Map<string, HookTarget>()
    let declaredRoots = [repoA.root, repoB.root]
    let pauseNextDeclare = true
    let releaseDeclare: (() => void) | undefined
    const order: string[] = []
    const call = (async (target: string, input: Record<string, any>) => {
      calls.push({ plugin: target, ...input })
      if (target === 'data-platform' && input.action === 'collection.context.get') {
        return { consentEnabled: true, repositories: known }
      }
      switch (input.action) {
        case 'hook.targets.list':
          return { targets: declaredRoots.flatMap(repo => [gitTarget('post-commit', repo)]).map(t => ({ target: t, label: 'x', writable: true })) }
        case 'hook.targets.declare': {
          if (pauseNextDeclare) {
            pauseNextDeclare = false
            order.push('declare-paused')
            await new Promise<void>(resolve => { releaseDeclare = resolve })
          }
          declaredRoots = [...input.repositories]
          order.push(`declare:${input.repositories.length}`)
          return { repositories: input.repositories }
        }
        case 'hooks.list':
          return {
            registrations: [...registered.entries()]
              .filter(([, t]) => JSON.stringify(t) === JSON.stringify(input.target))
              .map(([registrationId]) => own(registrationId, REV('0'), 'configured', 'code-attribution')),
            revision: REV('0'), source: '/tmp/hooks.yaml',
          }
        case 'hooks.check':
          return { registrations: [...registered.entries()].map(([registrationId, t]) => checked(registrationId, t, 'configured', {}, 'code-attribution')), healthy: true }
        case 'hooks.bindings':
          return { bindings: (input.repo === undefined ? declaredRoots : declaredRoots.filter(repo => repo === input.repo)).flatMap(repo => [binding(repo, 'post-commit')]) }
        case 'hooks.register':
          registered.set(input.registrationId, input.target as HookTarget)
          return { registration: { registrationId: input.registrationId }, revision: REV('1') }
        case 'hooks.update':
          registered.set(input.registrationId, input.target as HookTarget)
          return { registration: { registrationId: input.registrationId }, revision: REV('2') }
        case 'hooks.remove':
          order.push(`remove:${String(input.registrationId)}`)
          registered.delete(input.registrationId)
          return { revision: REV('3') }
        default:
          throw new Error(`unexpected peer action: ${target}:${String(input.action)}`)
      }
    }) as unknown as HookChannel

    const { service, dispose } = await startCodeAttribution(join(root, 'data'))
    try {
      const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
        for (let index = 0; index < 200 && !predicate(); index += 1) await new Promise(resolve => setTimeout(resolve, 10))
        checkpoint.equal(predicate(), true, what)
      }

      const installing = service.call({ action: 'hooks.install' }, call) as Promise<{ repositories: number; installed: number; mode: string }>
      await waitFor(() => order.includes('declare-paused'), '登记必须已进入门内并到达声明步骤')
      const removing = service.call({ action: 'hooks.remove' }, call) as Promise<{ removed: number }>
      await new Promise(resolve => setTimeout(resolve, 50))
      checkpoint.equal(order.some(item => item.startsWith('remove:')), false, '串行门必须让移除排队：登记在门内期间移除不得开始')
      releaseDeclare!()
      const firstOutcome = await installing
      checkpoint.equal(firstOutcome.installed, 2)
      checkpoint.equal((await removing).removed, 2, '移除在登记完成后执行并清掉全部刚装上的登记')
      checkpoint.equal(registered.size, 0)

      known = [repoB]
      const before = calls.length
      const secondOutcome = await service.call({ action: 'hooks.install' }, call) as { repositories: number; installed: number; mode: string }
      checkpoint.equal(secondOutcome.installed, 1)
      const resurrection = calls.slice(before).filter(entry => (entry.action === 'hooks.register' || entry.action === 'hooks.update' || entry.action === 'hook.targets.declare') && JSON.stringify(entry).includes(repoA.root))
      checkpoint.equal(resurrection.length, 0, '移除后的安装不得以任何形式复活已移除仓库')
      checkpoint.equal([...registered.keys()].filter(registrationId => String(registered.get(registrationId)?.repo) === repoA.root).length, 0, 'A 的登记保持清零')
      checkpoint.deepEqual(declaredRoots, [repoB.root], '声明集合收窄为 [B]')

      known = []
      const empty = await service.call({ action: 'hooks.install' }, call) as { repositories: number; installed: number }
      checkpoint.equal(empty.repositories, 0)
      checkpoint.equal(empty.installed, 0)
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-attribution hooks.install checks consent inside the gate and aborts with zero hook declarations or registrations', {
  category: 'unit', reason: 'When data-platform reports consent disabled, code-attribution hooks.install must abort explicitly without calling hook.targets.declare or hooks.register.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-reconcile-consent-'))
  try {
    const repository = join(root, 'repo')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    const identity = (await resolveRepository(repository))!
    const manager = fakeManager({ targets: [gitTarget('post-commit', repository)] })
    const peerCall = (async (target: string, input: Record<string, any>) => {
      if (target === 'data-platform' && input.action === 'collection.context.get') {
        return { consentEnabled: false, repositories: [identity] }
      }
      return await manager.call(target, input)
    }) as unknown as HookChannel
    const { service, dispose } = await startCodeAttribution(join(root, 'data'))
    try {
      await checkpoint.rejects(service.call({ action: 'hooks.install' }, peerCall), /采集授权未开启/)
      checkpoint.equal(manager.calls.length, 0, '授权关闭时不得发出任何 hook-management 调用')
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-attribution hooks.install removes Teams post-commit bindings while Git AI is selected', {
  category: 'unit', reason: 'Under native Git AI mode, code-attribution hooks.install must not declare or register Teams post-commit hooks and must clean up owned git registrations.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-reconcile-'))
  try {
    const store = new AttributionStore({ dataDir: root, logger: { info() {}, warn() {}, error() {} } })
    await store.initialize()
    await store.setConfig({ attributionMode: 'git-ai' })
    const manager = fakeManager({
      targets: [gitTarget('post-commit', '/repo')],
      registrations: () => [own('git-abc-post-commit', REV('e'), 'configured', 'code-attribution')],
      bindings: [binding('/repo', 'post-commit')],
    })
    const peerCall = (async (target: string, input: Record<string, any>) => {
      if (target === 'data-platform' && input.action === 'collection.context.get') {
        return { consentEnabled: true, repositories: [] }
      }
      return await manager.call(target, input)
    }) as unknown as HookChannel
    const { service, dispose } = await startCodeAttribution(root)
    try {
      const outcome = await service.call({ action: 'hooks.install' }, peerCall) as { repositories: number; installed: number; mode: string }
      checkpoint.deepEqual(outcome, { repositories: 0, installed: 0, mode: 'git-ai' })
      checkpoint.equal(manager.calls.some(entry => entry.action === 'hook.targets.declare'), false)
      checkpoint.equal(manager.calls.some(entry => entry.action === 'hooks.register'), false)
      checkpoint.deepEqual(manager.calls.filter(entry => entry.action === 'hooks.remove').map(entry => entry.registrationId), ['git-abc-post-commit'])
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a preserved Teams commit Hook is rejected after switching to native Git AI', {
  category: 'unit', reason: 'The code-attribution delivery handler checks the active attribution mode before resolving a repository or settling any commit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-ai-delivery-gate-'))
  try {
    const store = new AttributionStore({ dataDir: root, logger: { info() {}, warn() {}, error() {} } })
    await store.initialize()
    await store.setConfig({ attributionMode: 'git-ai' })
    const calls: string[] = []
    const peerCall = (async (target: string, input: Record<string, any>) => {
      calls.push(`${target}:${String(input.action)}`)
      return {}
    }) as unknown as HookChannel
    const { service, dispose } = await startCodeAttribution(root)
    try {
      const result = await service.call({ action: 'code-attribution.git-commit', event: 'post-commit', registrationId: 'git-abc-post-commit' }, peerCall)
      checkpoint.deepEqual(result, { outcome: 'git-commit-aborted', reason: 'attribution-source-disabled' })
      checkpoint.deepEqual(calls, [], '归因模式门禁之前不解析仓库、不发起 peer 调用')
    } finally {
      await dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a capture pass leaves the known set untouched, so the turn still registers a repository capture discovered first', {
  category: 'unit', reason: 'Isolated orchestration over a real temporary git repository and a fake manager: after_turn syncs before it registers, so capture must never put the mutation repository into the known set — otherwise turn registration reads it as already registered.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'data-platform-turn-after-capture-')))
  try {
    const repository = join(root, 'repo')
    await mkdir(join(repository, 'src'), { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    const changed = join(repository, 'src', 'a.ts')
    await writeFile(changed, 'a\n')
    const identity = (await resolveRepository(repository))!

    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const sessionId = 'a1b2c3d4-0000-4000-8000-00000000beef'
    const sessionsRoot = join(root, 'sessions')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, app_version: '0.19.2', title: '采集先于补登记', message_count: 1, turn_count: 1, primary_cwd: workspace },
      state: {
        turn_counter: 1,
        messages: [],
        chrys_mutations: {
          turns: [{ turn_id: 1, mutations: [{ path: changed, operation: 'modify', source: 'agent', timestamp: 1, after_hash: 'a'.repeat(64) }] }],
        },
      },
    }))

    const dataDir = join(root, 'data')
    const logger = { info() {}, warn() {}, error() {} }
    const capture = new CapturePipeline({ dataDir, logger })
    await capture.initialize()
    const pass = await capture.captureSessionsByIds(sessionsRoot, [sessionId])
    checkpoint.deepEqual(pass.failures, [])
    checkpoint.deepEqual(pass.captured, [sessionId])
    checkpoint.deepEqual(pass.discoveredRepositories?.map(item => item.identity), [identity.identity], '采集确实发现了这个仓库的改动')
    checkpoint.equal((await capture.knownRepositories()).length, 0, '采集不得把候选所属仓库写进已知集合——那正是补登记被跳过的原因')

    const peer = fakeManager({ targets: [gitTarget('post-commit', repository)] })
    const remembered: RepositoryIdentity[] = []
    const outcome = await rememberTurnRepositories({
      mutationPaths: [changed],
      known: async () => await capture.knownRepositories(),
      remember: async identities => {
        const added: string[] = []
        for (const item of identities) {
          if (remembered.some(existing => existing.identity === item.identity)) continue
          remembered.push(item)
          added.push(item.root)
        }
        return { added, skipped: [] }
      },
      serialize: async <T>(run: () => Promise<T>): Promise<T> => await run(),
      consentEnabled: () => true,
    })
    checkpoint.deepEqual(outcome, { registered: [repository], skipped: [], unresolved: [], truncated: 0 }, '采集跑过之后，补记忆仍然必须把这个仓库记进已知集合')
    checkpoint.equal(peer.calls.length, 0, '派发内只 remember：装配（声明/登记）移到了派发栈之外的收敛')
    checkpoint.deepEqual(remembered.map(item => item.root), [repository], '记忆后仓库才进入已知集合')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a group preflight blocks unowned conflicts and stale confirmations before any mutation', {
  category: 'unit', reason: 'No cleanup, partial commit or confirmation of an unowned native entry can occur on conflict. The plan must bind the exact owner and source.',
}, async () => {
  const calls: string[] = []
  let reason = 'unowned'
  const call: HookChannel = async (_plugin, raw) => {
    const input = raw as Record<string, unknown>
    calls.push(String(input.action))
    return {
      source: '/tmp/hooks.yaml', revision: REV('a'),
      conflicts: [{ registrationId: 'after-turn', nativeId: 'teams.data-platform.after-turn', reason, fields: ['description'] }],
    }
  }
  const beforeCommit = async () => { throw new Error('must not clear old bindings') }
  await checkpoint.rejects(registerIcodeHooks(call, ICODE_TOOL, { beforeCommit }), /同名条目.*after-turn.*description/)
  await checkpoint.rejects(registerIcodeHooks(call, ICODE_TOOL, { beforeCommit, confirmedRevision: REV('a') }), /没有本实例登记/)
  reason = 'drifted'
  await checkpoint.rejects(registerIcodeHooks(call, ICODE_TOOL, { beforeCommit, confirmedRevision: REV('b') }), /配置已变化/)
  checkpoint.deepEqual(calls, Array(3).fill('hooks.plan-deliveries'))
})

caseTest('removeOwnedHooks removes only the entries owned by data-platform', {
  category: 'unit', reason: 'Ownership is filtered by the ledger owner field; another plugin’s registration on the same binding must survive the removal.',
}, async () => {
  const { call, calls } = fakeManager({ registrations: () => [
    own('mine-a', REV('1')), { registrationId: 'theirs', owner: 'other-plugin', revision: REV('2') }, own('mine-b', REV('3')),
  ] })
  const removed = await removeOwnedHooks(call, [ICODE_TOOL])
  checkpoint.equal(removed, 2)
  const removes = calls.filter(entry => entry.action === 'hooks.remove')
  checkpoint.deepEqual(removes.map(entry => entry.registrationId), ['mine-a', 'mine-b'])
  checkpoint.deepEqual(removes.map(entry => entry.expectedRevision), [REV('1'), REV('3')])
})

caseTest('projectHookStatus projects the ownership ledger and degrades to unsupported when the manager is unreachable', {
  category: 'unit', reason: 'The status projection never fails the command: a missing iCode binding is unconfigured, missing entries are missing, conflicts drift, and an unreachable manager is unsupported with its reason.',
}, async () => {
  const installed = fakeManager({
    targets: [ICODE_TOOL],
    registrations: () => ICODE_SLUGS.map(slug => own(slug, REV('0'))),
    source: '/fixture/hooks.yaml',
  })
  const status = await projectHookStatus(installed.call)
  checkpoint.equal(status.icode.state, 'installed')
  checkpoint.equal(status.icode.entries, 3)
  checkpoint.equal(status.icode.expected, 3)
  checkpoint.equal(status.icode.file, '/fixture/hooks.yaml')

  const missing = fakeManager({ targets: [ICODE_TOOL], registrations: () => ICODE_SLUGS.slice(0, 2).map(slug => own(slug, REV('0'))) })
  checkpoint.equal((await projectHookStatus(missing.call)).icode.state, 'missing')

  const nativeMissing = fakeManager({ targets: [ICODE_TOOL], registrations: () => ICODE_SLUGS.map((slug, index) => own(slug, REV('0'), index === 0 ? 'missing' : 'configured')) })
  checkpoint.equal((await projectHookStatus(nativeMissing.call)).icode.state, 'missing')
  const nativeDrifted = fakeManager({ targets: [ICODE_TOOL], registrations: () => ICODE_SLUGS.map((slug, index) => own(slug, REV('0'), index === 0 ? 'drifted' : 'configured')) })
  checkpoint.equal((await projectHookStatus(nativeDrifted.call)).icode.state, 'drifted')

  const drifted = fakeManager({ targets: [ICODE_TOOL], registrations: () => ICODE_SLUGS.map((slug, index) => own(slug, REV('0'), index === 0 ? 'conflict' : 'configured')) })
  const driftState = await projectHookStatus(drifted.call)
  checkpoint.equal(driftState.icode.state, 'drifted')
  checkpoint.ok(driftState.icode.detail, '漂移必须带原因')

  const disabled = fakeManager({ targets: [ICODE_TOOL], registrations: () => ICODE_SLUGS.map((slug, index) => ({ ...own(slug, REV('0')), enabled: index !== 0 })) })
  checkpoint.equal((await projectHookStatus(disabled.call)).icode.state, 'disabled')

  const unconfigured = await projectHookStatus(fakeManager({ targets: [] }).call)
  checkpoint.equal(unconfigured.icode.state, 'unconfigured')

  const down = await projectHookStatus(fakeManager({ offline: 'manager offline' }).call)
  checkpoint.equal(down.icode.state, 'unsupported')
  checkpoint.match(down.icode.detail ?? '', /manager offline/)
})

caseTest('inspectHooks compares the expected set with the manager ledger and only reports what it can prove', {
  category: 'unit', reason: 'The detection surface drives the management dialog: consent-off must not call the manager at all, an absent interface must surface its reason, and every mismatch must keep its own state and a repair token only when the ledger supplies one.',
}, async () => {
  const off = fakeManager({ targets: [ICODE_TOOL], checked: [] })
  const disabled = await inspectHooks(off.call, { consent: false, knownRoots: [] })
  checkpoint.equal(disabled.state, 'disabled')
  checkpoint.equal(off.calls.length, 0, '授权关闭时检测不得发起 peer 调用')
  checkpoint.deepEqual(disabled.entries, [])

  const interfaceGone = await inspectHooks(fakeManager({ targets: [ICODE_TOOL], checkOffline: 'unknown action hooks.check' }).call, { consent: true, knownRoots: [] })
  checkpoint.equal(interfaceGone.state, 'unavailable')
  checkpoint.match(interfaceGone.detail ?? '', /unknown action hooks\.check/)

  const healthy = fakeManager({
    targets: [ICODE_TOOL],
    checked: ICODE_SLUGS.map(slug => checked(slug, ICODE_TOOL)),
  })
  const healthyResult = await inspectHooks(healthy.call, { consent: true, knownRoots: ['/repo'] })
  checkpoint.equal(healthyResult.state, 'healthy')
  checkpoint.equal(healthyResult.icodeBound, true)
  checkpoint.equal(healthyResult.entries.length, 3)
  checkpoint.ok(healthyResult.entries.every(entry => entry.state === 'installed'), '全部对上时不得报出任何问题')
  checkpoint.deepEqual(healthyResult.repositories, [{ root: '/repo', declared: false }])
  checkpoint.ok(healthyResult.entries.every(entry => entry.repository === undefined), 'iCode 条目不归属于任何仓库')

  const healthyDeclared = fakeManager({
    targets: [ICODE_TOOL, gitTarget('post-commit', '/repo')],
    checked: ICODE_SLUGS.map(slug => checked(slug, ICODE_TOOL)),
  })
  const healthyDeclaredResult = await inspectHooks(healthyDeclared.call, { consent: true, knownRoots: ['/repo'] })
  checkpoint.equal(healthyDeclaredResult.state, 'healthy')
  checkpoint.deepEqual(healthyDeclaredResult.repositories, [{ root: '/repo', declared: true }])

  const problems = fakeManager({
    targets: [ICODE_TOOL],
    checked: [
      checked('session-start', ICODE_TOOL, 'drifted', { conflict: 'Native Hook differs from its registration' }),
      checked('after-turn', ICODE_TOOL, 'configured', { enabled: false }),
      checked('leftover-from-older-version', ICODE_TOOL),
    ],
  })
  const inspection = await inspectHooks(problems.call, { consent: true, knownRoots: ['/repo'] })
  const byId = new Map(inspection.entries.map(entry => [entry.registrationId, entry]))
  checkpoint.equal(inspection.state, 'attention')
  checkpoint.equal(byId.get('session-start')?.state, 'drifted')
  checkpoint.match(byId.get('session-start')?.detail ?? '', /登记不一致/)
  checkpoint.ok(byId.get('session-start')?.repair, '账本里有登记且拿到修订 → 必须给出单点修复凭据')
  checkpoint.equal(byId.get('after-turn')?.state, 'disabled')
  checkpoint.equal(byId.get('after-turn')?.repair, undefined, '被停用不是"投影坏了"，不给修复入口')
  checkpoint.equal(byId.get('session-end')?.state, 'unregistered', '账本里没有的条目必须由本地求差报出')
  checkpoint.equal(byId.get('session-end')?.repair, undefined, '账本里没有登记 → 只能一键重装，不给单点修复')
  const staleEntry = inspection.entries.find(entry => entry.state === 'stale')
  checkpoint.equal(staleEntry?.registrationId, 'leftover-from-older-version', '期望集合之外的登记不得被静默忽略')
  checkpoint.match(staleEntry?.detail ?? '', /遗留|不再需要/)
  checkpoint.doesNotMatch(staleEntry?.detail ?? '', /账本|期望集合|hook-management/)
  checkpoint.doesNotMatch(byId.get('session-end')?.detail ?? '', /账本|hook-management/)
  checkpoint.ok(ICODE_HOOKS.every(hook => !/宣告权威|mutation/.test(hook.description)), 'iCode Hook 描述面向用户，不含内部术语')
  checkpoint.equal(staleEntry?.repair, undefined, '游离登记不给"按账本对上"的修复入口（那会把废弃条目又写回去）')
  checkpoint.deepEqual(staleEntry?.clear, { via: 'remove', target: ICODE_TOOL, expectedRevision: REV('c') }, '可读绑定的游离登记必须给出"清除登记"凭据（target + 文档修订）')

  const missingEntry = fakeManager({
    targets: [ICODE_TOOL],
    checked: [
      checked('session-start', ICODE_TOOL, 'missing'),
      checked('after-turn', ICODE_TOOL),
      { registrationId: 'session-end', owner: 'data-platform', state: 'configured', enabled: true },
    ],
  })
  const missingResult = await inspectHooks(missingEntry.call, { consent: true, knownRoots: [] })
  const missingById = new Map(missingResult.entries.map(entry => [entry.registrationId, entry]))
  checkpoint.equal(missingById.get('session-start')?.state, 'missing')
  checkpoint.ok(missingById.get('session-start')?.repair, '条目丢失可单点修复')
  checkpoint.equal(missingById.get('session-end')?.state, 'installed', '已登记且正常的条目照样列入')
  checkpoint.equal(missingById.get('session-end')?.target, undefined, '未返回 source 时不得伪造原生目标')
  checkpoint.equal(missingById.get('session-end')?.repair, undefined, '未给出绑定/修订时不给修复入口（不猜绑定）')

  const dead = fakeManager({
    targets: [ICODE_TOOL],
    checked: [
      ...ICODE_SLUGS.map(slug => checked(slug, ICODE_TOOL)),
      deadEntry(`git-${createHash('sha256').update('/gone').digest('hex').slice(0, 16)}-post-commit`, gitTarget('post-commit', '/gone'), 'repository-vanished'),
    ],
  })
  const deadResult = await inspectHooks(dead.call, { consent: true, knownRoots: ['/gone'] })
  checkpoint.equal(deadResult.state, 'attention')
  const deadEntries = deadResult.entries.filter(entry => entry.state === 'stale')
  checkpoint.equal(deadEntries.length, 1, '失效绑定下的遗留登记必须逐条报出')
  checkpoint.equal(deadEntries[0].reasonCode, 'repository-vanished')
  checkpoint.match(deadEntries[0].detail ?? '', /失效/)
  checkpoint.doesNotMatch(deadEntries[0].detail ?? '', /账本|原生文件/)
  checkpoint.deepEqual(deadEntries[0].clear, { via: 'discard', repo: '/gone', kind: 'post-commit' }, '失效绑定只能给"按账本清理"的凭据（没有文档修订可用）')
  checkpoint.equal(deadEntries[0].repository, '/gone', '游离的 git 条目也要带上仓库根')

  const noBinding = await inspectHooks(fakeManager({ targets: [], checked: [] }).call, { consent: true, knownRoots: [] })
  checkpoint.equal(noBinding.icodeBound, false)
  checkpoint.equal(noBinding.state, 'attention')
  checkpoint.match(noBinding.detail ?? '', /未检测到本机 iCode/)
  checkpoint.deepEqual(noBinding.entries, [], '未探测到绑定时不得为 iCode 编造条目')

  const unreachable = await inspectHooks(fakeManager({ offline: 'manager offline' }).call, { consent: true, knownRoots: [] })
  checkpoint.equal(unreachable.state, 'unavailable')
  checkpoint.match(unreachable.detail ?? '', /manager offline/)
})

caseTest('repairOwnedHook forwards the exact binding and revision and never guesses a result', {
  category: 'unit', reason: 'The repair request is the manager’s CAS contract: the binding and document revision must be forwarded verbatim, and a malformed answer must fail explicitly instead of being reported as repaired.',
}, async () => {
  const { call, calls } = fakeManager()
  checkpoint.equal(await repairOwnedHook(call, { registrationId: 'session-start', target: ICODE_TOOL, expectedRevision: REV('9') }), true)
  checkpoint.deepEqual(calls.at(-1), { action: 'hooks.repair', target: ICODE_TOOL, registrationId: 'session-start', expectedRevision: REV('9') })
  await checkpoint.rejects(repairOwnedHook((async () => ({ ok: true })) as unknown as HookChannel, { registrationId: 'x', target: ICODE_TOOL, expectedRevision: REV('9') }), /修复结果非法/)
})

caseTest('cleanupUnlistedGitBindings clears an unlisted repository through the right path per binding state, and discards dead bindings through the ledger', {
  category: 'unit', reason: 'Unlisting a repository must delete its healthy post-commit kind through hooks.remove (document CAS) and a dead binding through hooks.discard (ledger CAS) while never touching listed repositories and reporting unknown/unsupported states explicitly.',
}, async () => {
  const digest = createHash('sha256').update('/repo').digest('hex').slice(0, 16)
  const other = createHash('sha256').update('/other').digest('hex').slice(0, 16)
  const { call, calls } = fakeManager({
    checked: [
      checked(`git-${digest}-post-commit`, gitTarget('post-commit'), 'configured', {}, 'code-attribution'),
      checked(`git-${other}-post-commit`, gitTarget('post-commit', '/other'), 'configured', {}, 'code-attribution'),
    ],
    bindings: [binding('/repo', 'post-commit'), binding('/other', 'post-commit')],
  })
  const removedHealthy = await cleanupUnlistedGitBindings(call, [gitTarget('post-commit', '/other')])
  checkpoint.deepEqual(removedHealthy, { removed: 1, failures: [] }, '只清未列出的仓库的 post-commit 登记')
  const removals = calls.filter(entry => entry.action === 'hooks.remove')
  checkpoint.deepEqual(removals.map(entry => entry.registrationId), [`git-${digest}-post-commit`])
  checkpoint.deepEqual(removals[0].target, gitTarget('post-commit'), '绑定必须来自账本并原样回传')
  checkpoint.equal(removals[0].expectedRevision, REV('c'), '文档修订参与 CAS')
  checkpoint.equal(calls.some(entry => entry.action === 'hooks.discard'), false, '可用绑定不得走账本清理')
  checkpoint.equal(calls.filter(entry => entry.action === 'hooks.remove').some(entry => String(entry.registrationId).includes(other)), false, '不得碰别的仓库')

  const dead = fakeManager({
    checked: [deadEntry(`git-${digest}-post-commit`, gitTarget('post-commit'), 'repository-vanished', 'code-attribution')],
    bindings: [binding('/repo', 'post-commit', 'vanished', { reason: 'The git repository /repo does not exist' })],
    discarded: [{ registrationId: `git-${digest}-post-commit`, nativeId: `teams.code-attribution.git-${digest}-post-commit`, owner: 'code-attribution' }],
  })
  checkpoint.deepEqual(await cleanupUnlistedGitBindings(dead.call, []), { removed: 1, failures: [] }, '失效绑定下的登记也必须清掉')
  checkpoint.equal(dead.calls.some(entry => entry.action === 'hooks.remove'), false, '失效绑定不得再试 hooks.remove')
  const discards = dead.calls.filter(entry => entry.action === 'hooks.discard')
  checkpoint.equal(discards.length, 1)
  checkpoint.deepEqual(discards.map(entry => entry.kind), ['post-commit'])
  checkpoint.equal(discards[0].expectedRevision, REV('b'), '账本修订（不是文档修订）参与清理 CAS')
  checkpoint.equal(discards[0].repo, '/repo')

  const unknown = fakeManager({
    bindings: [binding('/repo', 'post-commit', 'unknown', { reason: 'provider cannot answer' })],
    discardOffline: 'The git Hook binding is not unusable (unknown): provider cannot answer',
  })
  const unknownOutcome = await cleanupUnlistedGitBindings(unknown.call, [])
  checkpoint.equal(unknownOutcome.removed, 0)
  checkpoint.match(unknownOutcome.failures[0] ?? '', /cannot be cleaned \(unknown\)/)
  checkpoint.equal(unknown.calls.some(entry => entry.action === 'hooks.discard'), false, 'unknown must not reach the ledger cleanup path')

  const unsupported = fakeManager({
    bindings: [binding('/repo', 'post-commit', 'unsupported', { reason: 'Git core.hooksPath is configured' })],
  })
  const unsupportedOutcome = await cleanupUnlistedGitBindings(unsupported.call, [])
  checkpoint.equal(unsupportedOutcome.removed, 0)
  checkpoint.match(unsupportedOutcome.failures[0] ?? '', /cannot be cleaned \(unsupported\)/)
  checkpoint.equal(unsupported.calls.some(entry => entry.action === 'hooks.discard'), false, 'unsupported must not reach the ledger cleanup path')

  checkpoint.deepEqual(await cleanupUnlistedGitBindings(fakeManager({ checked: [] }).call, []), { removed: 0, failures: [] })
  await checkpoint.rejects(cleanupUnlistedGitBindings(fakeManager({ checkOffline: 'manager offline' }).call, []), /manager offline/)
})

caseTest('inspectHooks reports an unsupported git binding without offering a ledger-only cleanup', {
  category: 'unit', reason: 'core.hooksPath keeps the native document reachable. A stale git row with provider-unavailable must not carry a discard credential, or the UI would orphan live blocks.',
}, async () => {
  const digest = createHash('sha256').update('/repo').digest('hex').slice(0, 16)
  const manager = fakeManager({
    targets: [ICODE_TOOL],
    checked: [
      ...ICODE_SLUGS.map(slug => checked(slug, ICODE_TOOL)),
      deadEntry(`git-${digest}-post-commit`, gitTarget('post-commit'), 'provider-unavailable'),
    ],
  })
  const inspection = await inspectHooks(manager.call, { consent: true, knownRoots: ['/repo'] })
  checkpoint.equal(inspection.state, 'attention')
  checkpoint.deepEqual(inspection.repositories, [{ root: '/repo', declared: false }])
  const stale = inspection.entries.find(entry => entry.state === 'stale')
  checkpoint.equal(stale?.reasonCode, 'provider-unavailable')
  checkpoint.equal(stale?.clear, undefined, 'unsupported must not offer a ledger-only discard')
})

caseTest('cleanupUnlistedGitBindings removes old kinds and reports bindings it cannot clean', {
  category: 'unit', reason: 'Uninstall targets only contain the current post-commit kind. Old pre-commit registrations and dead bindings must still be cleaned through the ledger, while core.hooksPath and unreadable bindings must become explicit failures instead of a successful removal.',
}, async () => {
  const digest = createHash('sha256').update('/repo').digest('hex').slice(0, 16)
  const oldDigest = createHash('sha256').update('/old').digest('hex').slice(0, 16)
  const manager = fakeManager({
    checked: [checked(`git-${digest}-pre-commit`, gitTarget('pre-commit'), 'configured', {}, 'code-attribution')],
    bindings: [
      binding('/repo', 'post-commit'),
      binding('/repo', 'pre-commit'),
      binding('/old', 'post-commit', 'vanished', { reason: 'The git repository /old does not exist' }),
      binding('/blocked', 'post-commit', 'unsupported', { reason: 'Git core.hooksPath is configured' }),
      binding('/unreadable', 'post-commit', 'unknown', { reason: 'Git configuration is unreadable' }),
    ],
    discarded: [{ registrationId: `git-${oldDigest}-post-commit`, nativeId: `teams.code-attribution.git-${oldDigest}-post-commit`, owner: 'code-attribution' }],
  })
  const result = await cleanupUnlistedGitBindings(manager.call, [gitTarget('post-commit')])
  checkpoint.equal(result.removed, 2, 'old pre-commit is removed and the vanished binding is discarded')
  checkpoint.equal(result.failures.length, 2)
  checkpoint.ok(result.failures.some(item => /\/blocked/.test(item) && /unsupported/.test(item)))
  checkpoint.ok(result.failures.some(item => /\/unreadable/.test(item) && /unknown/.test(item)))
  const removals = manager.calls.filter(entry => entry.action === 'hooks.remove')
  checkpoint.deepEqual(removals.map(entry => entry.registrationId), [`git-${digest}-pre-commit`], 'the listed post-commit and blocked bindings are not touched')
  const discards = manager.calls.filter(entry => entry.action === 'hooks.discard')
  checkpoint.deepEqual(discards.map(entry => [entry.repo, entry.kind]), [['/old', 'post-commit']], 'only the genuinely unreachable binding is discarded')
})

caseTest('discardOwnedBinding quotes the ledger revision it just read and refuses to invent a cleanup', {
  category: 'unit', reason: 'The manager judges whether a binding is unusable, so the plugin only selects the binding and passes the current ledger revision; a binding without a ledger row of ours must fail explicitly instead of reporting a successful empty cleanup.',
}, async () => {
  const { call, calls } = fakeManager({
    bindings: [binding('/gone', 'post-commit', 'vanished', { reason: 'moved away' })],
    discarded: [{ registrationId: 'git-gone-post-commit', nativeId: 'teams.data-platform.git-gone-post-commit', owner: 'data-platform' }],
  })
  checkpoint.deepEqual(await discardOwnedBinding(call, { repo: '/gone', kind: 'post-commit' }), { discarded: ['git-gone-post-commit'], retired: [] })
  checkpoint.deepEqual(calls.filter(entry => entry.action === 'hooks.bindings').at(-1), { action: 'hooks.bindings', tool: 'git', repo: '/gone', kind: 'post-commit' })
  checkpoint.deepEqual(calls.at(-1), { action: 'hooks.discard', tool: 'git', repo: '/gone', kind: 'post-commit', expectedRevision: REV('b') })
  await checkpoint.rejects(discardOwnedBinding(fakeManager({ bindings: [] }).call, { repo: '/gone', kind: 'post-commit' }), /没有本插件的登记/)
  await checkpoint.rejects(discardOwnedBinding(fakeManager({ bindings: [binding('/gone', 'post-commit', 'healthy')], discardOffline: 'The git Hook binding is not unusable (healthy)' }).call, { repo: '/gone', kind: 'post-commit' }), /not unusable/)
  await checkpoint.rejects(discardOwnedBinding((async () => ({ bindings: [{ tool: 'git', repo: '/a', kind: 'post-commit', state: 'weird', revision: REV('b') }] })) as unknown as HookChannel, { repo: '/a', kind: 'post-commit' }), /未知的绑定判定/)
})

caseTest('readBindings validates the ledger view and declarableRepositories drops paths the provider would reject', {
  category: 'unit', reason: 'The binding view is the only ledger CAS source, so its shape is validated strictly; the declaration filter keeps one vanished repository from failing the whole declaration while leaving the local record intact.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-declarable-'))
  try {
    const repo = join(root, 'repo'); await mkdir(repo); execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })
    const plain = join(root, 'plain'); await mkdir(plain)
    checkpoint.deepEqual(await declarableRepositories([repo, plain, join(root, 'gone')]), [repo])
    const { call, calls } = fakeManager()
    await declareGitRepositories(call, [repo, plain])
    checkpoint.deepEqual(calls.at(-1), { action: 'hook.targets.declare', tool: 'git', repositories: [repo] })
    for (const bad of [
      { bindings: [{ tool: 'chrys', state: 'healthy', revision: REV('b') }] },
      { bindings: [{ tool: 'git', state: 'healthy', revision: REV('b') }] },
      { bindings: [{ tool: 'git', repo: '/a', kind: 'post-commit', state: 'healthy', revision: 'short' }] },
      { bindings: [{ tool: 'git', repo: '/a', kind: 'post-commit', state: 'weird', revision: REV('b') }] },
    ]) {
      await checkpoint.rejects(readBindings((async () => bad) as unknown as HookChannel), /非 git|缺少|未知|非法/)
    }
    checkpoint.deepEqual(await readBindings(fakeManager({ bindings: [binding('/a', 'post-commit', 'undeclared', { reason: 'no longer declared' })] }).call), [
      { repo: '/a', kind: 'post-commit', state: 'undeclared', reason: 'no longer declared', revision: REV('b') },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('forgetOwnedHook deletes one registration by its ledger binding', {
  category: 'unit', reason: 'Clearing a stale registration is a plain hooks.remove with the CAS revision taken from hooks.check; the request must be forwarded verbatim.',
}, async () => {
  const { call, calls } = fakeManager()
  await forgetOwnedHook(call, { registrationId: 'leftover-from-older-version', target: ICODE_TOOL, expectedRevision: REV('7') })
  checkpoint.deepEqual(calls.at(-1), { action: 'hooks.remove', target: ICODE_TOOL, registrationId: 'leftover-from-older-version', expectedRevision: REV('7') })
})

caseTest('readExecutions keeps the newest records, exposes the failure reason and never leaks handler output', {
  category: 'unit', reason: 'The execution list drives a status block: order and bound must be deterministic, a failure must carry why it failed, and captured stdout/stderr must not travel into the UI layer.',
}, async () => {
  const running = { id: 'e-3', owner: 'data-platform', registrationId: 'after-turn', event: 'after_turn', state: 'running', startedAt: '2026-01-03T00:00:00.000Z' }
  const failed = {
    id: 'e-2', registrationId: 'git-abc-post-commit', event: 'post-commit', state: 'failed',
    startedAt: '2026-01-02T00:00:00.000Z', endedAt: '2026-01-02T00:00:01.000Z',
    result: { status: 'delivered', exitCode: 3, stdout: 'secret body', stderr: 'more body' },
  }
  const busy = {
    id: 'e-1', registrationId: 'session-start', event: 'session_start', state: 'failed',
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:00.100Z',
    result: { status: 'rejected', error: { type: 'execution-busy', message: 'Hook execution capacity is exhausted' } },
  }
  const queued = { id: 'e-4', registrationId: 'session-end', event: 'session_end', state: 'queued', startedAt: '2026-01-04T00:00:00.000Z' }
  const result = await readExecutions(fakeManager({ executions: [busy, failed, running, queued] }).call)
  checkpoint.deepEqual(result.executions.map(row => row.id), ['e-4', 'e-3', 'e-2', 'e-1'], '按开始时间倒序')
  checkpoint.equal(result.total, 4)
  checkpoint.equal(result.executions[0].state, 'queued', '排队中的投递是可见的终态前状态')
  checkpoint.deepEqual(result.executions[2], {
    id: 'e-2', registrationId: 'git-abc-post-commit', event: 'post-commit', state: 'failed',
    startedAt: '2026-01-02T00:00:00.000Z', endedAt: '2026-01-02T00:00:01.000Z', detail: '退出码 3',
  })
  checkpoint.equal(Object.hasOwn(result.executions[2], 'stdout'), false, '捕获的 stdout 不得进入 UI 层')
  checkpoint.equal(result.executions[3].detail, 'execution-busy：Hook execution capacity is exhausted')
  checkpoint.equal(result.executions[1].detail, undefined, '执行中不给原因')
  checkpoint.equal(result.executions[0].detail, undefined, '排队中不给原因')
  checkpoint.deepEqual((await readExecutions(fakeManager().call)).executions, [], '没有记录是空列表，不是错误')

  await checkpoint.rejects(readExecutions((async () => ({ executions: [{ id: 'x' }] })) as unknown as HookChannel), /执行条目非法/)
  await checkpoint.rejects(readExecutions((async () => ({ executions: [{ id: 'x', registrationId: 'a', event: 'b', state: 'weird', startedAt: 'now' }] })) as unknown as HookChannel), /未知的执行状态/)
  await checkpoint.rejects(readExecutions((async () => ({})) as unknown as HookChannel), /执行记录非法/)
})

caseTest('the real hook-registration module drives hook-management into loadable native iCode and git hooks', {
  category: 'unit',
  reason: 'The plugin source runs in a formal Worker against the real hook-management bundle, the real iCode provider and the real git writer, so the generated native documents and the ownership-isolated removal are exercised end to end.',
  timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'data-platform-hook-install-')))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'data-platform-hooks-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} })
  const entry = join(root, 'icode'); await writeFile(entry, 'fixture installation: no executable user hook')
  const configRoot = join(root, 'config'); await mkdir(configRoot); await mkdir(join(configRoot, 'hooks'))
  const icodeFile = join(configRoot, 'hooks', 'hooks.yaml')
  await writeFile(icodeFile, 'version: 1\nhooks: []\n')
  const target = { tool: 'chrys' as const, entry, target: await realpath(entry), configRoot, version: '0.28.0' }
  const repo = join(root, 'repo'); await mkdir(repo)
  execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })

  const apply = async (manifest: FeatureBundleManifest, code: string) => {
    const directory = join(root, 'sources', manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), code)
    await writeFile(join(directory, 'contract.mjs'), 'export {}')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await host.apply(manifest, directory)
  }
  const fixtureBundle = async (contents: string): Promise<string> => {
    const built = await build({
      stdin: { contents, resolveDir: process.cwd(), loader: 'ts' },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.0"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    return built.outputFiles![0].text
  }
  try {
    await host.restore()
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, await chrysHookProviderBundle(target))
    const standIn = (id: string) => `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async input=>input.action==='hook-writer.targets'?{targets:[]}:{}})`
    for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy'])
      await apply({ id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, standIn(id))
    const gitWriter = await build({ entryPoints: ['business/domain/hook-writer-git/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    await apply({ id: 'hook-writer-git', version: '1.0.0', extensions: { implements: [{ point: 'agent.hook-writer', version: 1, id: 'git' }] }, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, gitWriter.outputFiles![0].text)
    const managerBundle = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    const manager: FeatureBundleManifest = {
      id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' },
      dependencies: [
        { componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries'] },
        { componentId: 'agent-adapter-codex', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-opencode', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-pi', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-dsh', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-claude-code', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'agent-adapter-agy', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'hook-writer-git', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries', 'hook-writer.repositories', 'hook-writer.repositories.inspect'] },
      ],
      peerActions: [...nativeHookPeerActions],
    }
    await apply(manager, managerBundle.outputFiles![0].text)
    const dpFixture = `
import { hookTargets, discoverSessionRepository, registerIcodeHooks, rememberSessionRepositories, projectHookStatus, inspectHooks, repairOwnedHook } from './business/domain/data-platform/src/client/hook-registration.ts'
export const version = '1.0.0'
const remembered = []
const remember = async identities => {
  const added = []
  for (const identity of identities) {
    if (remembered.some(item => item.root === identity.root)) continue
    remembered.push(identity)
    added.push(identity.root)
  }
  return { added, skipped: [] }
}
const rememberFromSessionStart = async cwd => {
  const discovered = await discoverSessionRepository(String(cwd))
  const identities = discovered === undefined ? [] : [discovered]
  return await rememberSessionRepositories({ identities, remember })
}
export default ctx => ctx.provide('data-platform', {
  version, health: () => true,
  async call(input, callPlugin) {
    if (input.action === 'fixture.targets') return await hookTargets(callPlugin)
    if (input.action === 'fixture.install-icode') { const targets = await hookTargets(callPlugin); if (!targets.icode) throw new Error('no iCode binding'); await registerIcodeHooks(callPlugin, targets.icode); return { ok: true } }
    if (input.action === 'fixture.session-start') return { added: await rememberFromSessionStart(input.cwd) }
    if (input.action === 'fixture.remembered') return { roots: [...new Set(remembered.map(item => item.root))] }
    if (input.action === 'data-platform.hook-event') {
      if (input.event !== 'session_start') throw new Error('fixture 只处理 session_start 派发')
      const added = await rememberFromSessionStart(input.payload.cwd)
      return { recorded: true, repositories: added.length }
    }
    if (input.action === 'fixture.status') return await projectHookStatus(callPlugin)
    if (input.action === 'fixture.inspect') return await inspectHooks(callPlugin, { consent: input.consent !== false, knownRoots: input.knownRoots ?? [] })
    if (input.action === 'fixture.repair') return { repaired: await repairOwnedHook(callPlugin, { registrationId: input.registrationId, target: input.target, expectedRevision: input.expectedRevision }), hooks: await inspectHooks(callPlugin, { consent: true, knownRoots: [] }) }
    throw new Error('unknown fixture action: ' + String(input.action))
  }
})`
    await apply({ id: 'data-platform', version: '1.0.0', hostApi: '5', dispatchActions: ['data-platform.hook-event'], business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'data-platform' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] }, await fixtureBundle(dpFixture))
    const caFixture = `
import { discardOwnedBinding, readBindings } from '@icode-teams/internal-data-tools/hook-registration'
import { hookTargets, declareGitRepositories, registerGitHooks, removeOwnedHooks, cleanupUnlistedGitBindings } from './business/domain/code-attribution/src/client/hook-registration.ts'
export const version = '1.0.0'
export default ctx => ctx.provide('code-attribution', {
  version, health: () => true,
  async call(input, callPlugin) {
    if (input.action === 'fixture.targets') return await hookTargets(callPlugin)
    if (input.action === 'fixture.declare') return { repositories: await declareGitRepositories(callPlugin, input.repositories) }
    if (input.action === 'fixture.install-git') { const targets = await hookTargets(callPlugin); return { targets: await registerGitHooks(callPlugin, targets.git) } }
    if (input.action === 'fixture.remove-git') { const targets = await hookTargets(callPlugin); return { removed: await removeOwnedHooks(callPlugin, targets.git) } }
    if (input.action === 'fixture.check') return await callPlugin('hook-management', { action: 'hooks.check' })
    if (input.action === 'fixture.bindings') return await readBindings(callPlugin)
    if (input.action === 'fixture.repair') return await callPlugin('hook-management', { action: 'hooks.repair', target: input.target, registrationId: input.registrationId, expectedRevision: input.expectedRevision })
    if (input.action === 'fixture.discard') return { removed: (await discardOwnedBinding(callPlugin, { repo: String(input.root), kind: String(input.kind) })).discarded.length }
    if (input.action === 'fixture.reconcile') {
      const roots = Array.isArray(input.roots) ? input.roots.map(String) : []
      const declared = await declareGitRepositories(callPlugin, roots)
      const targets = await hookTargets(callPlugin)
      await registerGitHooks(callPlugin, targets.git)
      return { outcome: 'reconciled', registered: declared }
    }
    if (input.action === 'fixture.forget-repo') {
      const targets = await hookTargets(callPlugin)
      const root = String(input.root)
      const remainingTargets = targets.git.filter(one => String(one.repo) !== root)
      const cleaned = await cleanupUnlistedGitBindings(callPlugin, remainingTargets)
      const remaining = [...new Set(remainingTargets.map(one => String(one.repo)))]
      await declareGitRepositories(callPlugin, remaining)
      return { removed: cleaned.removed, failures: cleaned.failures, remaining }
    }
    throw new Error('unknown fixture action: ' + String(input.action))
  }
})`
    await apply({ id: 'code-attribution', version: '1.0.0', hostApi: '5', dispatchActions: ['code-attribution.git-commit'], business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'code-attribution' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] }, await fixtureBundle(caFixture))
    const other = `
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hookTargets } from './business/domain/code-attribution/src/client/hook-registration.ts'
export const version = '1.0.0'
export default (ctx, config) => ctx.provide('other-plugin', {
  version, health: () => true,
  async call(input, callPlugin) {
    if (input.action !== 'fixture.foreign') throw new Error('unknown fixture action')
    const targets = await hookTargets(callPlugin)
    const git = targets.git.find(target => target.kind === 'post-commit')
    if (!git) throw new Error('no git post-commit binding')
    const handlerFile = join(config.dataDir, 'other-handler.js')
    await mkdir(config.dataDir, { recursive: true })
    await writeFile(handlerFile, 'export {}\\n')
    await callPlugin('hook-management', { action: 'hooks.register', target: git, registrationId: 'foreign', definition: {}, handler: { path: handlerFile, interpreter: 'node', argv: [], timeoutMs: 5000 } })
    return { ok: true }
  }
})`
    await apply({ id: 'other-plugin', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'other-scope' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] }, await fixtureBundle(other))

    const discovered = await host.call('data-platform', { action: 'fixture.targets' }) as HookTargets
    checkpoint.equal(discovered.icode?.tool, 'chrys')
    const caDiscovered = await host.call('code-attribution', { action: 'fixture.targets' }) as AttributionHookTargets
    checkpoint.equal(caDiscovered.icode?.tool, 'chrys')
    checkpoint.deepEqual(caDiscovered.git, [], '尚未声明仓库时没有任何 git 绑定')

    const declared = await host.call('code-attribution', { action: 'fixture.declare', repositories: [repo, repo] }) as { repositories: string[] }
    checkpoint.deepEqual(declared.repositories, [repo], 'git provider 必须去重')
    const withGit = await host.call('code-attribution', { action: 'fixture.targets' }) as AttributionHookTargets
    checkpoint.deepEqual(withGit.git.map(one => one.kind), ['post-commit'])

    await host.call('data-platform', { action: 'fixture.install-icode' })
    const icodeDoc = parseIcodeHooks(await readFile(icodeFile, 'utf8'), 'yaml')
    const mine = icodeDoc.hooks.filter(hook => hook.id.startsWith('teams.data-platform.'))
    checkpoint.equal(mine.length, 3)
    checkpoint.deepEqual(icodeDoc.hooks.map(hook => hook.event).sort(), ['after_turn', 'session_end', 'session_start'])
    const sessionStart = mine.find(hook => hook.id === 'teams.data-platform.session-start')!
    checkpoint.equal((sessionStart.run as { type?: string }).type, 'command', 'hook-management 生成的原生 run 是 command argv（Windows 的 CMD 不展开 $VAR，shell 串无法引用载荷文件）')
    checkpoint.deepEqual((sessionStart.run as { argv?: string[] }).argv, [process.execPath, 'hooks', 'deliver', '--registration', 'teams.data-platform.session-start', '--event', 'session_start', '--deadline-ms', '3000'], 'argv 直达 CLI 并携带阻塞超时预算；载荷文件不经 shell 引用，由 CLI 读取 CHRYS_HOOK_PAYLOAD_FILE')

    const gitInstall = await host.call('code-attribution', { action: 'fixture.install-git' }) as { targets: number }
    checkpoint.equal(gitInstall.targets, 1)
    const postCommit = await readFile(join(repo, '.git', 'hooks', 'post-commit'), 'utf8')
    checkpoint.match(postCommit, /# >>> hook-management:teams\.code-attribution\.git-[a-f0-9]{16}-post-commit >>>/)
    checkpoint.match(postCommit, /\/bin\/sh/, 'git hook 必须是可执行的 shell 脚本')
    checkpoint.match(postCommit, /hooks deliver --registration teams\.code-attribution\.git-[a-f0-9]{16}-post-commit --event post-commit/)
    checkpoint.equal(/hooks handler/.test(postCommit), false, 'post-commit 不得派生同步 handler')
    checkpoint.equal(/--deadline-ms/.test(postCommit), false, '异步投递没有阻塞预算：提交链上没有本插件进程')
    checkpoint.ok(postCommit.includes('# <<< hook-management:'), '受管块必须有结束标记')

    const status = await host.call('data-platform', { action: 'fixture.status' }) as HookStatus
    checkpoint.equal(status.icode.state, 'installed')
    checkpoint.equal(status.icode.entries, 3)

    const inspection = await host.call('data-platform', { action: 'fixture.inspect', knownRoots: [repo] }) as HookInspection
    checkpoint.equal(inspection.state, 'healthy')
    checkpoint.equal(inspection.icodeBound, true)
    checkpoint.equal(inspection.entries.length, 3)
    checkpoint.ok(inspection.entries.every(entry => entry.state === 'installed'), '刚装好的 Hook 必须全部报正常')
    checkpoint.deepEqual(inspection.repositories, [{ root: repo, declared: true }])
    const disabled = await host.call('data-platform', { action: 'fixture.inspect', consent: false, knownRoots: [] }) as HookInspection
    checkpoint.equal(disabled.state, 'disabled')
    checkpoint.deepEqual(disabled.entries, [])

    const postCommitPath = join(repo, '.git', 'hooks', 'post-commit')
    const tamperedPostCommit = (await readFile(postCommitPath, 'utf8')).replace(/(# >>> hook-management:[^\n]+ >>>\n)/, '$1# tampered by another tool\n')
    checkpoint.match(tamperedPostCommit, />>>\n# tampered by another tool\n/, '漂移必须发生在本插件拥有的受管块内，而不是共享调度脚本的外层')
    await writeFile(postCommitPath, tamperedPostCommit)
    const damagedCheck = await host.call('code-attribution', { action: 'fixture.check' }) as { registrations: Array<{ registrationId: string; state: string; target: HookTarget; revision: string }> }
    const driftedEntry = damagedCheck.registrations.find(entry => entry.registrationId.endsWith('-post-commit'))!
    checkpoint.equal(driftedEntry.state, 'drifted')
    const repaired = await host.call('code-attribution', {
      action: 'fixture.repair', registrationId: driftedEntry.registrationId,
      target: driftedEntry.target, expectedRevision: driftedEntry.revision,
    }) as { repaired: boolean }
    checkpoint.equal(repaired.repaired, true, '单点修复必须真的改写原生条目')
    const restoredPostCommit = await readFile(postCommitPath, 'utf8')
    checkpoint.match(restoredPostCommit, /hooks deliver --registration teams\.code-attribution\.git-[a-f0-9]{16}-post-commit/)
    checkpoint.doesNotMatch(restoredPostCommit, /tampered by another tool/, '修复必须按账本重写受管块')

    await checkpoint.rejects(
      host.call('code-attribution', {
        action: 'fixture.repair', registrationId: driftedEntry.registrationId,
        target: driftedEntry.target, expectedRevision: driftedEntry.revision,
      }),
      /revision/i,
    )

    await host.call('other-plugin', { action: 'fixture.foreign' })
    const foreignPostCommit = await readFile(join(repo, '.git', 'hooks', 'post-commit'), 'utf8')
    checkpoint.match(foreignPostCommit, /teams\.other-plugin\.foreign/, '另一插件的受管块必须真的写进同一个 git 文档')
    checkpoint.match(foreignPostCommit, /teams\.code-attribution\.git-[a-f0-9]{16}-post-commit/, '本插件的受管块与它共存')
    const removed = await host.call('code-attribution', { action: 'fixture.remove-git' }) as { removed: number }
    checkpoint.equal(removed.removed, 1, 'git 每个受管块各自成文，逐条移除 1 条')
    const afterPostCommit = await readFile(join(repo, '.git', 'hooks', 'post-commit'), 'utf8')
    checkpoint.equal(afterPostCommit.includes('teams.code-attribution.'), false, '本插件的 git 受管块必须被移除')
    checkpoint.match(afterPostCommit, /teams\.other-plugin\.foreign/, '不得误删其他插件的受管块')
    const afterIcode = parseIcodeHooks(await readFile(icodeFile, 'utf8'), 'yaml')
    checkpoint.equal(afterIcode.hooks.filter(hook => hook.id.startsWith('teams.data-platform.')).length, 3, '只移除 git 登记时 iCode 条目必须原样保留')

    const workspace = join(root, 'workspace')
    const project = join(workspace, 'nested', 'project')
    await mkdir(project, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' })
    const belowOnly = await host.call('data-platform', { action: 'fixture.session-start', cwd: workspace }) as { added: string[] }
    checkpoint.equal(belowOnly.added.length, 0, 'cwd 的下层仓库不在会话开始发现（由 after_turn 的 mutation 补记忆接手）')
    const sessionDiscovery = await host.call('hook-management', { action: 'hooks.deliver', registrationId: 'teams.data-platform.session-start', event: 'session_start', payload: { session_id: 'session-discovery-1', cwd: project } }) as { status: string }
    checkpoint.equal(sessionDiscovery.status, 'delivered', 'session_start 派发不得因回调 hook-management 触发调用环保护被拒')
    const beforeReconcile = await host.call('code-attribution', { action: 'fixture.targets' }) as AttributionHookTargets
    checkpoint.deepEqual([...new Set(beforeReconcile.git.map(one => String(one.repo)))], [await realpath(repo)], '派发内只 remember：收敛前新发现的仓库尚未进入声明')
    const remembered = await host.call('data-platform', { action: 'fixture.remembered' }) as { roots: string[] }
    const reconciled = await host.call('code-attribution', { action: 'fixture.reconcile', roots: remembered.roots }) as { outcome: string; registered: string[] }
    checkpoint.equal(reconciled.outcome, 'reconciled', '收敛必须成功')
    checkpoint.deepEqual([...new Set(reconciled.registered)], [await realpath(project)], '收敛按已知集合整体声明并登记')
    const withDiscovered = await host.call('code-attribution', { action: 'fixture.targets' }) as AttributionHookTargets
    checkpoint.deepEqual([...new Set(withDiscovered.git.map(one => String(one.repo)))], [await realpath(project)], '发现的仓库必须进入 git 绑定')
    checkpoint.match(await readFile(join(project, '.git', 'hooks', 'post-commit'), 'utf8'), /# >>> hook-management:teams\.code-attribution\.git-[a-f0-9]{16}-post-commit >>>/, '发现的仓库必须真的落受管块')
    checkpoint.match(await readFile(join(project, '.git', 'hooks', 'post-commit'), 'utf8'), /hooks deliver --registration teams\.code-attribution\.git-[a-f0-9]{16}-post-commit --event post-commit/)

    const again = await host.call('data-platform', { action: 'fixture.session-start', cwd: project }) as { added: string[] }
    checkpoint.equal(again.added.length, 0, '已记忆的仓库重复发现零新增')
    await host.call('code-attribution', { action: 'fixture.reconcile', roots: remembered.roots })
    const repeated = await host.call('code-attribution', { action: 'fixture.targets' }) as AttributionHookTargets
    checkpoint.deepEqual([...new Set(repeated.git.map(one => String(one.repo)))], [await realpath(project)], '重复开始会话不得放大绑定集合')

    const plain = join(root, 'plain-directory')
    await mkdir(plain, { recursive: true })
    checkpoint.equal((await host.call('data-platform', { action: 'fixture.session-start', cwd: plain }) as { added: string[] }).added.length, 0, '不在任何仓库内不得伪报仓库数')

    const projectRoot = await realpath(project)
    const removal = await host.call('code-attribution', { action: 'fixture.forget-repo', root: projectRoot }) as { removed: number; failures: string[]; remaining: string[] }
    checkpoint.equal(removal.removed, 1, '移除仓库必须清掉它的 post-commit 登记')
    checkpoint.deepEqual(removal.failures, [])
    checkpoint.deepEqual(removal.remaining, [], '声明集合随之收窄')
    checkpoint.equal((await readFile(join(project, '.git', 'hooks', 'post-commit'), 'utf8')).includes('teams.code-attribution.'), false, '受管块必须真的从原生文件移除')

    checkpoint.equal((await host.call('data-platform', { action: 'fixture.session-start', cwd: project }) as { added: string[] }).added.length, 0, '已记忆的仓库重复发现零新增')
    await host.call('code-attribution', { action: 'fixture.reconcile', roots: remembered.roots })
    await rename(project, join(root, 'moved-away'))
    const vanishedBindings = await host.call('code-attribution', { action: 'fixture.bindings' }) as Array<{ repo: string; kind: string; state: string; reason?: string }>
    checkpoint.deepEqual(vanishedBindings.map(({ repo: r, kind, state }) => ({ repo: r, kind, state })), [{ repo: projectRoot, kind: 'post-commit', state: 'vanished' }])
    const redeclared = await host.call('code-attribution', { action: 'fixture.declare', repositories: [projectRoot, repo] }) as { repositories: string[] }
    checkpoint.deepEqual(redeclared.repositories, [repo], '不存在的路径不进声明，也不拖垮其它仓库')
    await host.call('code-attribution', { action: 'fixture.declare', repositories: [] })

    const discarded = await host.call('code-attribution', { action: 'fixture.discard', root: projectRoot, kind: 'post-commit' }) as { removed: number }
    checkpoint.equal(discarded.removed, 1, '失效绑定下的登记必须能从账本里清掉')
    await checkpoint.rejects(host.call('code-attribution', { action: 'fixture.discard', root: projectRoot, kind: 'post-commit' }), /没有本插件的登记/)

    const vanishedRemoval = await host.call('code-attribution', { action: 'fixture.forget-repo', root: projectRoot }) as { removed: number; remaining: string[] }
    checkpoint.equal(vanishedRemoval.removed, 0, '账本里已无该仓库的登记：如实返回 0，不假装清过')
    checkpoint.deepEqual(vanishedRemoval.remaining, [], '声明集合随之收窄')
    const settled = await host.call('data-platform', { action: 'fixture.inspect', knownRoots: [] }) as HookInspection
    checkpoint.equal(settled.state, 'healthy', '清理完成后不该再有任何缺口')
    checkpoint.equal(settled.entries.some(entry => entry.state === 'stale'), false, '账本里不再有本插件的游离登记')
  } finally {
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('the real plugin entry links the consent switch to hook registration and heals a lost registration after an upgrade', {
  category: 'unit',
  reason: 'The real business entry runs in a formal Worker against the real hook-management, iCode provider and git writer: consent.set must drive registration and removal through the peer and report the outcome honestly, and a re-applied (upgraded) plugin with consent already enabled must re-register itself once after the startup delay.',
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'data-platform-consent-link-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'data-platform-consent-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} })
  const entry = join(root, 'icode'); await writeFile(entry, 'fixture installation: no executable user hook')
  const configRoot = join(root, 'config'); await mkdir(configRoot); await mkdir(join(configRoot, 'hooks'))
  const icodeFile = join(configRoot, 'hooks', 'hooks.yaml')
  await writeFile(icodeFile, 'version: 1\nhooks: []\n')
  const target = { tool: 'chrys' as const, entry, target: await realpath(entry), configRoot, version: '0.28.0' }
  const apply = async (manifest: FeatureBundleManifest, code: string) => {
    const directory = join(root, 'sources', `${manifest.id}-${manifest.version}`); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), code)
    await writeFile(join(directory, 'contract.mjs'), 'export {}')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await host.apply(manifest, directory)
  }
  const realBundle = async (version: string): Promise<string> => {
    const built = await build({
      stdin: {
        contents: `import dataPlatform from './business/domain/data-platform/src/client/index.ts'\nexport const version = '${version}'\nexport default dataPlatform\n`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: {
        BUNDLE_VERSION: `'${version}'`,
      },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    return built.outputFiles![0].text
  }
  const realCodeAttributionBundle = async (version: string): Promise<string> => {
    const built = await build({
      stdin: {
        contents: `import codeAttribution from './business/domain/code-attribution/src/client/index.ts'\nexport const version = '${version}'\nexport default codeAttribution\n`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: {
        BUNDLE_VERSION: `'${version}'`,
      },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    return built.outputFiles![0].text
  }
  const dataPlatformManifest = (version: string): FeatureBundleManifest =>
    ({ id: 'data-platform', version, hostApi: '5', dispatchActions: ['data-platform.hook-event'], peerActions: ['collection.context.get'], business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'data-platform' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] })
  const codeAttributionManifest = (version: string): FeatureBundleManifest => ({
    id: 'code-attribution', version, hostApi: '5', dispatchActions: ['code-attribution.git-commit'], business: 'business.mjs', contract: 'contract.mjs',
    pluginScope: { layer: 'business', id: 'code-attribution' },
    dependencies: [
      { componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] },
      { componentId: 'data-platform', range: '>=1.0.0 <2.0.0-0', optional: true, actions: ['collection.context.get'] },
    ],
  })
  const icodeEntryCount = async (): Promise<number> =>
    parseIcodeHooks(await readFile(icodeFile, 'utf8'), 'yaml').hooks.filter(hook => hook.id.startsWith('teams.data-platform.')).length
  try {
    await host.restore()
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, await chrysHookProviderBundle(target))
    const standIn = (id: string) => `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async input=>input.action==='hook-writer.targets'?{targets:[]}:{}})`
    for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy'])
      await apply({ id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, standIn(id))
    const gitWriter = await build({ entryPoints: ['business/domain/hook-writer-git/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    await apply({ id: 'hook-writer-git', version: '1.0.0', extensions: { implements: [{ point: 'agent.hook-writer', version: 1, id: 'git' }] }, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, gitWriter.outputFiles![0].text)
    const managerBundle = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    await apply({
      id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' },
      dependencies: [
        { componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries'] },
        { componentId: 'agent-adapter-codex', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-opencode', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-pi', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-dsh', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-claude-code', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'agent-adapter-agy', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'hook-writer-git', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries', 'hook-writer.repositories', 'hook-writer.repositories.inspect'] },
      ],
      peerActions: [...nativeHookPeerActions],
    }, managerBundle.outputFiles![0].text)
    await apply(dataPlatformManifest('1.0.0'), await realBundle('1.0.0'))
    await apply(codeAttributionManifest('1.0.0'), await realCodeAttributionBundle('1.0.0'))

    const enabled = await host.call('data-platform', { action: 'consent.set', enabled: true }) as ConsentResult
    checkpoint.equal(enabled.consent.enabled, true)
    checkpoint.equal(enabled.hooks.outcome, 'registered', '开启授权必须就地完成登记并把结论如实返回，不假装成功')
    checkpoint.equal(enabled.hooks.status?.icode.state, 'installed')
    checkpoint.equal(enabled.hooks.status?.icode.entries, 3)
    checkpoint.equal(await icodeEntryCount(), 3, '联动登记必须真的写出 3 条 teams.data-platform.* 原生条目')
    const installedDocument = await readFile(icodeFile, 'utf8')
    const sessionId = '12345678-0000-4000-8000-123456789abc'
    for (const [n, event] of ICODE_EVENTS.entries()) {
      const delivered = await host.call('hook-management', {
        action: 'hooks.deliver', registrationId: 'teams.data-platform.' + ICODE_SLUGS[n],
        event, payload: { session_id: sessionId, privateData: 'must-not-leak' },
      }) as { status: string }
      checkpoint.equal(delivered.status, 'delivered', JSON.stringify(delivered))
    }
    const history = await host.call('data-platform', { action: 'hooks.executions' }) as Awaited<ReturnType<typeof readExecutions>>
    checkpoint.equal(history.executions.length, 3)
    for (const event of ICODE_EVENTS) {
      const row = history.executions.find(item => item.event === event)!
      checkpoint.equal(row.state, 'completed')
      checkpoint.equal(row.sessionId, sessionId)
      checkpoint.equal(row.source, event === 'session_start' ? undefined : event)
    }
    checkpoint.equal(JSON.stringify(history).includes('must-not-leak'), false)
    const hostHistory = await host.call('hook-management', { action: 'hooks.executions' })
    checkpoint.equal(JSON.stringify(hostHistory).includes(sessionId), false)

    const malformedRepository = join(root, 'malformed-repository')
    await mkdir(malformedRepository)
    await writeFile(join(malformedRepository, '.git'), 'gitdir: missing-control-dir\n')
    await checkpoint.rejects(host.call('data-platform', { action: 'hooks.repository.add', path: malformedRepository }), /Git 目录不存在/)
    const untouchedWriter = await host.call('hook-writer-git', { action: 'hook-writer.repositories.inspect' }) as { repositories: unknown[] }
    checkpoint.deepEqual(untouchedWriter.repositories, [], 'a failed product add does not leave a provider declaration')

    const repository = join(root, 'discard-repository')
    await mkdir(repository)
    execFileSync('git', ['init', '--quiet'], { cwd: repository })
    const added = await host.call('data-platform', { action: 'hooks.repository.add', path: repository }) as { repository: string }
    checkpoint.equal(added.repository, await realpath(repository))
    const caInstalled = await host.call('code-attribution', { action: 'hooks.install' }) as { repositories: number; installed: number; mode: string }
    checkpoint.deepEqual(caInstalled, { repositories: 1, installed: 1, mode: 'teams' })
    const hookPath = join(repository, '.git', 'hooks', 'post-commit')
    const native = await readFile(hookPath, 'utf8')
    checkpoint.match(native, /teams\.code-attribution\./)
    execFileSync('git', ['config', 'core.hooksPath', 'external-hooks'], { cwd: repository })
    await checkpoint.rejects(host.call('code-attribution', { action: 'hooks.remove' }), /cannot be cleaned \(unsupported\)/)
    checkpoint.equal(await readFile(hookPath, 'utf8'), native)
    await rename(repository, join(root, 'moved-repository'))
    const caRemoved = await host.call('code-attribution', { action: 'hooks.remove' }) as { removed: number }
    checkpoint.equal(caRemoved.removed, 1)
    const caRemovedAgain = await host.call('code-attribution', { action: 'hooks.remove' }) as { removed: number }
    checkpoint.equal(caRemovedAgain.removed, 0)

    const disabled = await host.call('data-platform', { action: 'consent.set', enabled: false }) as ConsentResult
    checkpoint.equal(disabled.hooks.outcome, 'removed')
    checkpoint.equal(await icodeEntryCount(), 0, '关闭授权必须把本插件条目从原生文件移除')

    const foreignDocument = installedDocument.replace('deliver,', 'foreign-command,')
    checkpoint.notEqual(foreignDocument, installedDocument)
    await writeFile(icodeFile, foreignDocument)
    const collision = await host.call('data-platform', { action: 'consent.set', enabled: true }) as ConsentResult
    checkpoint.equal(collision.hooks.outcome, 'failed')
    checkpoint.match(collision.hooks.error ?? '', /同名条目 teams\.data-platform\..*未覆盖.*备份配置/)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), foreignDocument)
    const conflict = await host.call('data-platform', { action: 'hooks.inspect' }) as HookInspection
    checkpoint.equal(conflict.state, 'attention')
    checkpoint.equal(conflict.conflict?.source, icodeFile)
    checkpoint.equal(conflict.conflict?.entries[0]?.reason, 'unowned')
    checkpoint.deepEqual(conflict.conflict?.entries[0]?.fields, ['run'])
    checkpoint.equal(conflict.conflict?.repairRevision, undefined)
    await checkpoint.rejects(host.call('data-platform', { action: 'hooks.install' }), /同名条目/)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), foreignDocument)
    const secondCollision = installedDocument.replace('每轮对话完成后触发采集', 'different description')
    await writeFile(icodeFile, secondCollision)
    await checkpoint.rejects(host.call('data-platform', { action: 'hooks.install' }), /after-turn.*description/)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), secondCollision)
    checkpoint.deepEqual((await host.call('hook-management', { action: 'hooks.query' }) as { registrations: { owner: string }[] }).registrations.filter(item => item.owner === 'data-platform'), [])
    await writeFile(icodeFile, installedDocument)
    const reinstalled = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(reinstalled.state, 'installed')
    checkpoint.equal(reinstalled.entries, 3)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), installedDocument)
    checkpoint.equal((await host.call('data-platform', { action: 'consent.set', enabled: false }) as ConsentResult).hooks.outcome, 'removed')
    checkpoint.equal(await icodeEntryCount(), 0)
    await writeFile(icodeFile, installedDocument)

    checkpoint.equal((await host.call('data-platform', { action: 'consent.set', enabled: true }) as ConsentResult).hooks.outcome, 'registered')
    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await icodeEntryCount(), 0, '清空登记后现场就绪：授权开启、账本为空')
    await apply(dataPlatformManifest('1.0.1'), await realBundle('1.0.1'))
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline && await icodeEntryCount() < 3) await new Promise(resolve => setTimeout(resolve, 500))
    checkpoint.equal(await icodeEntryCount(), 3, '升级后的插件必须在启动延迟后自动补齐 3 条 iCode 登记（启动自愈）')

    const [racing, closing] = await Promise.all([
      host.call('data-platform', { action: 'hooks.install' }).then(() => 'ok', (error: unknown) => `failed: ${(error as Error).message}`),
      host.call('data-platform', { action: 'consent.set', enabled: false }) as Promise<ConsentResult>,
    ])
    checkpoint.equal(closing.hooks.outcome, 'removed', '关闭授权必须完成注销')
    checkpoint.equal(await icodeEntryCount(), 0, `并发安装 + 关闭授权后必须零登记（hooks.install=${racing}）`)
    const afterRace = (await host.call('data-platform', { action: 'status' }) as StatusProjection).hooks.icode
    checkpoint.ok(afterRace.state !== 'installed', '注销完成后状态不得再声称已登记')
  } finally {
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('the real plugin entry declares an iCode configuration root when no installation binding exists and registers through hook-management', {
  category: 'unit',
  reason: 'Real incident shape (a source-run iCode has no PyApp self command, so the adapter cannot report a config root and hook-management has no icode binding): the real business entry must derive the configuration root from the sessions root, declare it to hook-management and register the three session-lifecycle events through the fully managed path (ledger, fencing, launcher run); a verified adapter binding that appears later wins and the declaration is withdrawn after its registrations are removed.',
  timeout: 180_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'data-platform-declared-')))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'data-platform-declared-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} })
  try {
    await host.restore()
    const configRoot = join(root, 'config')
    await mkdir(join(configRoot, 'sessions'), { recursive: true })
    await mkdir(join(configRoot, 'hooks'), { recursive: true })
    const icodeFile = join(configRoot, 'hooks', 'hooks.yaml')
    const userFile = 'version: 1\nhooks:\n  - id: user-own-hook\n    event: session_start\n    run:\n      type: shell\n      shell: echo hi\n'
    await writeFile(icodeFile, userFile)

    const apply = async (manifest: FeatureBundleManifest, code: string) => {
      const directory = join(root, 'sources', `${manifest.id}-${manifest.version}`); await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'business.mjs'), code)
      await writeFile(join(directory, 'contract.mjs'), 'export {}')
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      await host.apply(manifest, directory)
    }
    const unboundProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => undefined)
export const version = '1.0.0'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.0"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, unboundProvider.outputFiles![0].text)
    const standIn = (id: string) => `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async input=>input.action==='hook-writer.targets'?{targets:[]}:{}})`
    for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy'])
      await apply({ id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, standIn(id))
    const gitWriter = await build({ entryPoints: ['business/domain/hook-writer-git/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    await apply({ id: 'hook-writer-git', version: '1.0.0', extensions: { implements: [{ point: 'agent.hook-writer', version: 1, id: 'git' }] }, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, gitWriter.outputFiles![0].text)
    const managerBundle = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    await apply({
      id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' },
      dependencies: [
        { componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries'] },
        { componentId: 'agent-adapter-codex', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-opencode', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-pi', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-dsh', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-claude-code', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'agent-adapter-agy', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'hook-writer-git', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries', 'hook-writer.repositories', 'hook-writer.repositories.inspect'] },
      ],
      peerActions: [...nativeHookPeerActions],
    }, managerBundle.outputFiles![0].text)
    const plugin = await build({
      stdin: {
        contents: `import dataPlatform from './business/domain/data-platform/src/client/index.ts'\nexport const version = '1.0.0'\nexport default dataPlatform\n`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: {
        BUNDLE_VERSION: `'1.0.0'`,
      },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'data-platform', version: '1.0.0', hostApi: '5', peerActions: ['collection.context.get'], business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'data-platform' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] }, plugin.outputFiles![0].text)
    const caPlugin = await build({
      stdin: {
        contents: `import codeAttribution from './business/domain/code-attribution/src/client/index.ts'\nexport const version = '1.0.0'\nexport default codeAttribution\n`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: `'1.0.0'` },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({
      id: 'code-attribution', version: '1.0.0', hostApi: '5', dispatchActions: ['code-attribution.git-commit'], business: 'business.mjs', contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'code-attribution' },
      dependencies: [
        { componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] },
        { componentId: 'data-platform', range: '>=1.0.0 <2.0.0-0', optional: true, actions: ['collection.context.get'] },
      ],
    }, caPlugin.outputFiles![0].text)

    const managerDataDir = join(root, 'state', 'plugins', 'hook-management', 'data')
    const declaredFile = join(managerDataDir, 'declared-icode.json')
    const teamsCount = async (file: string): Promise<number> =>
      parseIcodeHooks(await readFile(file, 'utf8'), 'yaml').hooks.filter(item => item.id.startsWith('teams.data-platform.')).length

    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: join(root, 'missing-config') })
    const misconfigured = await host.call('data-platform', { action: 'consent.set', enabled: true }) as ConsentResult
    checkpoint.equal(misconfigured.hooks.outcome, 'failed', '声明的目录不可用必须显式失败，不假装成功')
    checkpoint.match(String(misconfigured.hooks.error), /iCode 配置目录不可用/)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), userFile, '失败路径一个字节也不写入')
    checkpoint.equal(await teamsCount(icodeFile), 0)
    checkpoint.equal(await exists(declaredFile), false, '失败的声明不得持久化')

    const configured = await host.call('data-platform', { action: 'collection.configure', sessionsRoot: join(configRoot, 'sessions'), icodeConfigRoot: null }) as CollectionResult
    checkpoint.equal(configured.hooks?.outcome, 'registered')
    checkpoint.equal(await teamsCount(icodeFile), 3, '授权后保存目录自动完成登记')
    const installed = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(installed.state, 'installed')
    checkpoint.equal(installed.file, icodeFile, '账本 source 指向按会话根推导的配置目录里的 hooks 文件')
    checkpoint.equal(installed.entries, 3)
    checkpoint.equal(await teamsCount(icodeFile), 3)
    const rendered = parseIcodeHooks(await readFile(icodeFile, 'utf8'), 'yaml')
    checkpoint.equal(rendered.hooks.some(item => item.id === 'user-own-hook'), true, '他人条目必须保留')
    const generated = rendered.hooks.find(item => item.id === 'teams.data-platform.session-start')!
    checkpoint.deepEqual((generated.run as { argv?: string[] }).argv, [process.execPath, 'hooks', 'deliver', '--registration', 'teams.data-platform.session-start', '--event', 'session_start', '--deadline-ms', '3000'], '声明目标上的原生 run 与验证安装完全同形（launcher 直属调用 + 账本 id + 阻塞超时预算）')
    checkpoint.ok(!(generated.run as { argv?: string[] }).argv?.includes('--payload-file'), 'argv 不引用载荷文件：CLI 从 CHRYS_HOOK_PAYLOAD_FILE 环境变量读取')

    const inspection = await host.call('data-platform', { action: 'hooks.inspect' }) as HookInspection
    checkpoint.equal(inspection.icodeBound, true)
    checkpoint.equal(inspection.state, 'healthy', '声明装好且没有仓库缺口时，检测结论就是健康')
    checkpoint.equal(inspection.entries.filter(entry => entry.tool !== 'git' && entry.state === 'installed').length, 3)

    await writeFile(icodeFile, (await readFile(icodeFile, 'utf8')).replace('会话开始时自动记录', '被外部改过'))
    const drifted = (await host.call('data-platform', { action: 'status' }) as StatusProjection).hooks.icode
    checkpoint.equal(drifted.state, 'drifted')
    const originalDrift = await readFile(icodeFile, 'utf8')
    await checkpoint.rejects(host.call('data-platform', { action: 'hooks.install' }), /备份/)
    const conflict = (await host.call('data-platform', { action: 'hooks.inspect' }) as HookInspection).conflict!
    checkpoint.deepEqual(conflict.entries.map(item => item.fields), [['description']])
    checkpoint.ok(conflict.repairRevision)
    await checkpoint.rejects(host.call('data-platform', { action: 'hooks.install', confirmedRevision: REV('1') }), /配置已变化/)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), originalDrift)
    const repaired = (await host.call('data-platform', { action: 'hooks.install', confirmedRevision: conflict.repairRevision }) as HooksResult).hooks.icode
    checkpoint.equal(repaired.state, 'installed')
    checkpoint.equal(await readFile(repaired.backup!, 'utf8'), originalDrift)
    checkpoint.equal(await teamsCount(icodeFile), 3, '重装把漂移条目改回期望内容且不追加重复')

    const entry = join(root, 'icode')
    await writeFile(entry, 'fixture installation: no executable user hook')
    const sameRootEntry = await realpath(entry)
    const sameRootProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const binding = ${JSON.stringify({ entry, target: sameRootEntry, configRoot, version: '0.28.0' })}
const writer = createChrysHookWriter(async () => binding)
export const version = '1.0.1'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.1"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.1', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, sameRootProvider.outputFiles![0].text)
    const sameRoot = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(sameRoot.state, 'installed', '同根过渡态：安装结论必须仍是已装好')
    checkpoint.equal(await teamsCount(icodeFile), 3, '同根过渡态：刚登记的 3 条绝不能被清理分支删除')
    checkpoint.equal(await exists(declaredFile), true, '同根过渡态：声明保留（撤回会被共享登记阻止，验证绑定消失后自然重新生效）')
    checkpoint.equal(sameRoot.file, icodeFile)

    const verifiedRoot = join(root, 'verified-config')
    await mkdir(join(verifiedRoot, 'hooks'), { recursive: true })
    await writeFile(join(verifiedRoot, 'hooks', 'hooks.yaml'), 'version: 1\nhooks: []\n')
    const verified = { tool: 'chrys' as const, entry, target: sameRootEntry, configRoot: verifiedRoot, version: '0.28.0' }
    const verifiedProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const binding = ${JSON.stringify({ entry: verified.entry, target: verified.target, configRoot: verified.configRoot, version: '0.28.0' })}
const writer = createChrysHookWriter(async () => binding)
export const version = '1.0.2'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.2"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.2', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, verifiedProvider.outputFiles![0].text)
    const migrated = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(migrated.state, 'installed')
    checkpoint.equal(migrated.file, join(verifiedRoot, 'hooks', 'hooks.yaml'), '验证绑定出现后登记迁到验证目标')
    checkpoint.equal(await teamsCount(join(verifiedRoot, 'hooks', 'hooks.yaml')), 3)
    checkpoint.equal(await teamsCount(icodeFile), 0, '声明侧条目被清空')
    checkpoint.equal(parseIcodeHooks(await readFile(icodeFile, 'utf8'), 'yaml').hooks.some(item => item.id === 'user-own-hook'), true, '声明侧的他人条目保留')
    checkpoint.equal(await exists(declaredFile), false, '声明被撤回（过渡态不留双份）')

    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await teamsCount(join(verifiedRoot, 'hooks', 'hooks.yaml')), 0)
    checkpoint.equal(await teamsCount(icodeFile), 0)
    checkpoint.equal(parseIcodeHooks(await readFile(icodeFile, 'utf8'), 'yaml').hooks.some(item => item.id === 'user-own-hook'), true)

    const unboundAgain = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => undefined)
export const version = '1.0.3'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.3"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.3', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, unboundAgain.outputFiles![0].text)
    const redeclared = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(redeclared.state, 'installed', '验证绑定消失后声明装配重新生效')
    checkpoint.equal(await teamsCount(icodeFile), 3)
    checkpoint.equal(await exists(declaredFile), true)

    await rm(icodeFile)
    const healed = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(healed.state, 'installed', '文档缺失时重装必须能自愈')
    checkpoint.equal(await teamsCount(icodeFile), 3)
    checkpoint.equal(await exists(declaredFile), true)

    const rotatedRoot = join(root, 'rotated-config')
    await mkdir(join(rotatedRoot, 'hooks'), { recursive: true })
    const rotatedFile = join(rotatedRoot, 'hooks', 'hooks.yaml')
    await writeFile(rotatedFile, 'version: 1\nhooks: []\n')
    const originalRootContent = await readFile(icodeFile, 'utf8')
    const incoming = originalRootContent.replace('每轮对话完成后触发采集', 'unmanaged')
    await writeFile(rotatedFile, incoming)
    const rejected = await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: rotatedRoot }) as CollectionResult
    checkpoint.equal(rejected.hooks?.outcome, 'failed')
    checkpoint.match(rejected.hooks?.error ?? '', /同名条目.*after-turn/)
    checkpoint.equal(await readFile(rotatedFile, 'utf8'), incoming)
    checkpoint.equal(await readFile(icodeFile, 'utf8'), originalRootContent)
    checkpoint.equal(JSON.parse(await readFile(declaredFile, 'utf8')).configRoot, configRoot)
    await writeFile(rotatedFile, 'version: 1\nhooks: []\n')
    const reconfigured = await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: rotatedRoot }) as CollectionResult
    checkpoint.equal(reconfigured.collection.icodeConfigRoot, rotatedRoot)
    const rotated = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(rotated.state, 'installed')
    checkpoint.equal(rotated.file, rotatedFile, '声明根变更后登记落到新配置目录')
    checkpoint.equal(await teamsCount(rotatedFile), 3)
    checkpoint.equal(await teamsCount(icodeFile), 0, '旧根上的登记被清走（不留下两处同时投递）')
    checkpoint.equal(JSON.parse(await readFile(declaredFile, 'utf8')).configRoot, rotatedRoot, '声明指向新根')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: join(root, 'missing-rotated') })
    const refusedRotation = await host.call('data-platform', { action: 'hooks.install' }).then(() => undefined, (error: unknown) => error as Error)
    checkpoint.ok(refusedRotation !== undefined, '新配置目录不可用时更换必须显式失败')
    checkpoint.equal(await teamsCount(rotatedFile), 3, '失败的更换不得删掉旧根上可用的登记')
    checkpoint.equal(JSON.parse(await readFile(declaredFile, 'utf8')).configRoot, rotatedRoot, '声明仍指向旧根')
    const brokenRoot = join(root, 'broken-config')
    await mkdir(join(brokenRoot, 'hooks'), { recursive: true })
    const brokenFile = join(brokenRoot, 'hooks', 'hooks.yaml')
    await writeFile(brokenFile, 'version: 2\nhooks: []\n')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: brokenRoot })
    const refusedBroken = await host.call('data-platform', { action: 'hooks.install' }).then(() => undefined, (error: unknown) => error as Error)
    checkpoint.ok(refusedBroken !== undefined, '对 writer 不可用的新根必须显式拒绝更换')
    checkpoint.match(String(refusedBroken?.message), /iCode 配置目录不可用/)
    checkpoint.equal(await teamsCount(rotatedFile), 3, '旧根 3 条登记原样保留（不先拆掉唯一可用的登记再失败）')
    checkpoint.equal(JSON.parse(await readFile(declaredFile, 'utf8')).configRoot, rotatedRoot, '声明未被改动')
    checkpoint.equal(await readFile(brokenFile, 'utf8'), 'version: 2\nhooks: []\n', '被拒绝的更换不得往新根写任何受管块')
    await writeFile(brokenFile, 'version: 1\nhooks: []\n')
    const migratedToFixed = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(migratedToFixed.file, brokenFile, '修复后更换声明并登记到新根')
    checkpoint.equal(await teamsCount(brokenFile), 3)
    checkpoint.equal(await teamsCount(rotatedFile), 0)
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: null })
    const backToDerived = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(backToDerived.file, icodeFile, '改回推导根后登记回到原配置目录')
    checkpoint.equal(await teamsCount(icodeFile), 3)
    checkpoint.equal(await teamsCount(rotatedFile), 0)

    const healthyFile = await readFile(icodeFile, 'utf8')
    await writeFile(icodeFile, `# pad\n${'x'.repeat(300 * 1024)}`)
    const refusal = await host.call('data-platform', { action: 'hooks.remove' }).then(() => undefined, (error: unknown) => error as Error)
    checkpoint.ok(refusal !== undefined, '不可读文档时注销必须显式失败，不得静默成功')
    checkpoint.match(String(refusal?.message), /size limit/)
    checkpoint.equal(await exists(declaredFile), true, '不可读不得当成失效：声明保留')
    await writeFile(icodeFile, healthyFile)

    const repository = join(root, 'repo')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    await host.call('data-platform', { action: 'hooks.repository.add', path: repository })
    const withRepository = await host.call('code-attribution', { action: 'hooks.install' }) as { repositories: number; installed: number; mode: string }
    checkpoint.equal(withRepository.installed, 1, '仓库声明后 post-commit 必须登记')
    const gitHookFile = join(repository, '.git', 'hooks', 'post-commit')
    const healthyBlock = await readFile(gitHookFile, 'utf8')
    await writeFile(gitHookFile, `# pad\n${'x'.repeat(300 * 1024)}`)
    const refusedRemoval = await host.call('code-attribution', { action: 'hooks.remove' }).then(() => undefined, (error: unknown) => error as Error)
    checkpoint.ok(refusedRemoval !== undefined, 'git 受管块读不到时注销必须显式失败，不得谎报成功')
    const keptTargets = await host.call('hook-management', { action: 'hook.targets.list' }) as { targets: Array<{ target: { tool: string; repo?: string; kind?: string } }> }
    checkpoint.equal(keptTargets.targets.filter(item => item.target.tool === 'git' && item.target.repo === repository && item.target.kind === 'post-commit').length, 1, '登记没清掉时仓库声明必须保留，否则残留块再也定位不到')
    await writeFile(gitHookFile, healthyBlock)
    await host.call('code-attribution', { action: 'hooks.remove' })
    checkpoint.equal((await host.call('code-attribution', { action: 'hooks.install' }) as { installed: number }).installed, 1)

    await rm(configRoot, { recursive: true, force: true })
    const missingStatus = await host.call('data-platform', { action: 'status' }) as StatusProjection
    checkpoint.equal(missingStatus.hooks.icode.state, 'drifted', '失效声明根只影响 iCode 一栏，status 命令整体不失败')
    checkpoint.match(String(missingStatus.hooks.icode.detail), /iCode 绑定不可读取/)
    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await exists(declaredFile), false, '账本级清理成功后声明被撤回（互锁解除）')
    const targetsAfter = await host.call('hook-management', { action: 'hook.targets.list' }) as { targets: Array<{ target: { tool: string } }> }
    checkpoint.equal(targetsAfter.targets.filter(item => item.target.tool === 'chrys').length, 0, 'iCode 声明清空（受管块不再残留）')
    const inspectionAfter = await host.call('data-platform', { action: 'hooks.inspect' }) as HookInspection
    checkpoint.equal(inspectionAfter.icodeBound, false, '清理后 iCode 无目标，如实报告未绑定')

    const previousRoot = join(root, 'previous-config')
    await mkdir(join(previousRoot, 'hooks'), { recursive: true })
    const previousFile = join(previousRoot, 'hooks', 'hooks.yaml')
    await writeFile(previousFile, 'version: 1\nhooks: []\n')
    const previousEntry = join(root, 'icode-previous')
    await writeFile(previousEntry, 'fixture installation: previous')
    const previousProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => (${JSON.stringify({ entry: previousEntry, target: previousEntry, configRoot: previousRoot, version: '0.28.0' })}))
export const version = '1.0.4'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.4"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.4', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, previousProvider.outputFiles![0].text)
    const onPrevious = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(onPrevious.file, previousFile, '验证绑定上登记到它自己的配置目录')
    checkpoint.equal(await teamsCount(previousFile), 3)
    const unboundAfter = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => undefined)
export const version = '1.0.5'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.5"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.5', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, unboundAfter.outputFiles![0].text)
    const freshRoot = join(root, 'fresh-config')
    await mkdir(join(freshRoot, 'hooks'), { recursive: true })
    const freshFile = join(freshRoot, 'hooks', 'hooks.yaml')
    await writeFile(freshFile, 'version: 1\nhooks: []\n')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: freshRoot })
    const afterStale = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(afterStale.state, 'installed')
    checkpoint.equal(afterStale.file, freshFile)
    checkpoint.equal(await teamsCount(freshFile), 3)
    const icodeBindings = await host.call('hook-management', { action: 'hooks.bindings', tool: 'chrys' }) as { bindings: Array<{ configRoot: string; state: string }> }
    checkpoint.equal(icodeBindings.bindings.length, 1, '旧配置目录的遗留账本被清掉：同名 nativeId 不能再跨两份账本')
    checkpoint.equal(icodeBindings.bindings[0].configRoot, freshRoot)
    checkpoint.equal(await teamsCount(previousFile), 0, '旧目录的受管块随账本一起摘掉：不能把 3 条块留成"原生有、账本没有"（2026-10-20 检视 P1-1）')
    checkpoint.equal((await host.call('hook-management', { action: 'hooks.bindings', tool: 'chrys' }) as { bindings: unknown[] }).bindings.length, 1, '清空的账本不留在磁盘上：只剩当前绑定')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: previousRoot })
    const reclaimed = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(reclaimed.state, 'installed', '重新受管同一目录必须能登记（原先被 Native Hook id collides with an unowned user entry 永久拒绝）')
    checkpoint.equal(reclaimed.file, previousFile)
    checkpoint.equal(await teamsCount(previousFile), 3)
    checkpoint.equal(await teamsCount(freshFile), 0, '切换声明后上一个目录的登记被清走')
    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await teamsCount(previousFile), 0)

    const blockedRoot = join(root, 'blocked-config')
    await mkdir(join(blockedRoot, 'hooks'), { recursive: true })
    const blockedFile = join(blockedRoot, 'hooks', 'hooks.yaml')
    await writeFile(blockedFile, 'version: 1\nhooks: []\n')
    const blockedEntry = join(root, 'icode-blocked')
    await writeFile(blockedEntry, 'fixture installation: blocked')
    const blockedProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => (${JSON.stringify({ entry: blockedEntry, target: blockedEntry, configRoot: blockedRoot, version: '0.28.0' })}))
export const version = '1.0.6'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.6"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.6', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, blockedProvider.outputFiles![0].text)
    checkpoint.equal((await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode.file, blockedFile)
    checkpoint.equal(await teamsCount(blockedFile), 3)
    const blockedContent = await readFile(blockedFile, 'utf8')
    await writeFile(blockedFile, `# pad\n${'x'.repeat(300 * 1024)}`)
    const unboundLate = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => undefined)
export const version = '1.0.7'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.7"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.7', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, unboundLate.outputFiles![0].text)
    const healedRoot = join(root, 'healed-config')
    await mkdir(join(healedRoot, 'hooks'), { recursive: true })
    const healedFile = join(healedRoot, 'hooks', 'hooks.yaml')
    await writeFile(healedFile, 'version: 1\nhooks: []\n')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: healedRoot })
    const blockedInstall = await host.call('data-platform', { action: 'hooks.install' }).then(() => undefined, (error: unknown) => error as Error)
    checkpoint.ok(blockedInstall !== undefined, '遗留登记清不掉时 iCode 登记必须显式失败，不得带着重名风险继续')
    checkpoint.ok(String(blockedInstall?.message).includes(blockedRoot), '失败原因指出卡住的配置目录')
    checkpoint.match(String(blockedInstall?.message), /size limit/)
    checkpoint.equal(await teamsCount(healedFile), 0, '不产生第二份同名登记（双账本会让 3 个事件全部被投递拒绝）')
    const gitAfterBlocked = await host.call('code-attribution', { action: 'hooks.install' }) as { installed: number }
    checkpoint.equal(gitAfterBlocked.installed, 1, 'git 段独立执行：不因 iCode 段失败而落空')
    checkpoint.equal((await readFile(blockedFile, 'utf8')).length > 300 * 1024, true, '读不到的原生文档不得被改写或删除')
    checkpoint.equal((await host.call('hook-management', { action: 'hooks.bindings', tool: 'chrys' }) as { bindings: unknown[] }).bindings.length, 1, '只剩卡住的遗留账本（当前根未登记，不谎报已清理）')
    await writeFile(blockedFile, blockedContent)
    const healedStatus = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks
    checkpoint.equal(healedStatus.icode.state, 'installed', '文档恢复可读后遗留登记被清理并完成登记')
    checkpoint.equal(await teamsCount(healedFile), 3, '当前绑定照常登记')
    checkpoint.equal(await teamsCount(blockedFile), 0, '遗留根的受管块被摘掉（同一目录以后重新受管不会撞未认领条目）')
    checkpoint.equal((await host.call('hook-management', { action: 'hooks.bindings', tool: 'chrys' }) as { bindings: unknown[] }).bindings.length, 1)
    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await teamsCount(healedFile), 0)

    const orphanRoot = join(root, 'orphan-config')
    await mkdir(join(orphanRoot, 'hooks'), { recursive: true })
    const orphanFile = join(orphanRoot, 'hooks', 'hooks.yaml')
    await writeFile(orphanFile, 'version: 1\nhooks: []\n')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: orphanRoot })
    checkpoint.equal((await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode.state, 'installed')
    checkpoint.equal(await teamsCount(orphanFile), 3)
    const ownershipDir = join(root, 'state', 'plugins', 'hook-management', 'data', 'hook-ownership')
    const clearIcodeLedgers = async (): Promise<void> => {
      for (const name of await readdir(ownershipDir)) {
        const path = join(ownershipDir, name)
        const ledger = JSON.parse(await readFile(path, 'utf8')) as { target?: { tool?: string } }
        if (ledger.target?.tool === 'chrys') await rm(path, { force: true })
      }
    }
    await clearIcodeLedgers()
    await rm(orphanRoot, { recursive: true, force: true })
    checkpoint.equal((await host.call('hook-management', { action: 'hooks.bindings', tool: 'chrys' }) as { bindings: unknown[] }).bindings.length, 0, '账本为空（没有任何本插件的行）')
    checkpoint.equal(await exists(declaredFile), true, '声明仍在（这正是卡死状态：声明指向已消失的目录）')
    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await exists(declaredFile), false, '声明在根不可达且无登记时必须能撤回')
    checkpoint.equal((await host.call('hook-management', { action: 'hook.targets.list' }) as { targets: Array<{ target: { tool: string } }> }).targets.some(item => item.target.tool === 'chrys'), false)
    await mkdir(join(orphanRoot, 'hooks'), { recursive: true })
    await writeFile(orphanFile, 'version: 1\nhooks: []\n')
    await host.call('data-platform', { action: 'hooks.install' })
    await clearIcodeLedgers()
    await rm(orphanRoot, { recursive: true, force: true })
    const rotatedTo = join(root, 'orphan-rotated')
    await mkdir(join(rotatedTo, 'hooks'), { recursive: true })
    const rotatedToFile = join(rotatedTo, 'hooks', 'hooks.yaml')
    await writeFile(rotatedToFile, 'version: 1\nhooks: []\n')
    await host.call('data-platform', { action: 'collection.configure', icodeConfigRoot: rotatedTo })
    const recovered = (await host.call('data-platform', { action: 'hooks.install' }) as HooksResult).hooks.icode
    checkpoint.equal(recovered.state, 'installed', '声明在、账本空、目录没了时换根必须能收敛')
    checkpoint.equal(recovered.file, rotatedToFile)
    checkpoint.equal(await teamsCount(rotatedToFile), 3)
    checkpoint.equal(JSON.parse(await readFile(declaredFile, 'utf8')).configRoot, rotatedTo, '声明指向新根')
    await host.call('data-platform', { action: 'hooks.remove' })
    checkpoint.equal(await teamsCount(rotatedToFile), 0)
  } finally {
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-attribution completes the Git post-commit Hook inspect/install/deliver/executions/remove lifecycle', {
  category: 'unit',
  reason: 'Verifies post-split code-attribution Git post-commit Hook closure end to end over real BundleHost, hook-management, hook-writer-git, and data-platform: inspect reflects real hook-writer-git declaration status, install registers teams.code-attribution.<id>, delivery executes and records in hooks.executions, and remove cleans up and causes subsequent delivery to reject with unknown-registration.',
  timeout: 120_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ca-git-hook-closure-')))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'ca-git-hook-closure', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation: { command: process.execPath, args: [] } })
  const entry = join(root, 'icode'); await writeFile(entry, 'fixture installation')
  const configRoot = join(root, 'config'); await mkdir(join(configRoot, 'hooks'), { recursive: true })
  await writeFile(join(configRoot, 'hooks', 'hooks.yaml'), 'version: 1\nhooks: []\n')
  const target = { tool: 'chrys' as const, entry, target: await realpath(entry), configRoot, version: '0.28.0' }
  const repo = join(root, 'golden-repo'); await mkdir(repo, { recursive: true })
  execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })
  const apply = async (manifest: FeatureBundleManifest, code: string) => {
    const directory = join(root, 'sources', manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), code)
    await writeFile(join(directory, 'contract.mjs'), 'export {}')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await host.apply(manifest, directory)
  }
  const buildEntry = async (entryPoint: string, extraDefine: Record<string, string> = {}): Promise<string> => {
    const built = await build({
      entryPoints: [entryPoint], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.0"', ...extraDefine },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    return built.outputFiles![0].text
  }
  try {
    await host.restore()
    await apply({ id: 'agent-adapter-icode', extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] }, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, await chrysHookProviderBundle(target))
    const standIn = (id: string) => `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async input=>input.action==='hook-writer.targets'?{targets:[]}:{}})`
    for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy'])
      await apply({ id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, standIn(id))
    await apply({ id: 'hook-writer-git', version: '1.0.0', extensions: { implements: [{ point: 'agent.hook-writer', version: 1, id: 'git' }] }, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' } }, await buildEntry('business/domain/hook-writer-git/src/client/index.ts'))
    await apply({
      id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' },
      dependencies: [
        { componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries'] },
        { componentId: 'agent-adapter-codex', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-opencode', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-pi', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-dsh', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'agent-adapter-claude-code', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'agent-adapter-agy', range: '>=1.0.0-0 <3.0.0-0' },
        { componentId: 'hook-writer-git', range: '>=1.0.0-0 <2.0.0-0', actions: ['hook-writer.describe', 'hook-writer.targets', 'hook-writer.read', 'hook-writer.patch', 'hook-writer.enabled', 'hook-writer.entries', 'hook-writer.repositories', 'hook-writer.repositories.inspect'] },
      ],
      peerActions: [...nativeHookPeerActions],
    }, await buildEntry('business/foundation/hook-management/src/client/index.ts'))
    await apply({
      id: 'data-platform', version: '1.0.0', hostApi: '5', peerActions: ['collection.context.get'], business: 'business.mjs', contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'data-platform' },
      dependencies: [{ componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }],
    }, await buildEntry('business/domain/data-platform/src/client/index.ts'))
    await apply({
      id: 'code-attribution', version: '1.0.0', hostApi: '5', dispatchActions: ['code-attribution.git-commit'], business: 'business.mjs', contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'code-attribution' },
      dependencies: [
        { componentId: 'hook-management', range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] },
        { componentId: 'data-platform', range: '>=1.0.0 <2.0.0-0', optional: true, actions: ['collection.context.get'] },
      ],
    }, await buildEntry('business/domain/code-attribution/src/client/index.ts'))

    await host.call('data-platform', { action: 'consent.set', enabled: true })
    await host.call('data-platform', { action: 'hooks.repository.add', path: repo })

    const beforeInstall = await host.call('code-attribution', { action: 'hooks.inspect', refresh: true }) as {
      state: string
      repositories: Array<{ root: string; declared: boolean }>
      entries: Array<{ id: string; registrationId: string; nativeId: string; tool: string; kind: string; repository?: string; state: string; status: string }>
      registrations: Array<{ registrationId: string; nativeId: string; status: string }>
    }
    checkpoint.equal(beforeInstall.state, 'attention')
    checkpoint.deepEqual(beforeInstall.repositories, [{ root: repo, declared: false }])
    checkpoint.equal(beforeInstall.entries.length, 1)
    checkpoint.equal(beforeInstall.entries[0]!.state, 'unregistered')
    checkpoint.equal(beforeInstall.entries[0]!.status, 'unregistered')

    const dpBeforeInstall = await host.call('data-platform', { action: 'hooks.inspect', refresh: true }) as HookInspection
    checkpoint.deepEqual(dpBeforeInstall.repositories, [{ root: repo, declared: false }], 'data-platform must report declared=false before hook-writer-git declaration')

    const installed = await host.call('code-attribution', { action: 'hooks.install' }) as { repositories: number; installed: number; mode: string }
    checkpoint.deepEqual(installed, { repositories: 1, installed: 1, mode: 'teams' })

    const afterInstall = await host.call('code-attribution', { action: 'hooks.inspect', refresh: true }) as {
      state: string
      repositories: Array<{ root: string; declared: boolean }>
      entries: Array<{ id: string; registrationId: string; nativeId: string; tool: string; kind: string; repository?: string; target?: string; state: string; status: string }>
      registrations: Array<{ registrationId: string; nativeId: string; status: string }>
    }
    checkpoint.equal(afterInstall.state, 'healthy')
    checkpoint.equal(afterInstall.repositories[0]?.root, repo)
    checkpoint.equal(afterInstall.repositories[0]?.declared, true)
    checkpoint.equal(afterInstall.entries.length, 1)
    checkpoint.equal(afterInstall.registrations.length, 1)
    const hookEntry = afterInstall.entries[0]!
    checkpoint.equal(hookEntry.tool, 'git')
    checkpoint.equal(hookEntry.kind, 'post-commit')
    checkpoint.equal(hookEntry.repository, repo)
    checkpoint.equal(hookEntry.state, 'installed')
    checkpoint.equal(hookEntry.status, 'installed')
    checkpoint.equal(hookEntry.nativeId, `teams.code-attribution.${hookEntry.registrationId}`)
    checkpoint.equal(hookEntry.target, join(repo, '.git', 'hooks', 'post-commit'))

    const dpAfterInstall = await host.call('data-platform', { action: 'hooks.inspect', refresh: true }) as HookInspection
    checkpoint.deepEqual(dpAfterInstall.repositories, [{ root: repo, declared: true }])

    const delivery = await host.call('hook-management', {
      action: 'hooks.deliver',
      registrationId: hookEntry.nativeId,
      event: 'post-commit',
    }) as { status: string }
    checkpoint.equal(delivery.status, 'delivered')

    const executions = await host.call('code-attribution', { action: 'hooks.executions', limit: 10 }) as {
      executions: Array<{ id: string; registrationId: string; event: string; state: string }>
      total: number
    }
    checkpoint.equal(executions.total, 1)
    checkpoint.equal(executions.executions[0]?.registrationId, hookEntry.nativeId)
    checkpoint.equal(executions.executions[0]?.event, 'post-commit')
    checkpoint.equal(executions.executions[0]?.state, 'completed')

    await host.call('data-platform', { action: 'hooks.repository.remove', path: repo })
    const removed = await host.call('code-attribution', { action: 'hooks.remove' }) as { removed: number }
    checkpoint.equal(removed.removed, 1)

    const afterRemove = await host.call('code-attribution', { action: 'hooks.inspect', refresh: true }) as {
      state: string
      repositories: unknown[]
      entries: unknown[]
    }
    checkpoint.equal(afterRemove.state, 'healthy')
    checkpoint.deepEqual(afterRemove.repositories, [])
    checkpoint.deepEqual(afterRemove.entries, [])

    const rejected = await host.call('hook-management', {
      action: 'hooks.deliver',
      registrationId: hookEntry.nativeId,
      event: 'post-commit',
    }) as { status: string; error?: { type: string } }
    checkpoint.equal(rejected.status, 'rejected')
    checkpoint.equal(rejected.error?.type, 'unknown-registration')
  } finally {
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-attribution startup reconciliation installs Git post-commit hooks and records failures explicitly', {
  category: 'unit',
  reason: 'When code-attribution starts in teams mode with consent enabled and known repositories, startup reconciliation must converge Git post-commit hooks automatically and record any failure into status.lastError instead of swallowing it.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ca-startup-reconcile-')))
  try {
    const repo = join(root, 'repo'); await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' })
    const identity = (await resolveRepository(repo))!

    const okCalls: Array<{ target: string; action: string }> = []
    let declared: string[] = []
    const okPeer = (async (target: string, input: Record<string, any>) => {
      okCalls.push({ target, action: String(input.action) })
      if (target === 'data-platform' && input.action === 'collection.context.get') {
        return { consentEnabled: true, repositories: [identity] }
      }
      if (target === 'hook-management') {
        if (input.action === 'hook.targets.declare') { declared = [...input.repositories]; return { repositories: declared } }
        if (input.action === 'hook.targets.list') return { targets: declared.map(r => ({ target: gitTarget('post-commit', r), label: 'Git', writable: true })) }
        if (input.action === 'hooks.list' || input.action === 'hooks.check') return { registrations: [], revision: REV('0') }
        if (input.action === 'hooks.bindings') return { bindings: [] }
        if (input.action === 'hooks.register') return { registration: { registrationId: input.registrationId }, revision: REV('1') }
      }
      return {}
    }) as unknown as HookChannel
    const { service: okService, dispose: disposeOk } = await startCodeAttribution(join(root, 'ok-data'), okPeer)
    try {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline && !okCalls.some(call => call.action === 'hooks.register')) {
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      checkpoint.equal(okCalls.some(call => call.action === 'hooks.register'), true, 'startup reconciliation must install post-commit hook')
      const status = await okService.call({ action: 'status' }, okPeer) as { lastError?: string }
      checkpoint.equal(status.lastError, undefined)
    } finally {
      await disposeOk()
    }

    const failPeer = (async (target: string, input: Record<string, any>) => {
      if (target === 'data-platform' && input.action === 'collection.context.get') {
        return { consentEnabled: true, repositories: [identity] }
      }
      if (target === 'hook-management') {
        if (input.action === 'hook.targets.list') return { targets: [] }
        if (input.action === 'hook.targets.declare') throw new Error('git provider offline')
      }
      if (target === 'account-access' && input.action === 'status') return { account: { userId: 'u1' } }
      return {}
    }) as unknown as HookChannel
    const { service: failService, dispose: disposeFail } = await startCodeAttribution(join(root, 'fail-data'), failPeer)
    try {
      let lastError: string | undefined
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline && lastError === undefined) {
        const status = await failService.call({ action: 'status' }, failPeer) as { lastError?: string }
        lastError = status.lastError
        if (lastError === undefined) await new Promise(resolve => setTimeout(resolve, 200))
      }
      checkpoint.match(lastError ?? '', /git provider offline/, 'startup reconciliation error must be recorded in status.lastError')
    } finally {
      await disposeFail()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
