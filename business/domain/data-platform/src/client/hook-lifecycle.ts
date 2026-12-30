// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { MAX_DISCOVERED_REPOSITORIES } from '@icode-teams/internal-data-tools/repository-discovery'
import type { Context } from '@deepseek-ai/cordis'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  MAX_HOOK_REPOSITORIES, STARTUP_HOOKS_ENSURE_DELAY_MS,
  type ConsentHooks, type HookInspection, type HookStatus, type RepositoryAddResult, type RepositoryRemoveResult,
} from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import type { CapturePipeline } from './capture.js'
import { resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import {
  hookTargets, inspectHooks, projectHookStatus, registerIcodeHooks, rememberTurnRepositories,
  removeOwnedHooks, sameConfigRoot,
} from './hook-registration.js'
import {
  ICODE_TOOL, createHookTargetsCache, discardOwnedBinding, probeIcodeTarget, readIcodeBinding,
  type HookTarget, type IcodeHookTargets as HookTargets, type HookTargetsCache,
} from '@icode-teams/internal-data-tools/hook-registration'
import { deriveIcodeConfigRoot } from '@icode-teams/internal-data-tools/icode-session'
import { resolveIcodeLayout } from './inventory.js'
import { readLatestTurnMutationPaths } from './session.js'
import type { LocalStore, StoreLogger } from './store.js'

export async function resolveConfiguredLayout(store: LocalStore, root: string | undefined) {
  const collection = store.collectionConfig()
  return await resolveIcodeLayout({
    ...(root === undefined ? {} : { explicitRoot: root }),
    ...(collection.sessionsRoot === undefined ? {} : { configuredSessionsRoot: collection.sessionsRoot }),
  })
}

export async function resolveDeclaredIcodeConfigRoot(store: LocalStore): Promise<string | undefined> {
  const collection = store.collectionConfig()
  if (collection.icodeConfigRoot !== undefined) return collection.icodeConfigRoot
  const layout = await resolveConfiguredLayout(store, undefined)
  return layout.sessionsRoot === undefined ? undefined : await deriveIcodeConfigRoot(layout.sessionsRoot)
}

export interface HookLifecycleDeps {
  store: LocalStore
  capture: CapturePipeline
  logger: StoreLogger
  targets?: HookTargetsCache<HookTargets>
}

export interface HookLifecycle {
  repositories(): Promise<RepositoryIdentity[]>
  declaredRoots(): Promise<string[]>
  hookStatus(callPlugin: CallClientPlugin | undefined, knownRepositories?: RepositoryIdentity[], options?: { refresh?: boolean }): Promise<HookStatus>
  invalidateHookStatusCache(): void
  channel(callPlugin: CallClientPlugin | undefined): CallClientPlugin
  hookInspectionInput(callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }): Promise<{ consent: boolean; knownRoots: string[]; loadTargets?: () => Promise<HookTargets> }>
  resolveLayout(root: string | undefined): ReturnType<typeof resolveConfiguredLayout>
  declaredIcodeConfigRoot(): Promise<string | undefined>
  serializeHookTransaction<T>(run: () => Promise<T>): Promise<T>
  rememberDiscoveredRepositories(identities: RepositoryIdentity[]): Promise<string[]>
  ensureTurnRepositories(sessionId: string, sessionsRoot: string): Promise<{ registered: number; skipped: number; truncated: number; aborted: boolean }>
  installHooks(callPlugin: CallClientPlugin | undefined, confirmedRevision?: string): Promise<HookStatus>
  removeHooks(callPlugin: CallClientPlugin | undefined): Promise<{ removed: number; status: HookStatus }>
  consentHooks(enabled: boolean, callPlugin: CallClientPlugin | undefined): Promise<ConsentHooks>
  addRepository(callPlugin: CallClientPlugin | undefined, path: string): Promise<{ result: RepositoryAddResult; roots: string[] }>
  removeRepository(callPlugin: CallClientPlugin | undefined, path: string): Promise<{ result: RepositoryRemoveResult; roots: string[]; removedCount: number }>
  scheduleStartupEnsure(ctx: Context, backgroundCall: ManagedCall, isStopping: () => boolean): void
}

export function createHookLifecycle(deps: HookLifecycleDeps): HookLifecycle {
  const { store, capture, logger } = deps
  const targetCache = deps.targets ?? createHookTargetsCache(hookTargets)

  const repositories = async () => await capture.knownRepositories()

  const declaredRoots = async (): Promise<string[]> => {
    const known = await repositories()
    if (known.length <= MAX_HOOK_REPOSITORIES) return known.map(item => item.root)
    logger.warn('data.client.hooks.declare-truncated', { known: known.length, declared: MAX_HOOK_REPOSITORIES, reason: 'known-repository-cap' })
    return known.slice(0, MAX_HOOK_REPOSITORIES).map(item => item.root)
  }

  const HOOK_STATUS_CACHE_TTL_MS = 5_000
  interface WatchedHookFile {
    path: string
    exists: boolean
    mtimeMs?: number
    size?: number
    ctimeMs?: number
    ino?: number
  }
  interface CachedHookStatus {
    epoch: number
    fetchedAt: number
    status: HookStatus
    watchedFiles: WatchedHookFile[]
  }
  let hookStatusEpoch = 0
  let hookStatusCache: CachedHookStatus | undefined
  let hookStatusInFlight: {
    epoch: number
    promise: Promise<HookStatus>
  } | undefined

  const invalidateHookStatusCache = (): void => {
    hookStatusEpoch += 1
    hookStatusCache = undefined
    hookStatusInFlight = undefined
  }

  const statWatchedFile = async (path: string): Promise<WatchedHookFile> => {
    try {
      const info = await stat(path)
      return { path, exists: true, mtimeMs: info.mtimeMs, size: info.size, ctimeMs: info.ctimeMs, ino: info.ino }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path, exists: false }
      throw error
    }
  }

  const watchedFilesUnchanged = async (files: readonly WatchedHookFile[]): Promise<boolean> => {
    if (files.length === 0) return true
    const current = await Promise.all(files.map(item => statWatchedFile(item.path)))
    for (let index = 0; index < files.length; index += 1) {
      const before = files[index]!
      const after = current[index]!
      if (before.exists !== after.exists) return false
      if (before.exists && (before.mtimeMs !== after.mtimeMs || before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino)) {
        return false
      }
    }
    return true
  }

  const cloneHookStatus = (value: HookStatus): HookStatus => ({
    icode: { ...value.icode },
  })

  const hookStatus = async (callPlugin: CallClientPlugin | undefined, _knownRepositories?: RepositoryIdentity[], options?: { refresh?: boolean }): Promise<HookStatus> => {
    if (!callPlugin) {
      return {
        icode: { state: 'unsupported', detail: '宿主未提供 callPlugin，无法查询 hook-management（需要 hostApi 5）' },
      }
    }
    if (options?.refresh === true) {
      invalidateHookStatusCache()
      targetCache.invalidate()
    }
    const nowMs = Date.now()
    const cached = hookStatusCache
    if (cached !== undefined
      && cached.epoch === hookStatusEpoch
      && (nowMs - cached.fetchedAt) < HOOK_STATUS_CACHE_TTL_MS) {
      let fresh = false
      try {
        fresh = await watchedFilesUnchanged(cached.watchedFiles)
      } catch (error) {
        logger.warn('data.client.hooks.cache-stat-failed', { reason: error instanceof Error ? error.message : String(error) })
      }
      if (fresh) return cloneHookStatus(cached.status)
    }

    if (hookStatusInFlight !== undefined && hookStatusInFlight.epoch === hookStatusEpoch) {
      return cloneHookStatus(await hookStatusInFlight.promise)
    }

    const epochBefore = hookStatusEpoch
    const promise = (async (): Promise<HookStatus> => {
      const projected = await projectHookStatus(callPlugin, () => targetCache.read(callPlugin, options))
      if (hookStatusEpoch === epochBefore && projected.icode.state !== 'unsupported') {
        const watchPaths = new Set<string>()
        if (typeof projected.icode.file === 'string' && projected.icode.file) {
          watchPaths.add(projected.icode.file)
        }
        let watchedFiles: WatchedHookFile[] = []
        try {
          watchedFiles = await Promise.all([...watchPaths].map(path => statWatchedFile(path)))
        } catch (error) {
          logger.warn('data.client.hooks.cache-stat-failed', { reason: error instanceof Error ? error.message : String(error) })
        }
        if (hookStatusEpoch === epochBefore) {
          hookStatusCache = {
            epoch: epochBefore,
            fetchedAt: Date.now(),
            status: projected,
            watchedFiles,
          }
        }
      }
      return projected
    })()
    const flight = { epoch: epochBefore, promise }
    hookStatusInFlight = flight
    try {
      return cloneHookStatus(await promise)
    } finally {
      if (hookStatusInFlight === flight) hookStatusInFlight = undefined
    }
  }

  const channel = (callPlugin: CallClientPlugin | undefined): CallClientPlugin => {
    if (!callPlugin) throw new Error('hook 注册需要宿主提供的 callPlugin（hostApi 5）')
    return callPlugin
  }

  const hookInspectionInput = async (callPlugin?: CallClientPlugin, options?: { refresh?: boolean }) => {
    const consent = store.consentState().enabled
    return {
      consent,
      knownRoots: (await repositories()).map(item => item.root),
      ...(consent && callPlugin ? { loadTargets: () => targetCache.read(callPlugin, options) } : {}),
    }
  }

  const resolveLayout = async (root: string | undefined) => await resolveConfiguredLayout(store, root)
  const declaredIcodeConfigRoot = async (): Promise<string | undefined> => await resolveDeclaredIcodeConfigRoot(store)

  const declareIcodeTarget = async (hooks: CallClientPlugin, configRoot: string | null): Promise<void> => {
    await hooks('hook-management', { action: 'hook.targets.declare', tool: ICODE_TOOL, configRoot })
    targetCache.invalidate()
  }

  const rememberDiscoveredRepositories = async (identities: RepositoryIdentity[]): Promise<string[]> => {
    const remembered = await capture.rememberRepositories(identities, MAX_HOOK_REPOSITORIES)
    if (remembered.added.length) invalidateHookStatusCache()
    if (remembered.skipped.length) {
      logger.warn('data.client.repositories.skipped', { skipped: remembered.skipped.length, limit: MAX_HOOK_REPOSITORIES, reason: 'known-repository-cap' })
    }
    return remembered.added
  }

  let hookTransaction: Promise<unknown> = Promise.resolve()
  const serializeHookTransaction = <T>(run: () => Promise<T>): Promise<T> => {
    const result = hookTransaction.then(run, run)
    hookTransaction = result.then(() => undefined, () => undefined)
    return result
  }

  const ensureTurnRepositories = async (sessionId: string, sessionsRoot: string): Promise<{ registered: number; skipped: number; truncated: number; aborted: boolean }> => {
    const idle = { registered: 0, skipped: 0, truncated: 0, aborted: false }
    if (!store.consentState().enabled) return idle
    const mutationPaths = await readLatestTurnMutationPaths(sessionsRoot, sessionId) ?? []
    if (!mutationPaths.length) return idle
    const outcome = await rememberTurnRepositories({
      mutationPaths,
      known: repositories,
      remember: async found => await capture.rememberRepositories(found, MAX_HOOK_REPOSITORIES),
      serialize: serializeHookTransaction,
      consentEnabled: () => store.consentState().enabled,
    })
    if (outcome === undefined) {
      logger.warn('data.client.repositories.aborted', { reason: 'consent-disabled' })
      return { registered: 0, skipped: 0, truncated: 0, aborted: true }
    }
    if (outcome.unresolved.length) {
      logger.warn('data.client.repositories.unresolved', { unresolved: outcome.unresolved.length, first: outcome.unresolved[0] })
    }
    if (outcome.skipped.length) {
      logger.warn('data.client.repositories.skipped', { skipped: outcome.skipped.length, limit: MAX_HOOK_REPOSITORIES, reason: 'known-repository-cap' })
    }
    if (outcome.truncated) {
      logger.warn('data.client.repositories.discovery-truncated', { truncated: outcome.truncated, limit: MAX_DISCOVERED_REPOSITORIES })
    }
    if (outcome.registered.length) invalidateHookStatusCache()
    return { registered: outcome.registered.length, skipped: outcome.skipped.length, truncated: outcome.truncated, aborted: false }
  }

  const requireUsableIcodeRoot = async (hooks: CallClientPlugin, root: string): Promise<void> => {
    if (!isAbsolute(root)) throw new Error(`iCode 配置目录必须是绝对路径：${root}`)
    const probed = await probeIcodeTarget(hooks, root)
    if (!probed.usable) throw new Error(`iCode 配置目录不可用：${root}（${probed.reason ?? '原因未知'}）`)
  }

  const clearOtherIcodeBindings = async (hooks: CallClientPlugin, keep: string): Promise<number> => {
    let cleared = 0
    const blocked: Array<{ configRoot: string; reason: string }> = []
    for (const binding of await readIcodeBinding(hooks)) {
      const root = String(binding.configRoot)
      if (sameConfigRoot(root, keep)) continue
      try {
        const outcome = await discardOwnedBinding(hooks, { configRoot: root })
        cleared += outcome.discarded.length
        logger.warn('data.client.hooks.stale-binding-cleared', { configRoot: root, keep, discarded: outcome.discarded.length, retired: outcome.retired })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        blocked.push({ configRoot: root, reason })
        logger.warn('data.client.hooks.stale-binding-blocked', { configRoot: root, keep, reason })
      }
    }
    if (blocked.length) throw new Error(`其它 iCode 配置目录上的遗留登记无法清理（${blocked.map(item => `${item.configRoot}：${item.reason}`).join('；')}）——同名登记会让投递整条拒绝，本次不登记 iCode 事件；修复这些目录的 Hook 文档（可读性）后重试`)
    return cleared
  }

  const clearIcodeBinding = async (hooks: CallClientPlugin, target: HookTarget, except: readonly string[] = []): Promise<number> => {
    const root = String(target.configRoot)
    try {
      return await removeOwnedHooks(hooks, [target], { except })
    } catch (error) {
      const read = error instanceof Error ? error.message : String(error)
      const [binding] = await readIcodeBinding(hooks, root)
      if (binding === undefined) {
        if ((await probeIcodeTarget(hooks, root)).state !== 'vanished') throw error
        return 0
      }
      if (binding.state !== 'vanished') throw error
      try {
        const discarded = await discardOwnedBinding(hooks, { configRoot: root })
        return discarded.discarded.length
      } catch (discardError) {
        const disposed = discardError instanceof Error ? discardError.message : String(discardError)
        throw new Error(`移除 iCode 登记失败（${read}）；账本级清理也被拒绝（${disposed}）`)
      }
    }
  }

  const runInstallHooks = async (callPlugin: CallClientPlugin | undefined, confirmedRevision?: string): Promise<HookStatus> => {
    const hooks = channel(callPlugin)
    targetCache.invalidate()
    let targets = await targetCache.read(hooks)
    const desiredRoot = await declaredIcodeConfigRoot()
    if (targets.icodeDeclared !== undefined && targets.icodeDeclared === targets.icode) {
      const root = String(targets.icodeDeclared.configRoot)
      const [binding] = await readIcodeBinding(hooks, root)
      const stale = binding === undefined
        ? (await probeIcodeTarget(hooks, root)).state === 'vanished'
        : binding.state === 'vanished'
      if (stale) {
        if (binding !== undefined) await discardOwnedBinding(hooks, { configRoot: root })
        await declareIcodeTarget(hooks, null)
        targets = await targetCache.read(hooks)
      }
    }
    const declared = targets.icodeDeclared
    const replacingDeclared = declared !== undefined && targets.icode === declared
      && desiredRoot !== undefined && !sameConfigRoot(declared, desiredRoot)
    let target = targets.icode
    if ((!target || replacingDeclared) && desiredRoot !== undefined) {
      await requireUsableIcodeRoot(hooks, desiredRoot)
      if (replacingDeclared) {
        target = { tool: ICODE_TOOL, entry: desiredRoot, target: desiredRoot, configRoot: desiredRoot, version: 'declared' }
      } else {
        await declareIcodeTarget(hooks, desiredRoot)
        target = (await targetCache.read(hooks)).icode
        if (!target) throw new Error('已声明的 iCode 目录未出现在采集入口绑定中')
      }
    }
    let backup: string | undefined
    if (target) {
      const root = String(target.configRoot)
      try {
        backup = await registerIcodeHooks(hooks, target, {
          confirmedRevision,
          beforeCommit: async () => {
            if (!store.consentState().enabled) throw new Error('采集授权已关闭')
            if (declared && !sameConfigRoot(declared, root)) {
              await clearIcodeBinding(hooks, declared)
              await declareIcodeTarget(hooks, null)
              if (replacingDeclared) await declareIcodeTarget(hooks, root)
            }
            await clearOtherIcodeBindings(hooks, root)
            if (!store.consentState().enabled) throw new Error('采集授权已关闭')
          },
        })
      } catch (error) {
        throw new Error(`iCode 事件未登记：${error instanceof Error ? error.message : String(error)}`, { cause: error })
      } finally {
        invalidateHookStatusCache()
      }
    } else if (confirmedRevision) throw new Error('采集配置已变化，请重新检测')
    const status = await hookStatus(callPlugin)
    if (backup) status.icode.backup = backup
    return status
  }

  const installHooks = async (callPlugin: CallClientPlugin | undefined, confirmedRevision?: string): Promise<HookStatus> =>
    await serializeHookTransaction(async () => {
      if (!store.consentState().enabled) throw new Error('采集授权未开启（或已在本次登记过程中被关闭）：本次登记作废，不登记任何采集入口')
      return await runInstallHooks(callPlugin, confirmedRevision)
    })

  const runRemoveHooks = async (callPlugin: CallClientPlugin | undefined): Promise<{ removed: number; status: HookStatus }> => {
    const hooks = channel(callPlugin)
    targetCache.invalidate()
    const targets = await targetCache.read(hooks)
    const listed = await readIcodeBinding(hooks)
    const roots = [...new Set([targets.icode, targets.icodeDeclared].filter(target => target !== undefined).map(target => String((target as { configRoot: unknown }).configRoot)))]
    const icodeTargets: HookTarget[] = [...new Set([targets.icode, targets.icodeDeclared].filter(target => target !== undefined))]
    for (const binding of listed) {
      const root = String(binding.configRoot)
      if (roots.some(item => sameConfigRoot(item, root))) continue
      roots.push(root)
      icodeTargets.push({ tool: ICODE_TOOL, entry: root, target: root, configRoot: root, version: 'declared' })
    }
    const failures: string[] = []
    let removed = 0
    let icodeCleared = true
    for (const target of icodeTargets) {
      try { removed += await clearIcodeBinding(hooks, target) } catch (error) { icodeCleared = false; failures.push(error instanceof Error ? error.message : String(error)) }
    }
    if (targets.icodeDeclared && icodeCleared) {
      try { await declareIcodeTarget(hooks, null) } catch (error) { failures.push(error instanceof Error ? error.message : String(error)) }
    }
    invalidateHookStatusCache()
    if (failures.length) throw new Error(failures.join('；'))
    return { removed, status: await hookStatus(callPlugin) }
  }

  const removeHooks = async (callPlugin: CallClientPlugin | undefined): Promise<{ removed: number; status: HookStatus }> =>
    await serializeHookTransaction(() => runRemoveHooks(callPlugin))

  let startupHooksEnsurePending = true

  const consentHooks = async (enabled: boolean, callPlugin: CallClientPlugin | undefined): Promise<ConsentHooks> => {
    startupHooksEnsurePending = false
    try {
      if (enabled) return { outcome: 'registered', status: await installHooks(callPlugin) }
      const removal = await removeHooks(callPlugin)
      return { outcome: 'removed', status: removal.status }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn('data.client.consent.hooks-failed', { enabled, reason })
      return { outcome: 'failed', error: reason }
    }
  }

  const addRepository = async (callPlugin: CallClientPlugin | undefined, path: string): Promise<{ result: RepositoryAddResult; roots: string[] }> => {
    const hooks = channel(callPlugin)
    const added = await serializeHookTransaction(async () => {
      const repository = await resolveRepository(path)
      if (!repository) throw new Error(`不是 git 仓库：${path}`)
      const knownRoots = (await repositories()).map(item => item.root)
      if (knownRoots.length >= MAX_HOOK_REPOSITORIES && !knownRoots.includes(repository.root)) {
        throw new Error(`已知仓库已达上限 ${MAX_HOOK_REPOSITORIES}：先移除不再观察的仓库，再添加`)
      }
      const roots = [...new Set([...knownRoots, repository.root])]
      await capture.rememberRepositories([repository])
      invalidateHookStatusCache()
      return { repository, roots }
    })
    const inspection: HookInspection = await inspectHooks(hooks, await hookInspectionInput(hooks))
    return {
      result: { repository: added.repository.root, repositories: added.roots, hooks: inspection },
      roots: added.roots,
    }
  }

  const removeRepository = async (callPlugin: CallClientPlugin | undefined, path: string): Promise<{ result: RepositoryRemoveResult; roots: string[]; removedCount: number }> => {
    const hooks = channel(callPlugin)
    const removed = await serializeHookTransaction(async () => {
      const knownRoots = (await repositories()).map(item => item.root)
      const wanted = knownRoots.find(root => root === path)
      if (wanted === undefined) throw new Error(`不在已知仓库集合里：${path}`)
      const roots = knownRoots.filter(root => root !== wanted)
      await capture.forgetRepository(wanted)
      invalidateHookStatusCache()
      return { wanted, roots, removed: 0 }
    })
    const inspection: HookInspection = await inspectHooks(hooks, await hookInspectionInput(hooks))
    return {
      result: { repository: removed.wanted, repositories: removed.roots, removed: removed.removed, hooks: inspection },
      roots: removed.roots,
      removedCount: removed.removed,
    }
  }

  const scheduleStartupEnsure = (ctx: Context, backgroundCall: ManagedCall, isStopping: () => boolean): void => {
    if (!store.consentState().enabled) return
    const timer = setTimeout(() => {
      if (isStopping() || !startupHooksEnsurePending || !store.consentState().enabled) return
      startupHooksEnsurePending = false
      void installHooks(backgroundCall).then(
        status => logger.info('data.client.hooks.ensured', { icode: status.icode.state }),
        error => logger.warn('data.client.hooks.ensure-failed', { reason: error instanceof Error ? error.message : String(error) }),
      )
    }, STARTUP_HOOKS_ENSURE_DELAY_MS)
    timer.unref()
    ctx.effect(() => () => clearTimeout(timer))
  }

  return {
    repositories,
    declaredRoots,
    hookStatus,
    invalidateHookStatusCache,
    channel,
    hookInspectionInput,
    resolveLayout,
    declaredIcodeConfigRoot,
    serializeHookTransaction,
    rememberDiscoveredRepositories,
    ensureTurnRepositories,
    installHooks,
    removeHooks,
    consentHooks,
    addRepository,
    removeRepository,
    scheduleStartupEnsure,
  }
}
