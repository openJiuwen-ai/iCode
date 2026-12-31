// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import {
  checkedClientRequestIdentity,
  type CallClientPlugin,
  type ClientPluginCaller,
  type ClientPluginConfig,
  type ClientPluginRequestContext,
} from '@icode-teams/plugin-sdk/host'
import {
  checkedCommand,
  MAX_FLUSH_BUDGET_MS,
  MAX_HOOK_REPOSITORIES,
  STARTUP_HOOKS_ENSURE_DELAY_MS,
  type AdoptionStatus,
  type AttributionConfig,
  type AttributionConfigResult,
  type AttributionStatusProjection,
  type AuthorNoteFormat,
  type CodeAttributionCommand,
  type GitAiUninstallResult,
} from '../contract.js'
import { MutationIndex } from './adoption.js'
import { AttributionClient } from './attribution.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import {
  attributesOf,
  COMPONENT_ID,
  DEFAULT_FLUSH_BUDGET_MS,
  operationOf,
  SERVER_COMPONENT_ID,
} from './client-runtime.js'
import {
  createCodeAttributionCliOperationCache,
  executeCodeAttributionCli,
  isCodeAttributionCliInput,
} from './cli.js'
import { EvidenceUploader } from './evidence-uploader.js'
import { resolveRepository } from '@icode-teams/internal-data-tools/git'
import { RepositoryIdentityError } from '@icode-teams/internal-data-tools/repository-discovery'
import { removeGitAiHooks } from './git-ai-hook.js'
import { createGitAiService } from './git-ai-service.js'
import {
  gitPostCommitRegistrationId,
  readGitCommitDelivery,
  settleCommitBySha,
  sweepCommits,
  type GitCommitDelivery,
} from './git-settlement.js'
import {
  cleanupUnlistedGitBindings,
  declareGitRepositories,
  hookTargets,
  inspectGitHooks,
  normalizeRepositoryRoot,
  readHookExecutions,
  registerGitHooks,
  removeOwnedHooks,
} from './hook-registration.js'
import { createHookTargetsCache } from '@icode-teams/internal-data-tools/hook-registration'
import { indexStatusProjection } from './mutation-index.js'
import { probeAuth, resolveEffectiveContext } from './peer-context.js'
import { LocalStore, type StoreLogger } from './store.js'
import { Transport } from './transport.js'
import { UiOperations } from './ui-operations.js'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION

export interface CodeAttributionService {
  version: string
  health(): unknown
  call(
    input: unknown,
    callPlugin?: CallClientPlugin,
    caller?: ClientPluginCaller,
    context?: ClientPluginRequestContext,
  ): Promise<unknown>
}

export default async function codeAttributionClient(ctx: Context, config: ClientPluginConfig): Promise<void> {
  const logger: StoreLogger = ctx.logger(COMPONENT_ID)
  const store = new LocalStore({ dataDir: config.dataDir, logger })
  const mutationIndex = new MutationIndex(config.dataDir)
  const transport = new Transport({ logger, serverComponentId: SERVER_COMPONENT_ID })
  const uploader = new EvidenceUploader({ dataDir: config.dataDir, store, transport, logger })
  await Promise.all([store.initialize(), uploader.initialize()])

  const backgroundCall: ManagedCall | undefined = typeof config.dependencies?.call === 'function'
    ? config.dependencies.call.bind(config.dependencies)
    : undefined

  const hookTargetsCache = createHookTargetsCache(hookTargets)

  const resolveContext = (callPlugin?: CallClientPlugin | ManagedCall) =>
    resolveEffectiveContext(callPlugin ?? backgroundCall, config, store, logger)

  const declaredIcodeConfigRoot = async (callPlugin?: CallClientPlugin): Promise<string | undefined> =>
    (await resolveContext(callPlugin)).icodeConfigRoot

  const gitAi = createGitAiService({
    dataDir: config.dataDir,
    store,
    declaredIcodeConfigRoot,
    targets: hookTargetsCache,
  })

  const attribution = new AttributionClient({
    dataDir: config.dataDir,
    transport,
    logger,
    pluginVersion: version,
    sessionsRoot: async call => (await resolveContext(call)).sessionsRoot,
  })

  let stopping = false
  let startupHooksEnsurePending = true
  let hookTransaction: Promise<unknown> = Promise.resolve()
  const serializeHookTransaction = <T>(run: () => Promise<T>): Promise<T> => {
    const result = hookTransaction.then(run, run)
    hookTransaction = result.then(() => undefined, () => undefined)
    return result
  }

  const requireHookChannel = (callPlugin: CallClientPlugin | undefined): CallClientPlugin => {
    const channel = callPlugin ?? (backgroundCall as CallClientPlugin | undefined)
    if (!channel) throw new Error('hook 操作需要宿主提供的 callPlugin（hostApi 5）')
    return channel
  }

  const installHooks = async (callPlugin: CallClientPlugin | undefined, repositoryPath?: string): Promise<{ repositories: number; installed: number; mode: 'teams' | 'git-ai' }> => {
    startupHooksEnsurePending = false
    return await serializeHookTransaction(async () => {
      const hooks = requireHookChannel(callPlugin)
      hookTargetsCache.invalidate()
      if (repositoryPath !== undefined) {
        const resolved = await resolveRepository(repositoryPath)
        if (!resolved) throw new Error(`不是 git 仓库：${repositoryPath}`)
        await store.rememberRepositories([resolved], MAX_HOOK_REPOSITORIES)
      }
      const effective = await resolveContext(hooks)
      const nativeAttribution = gitAi.attributionEnabled()
      if (!nativeAttribution) {
        const targets = await hookTargetsCache.read(hooks, { refresh: true })
        await removeOwnedHooks(hooks, targets.git)
        await cleanupUnlistedGitBindings(hooks, targets.git)
        await gitAi.reconcile(hooks, { refresh: true })
        store.clearError()
        return { repositories: 0, installed: 0, mode: 'git-ai' }
      }
      if (!effective.consentEnabled) {
        throw new Error('采集授权未开启：本次登记作废，不登记任何采集入口')
      }
      const roots = effective.repositories.slice(0, MAX_HOOK_REPOSITORIES).map(item => item.root)
      const desiredKeys = new Set(roots.map(normalizeRepositoryRoot))
      const previousTargets = await hookTargetsCache.read(hooks, { refresh: true })
      const obsoleteTargets = previousTargets.git.filter(target => !desiredKeys.has(normalizeRepositoryRoot(String(target.repo))))
      if (obsoleteTargets.length) {
        await removeOwnedHooks(hooks, obsoleteTargets)
      }
      await declareGitRepositories(hooks, roots)
      hookTargetsCache.invalidate()
      const targets = await hookTargetsCache.read(hooks, { refresh: true })
      const installed = await registerGitHooks(hooks, targets.git)
      const unlisted = await cleanupUnlistedGitBindings(hooks, targets.git)
      await gitAi.reconcile(hooks, { refresh: true })
      if (unlisted.failures.length) {
        const message = unlisted.failures.join('；')
        store.recordError(`Git Hook 清理未完成：${message}`)
        throw new Error(message)
      }
      store.clearError()
      return { repositories: roots.length, installed, mode: 'teams' }
    })
  }

  const removeHooks = async (callPlugin: CallClientPlugin | undefined, repositoryPath?: string): Promise<{ removed: number }> => {
    startupHooksEnsurePending = false
    return await serializeHookTransaction(async () => {
      const hooks = requireHookChannel(callPlugin)
      hookTargetsCache.invalidate()
      const targets = await hookTargetsCache.read(hooks, { refresh: true })
      if (repositoryPath !== undefined) {
        let targetRoot = repositoryPath
        const directKey = normalizeRepositoryRoot(repositoryPath)
        const directMatch = targets.git.find(target => normalizeRepositoryRoot(String(target.repo)) === directKey)
        if (directMatch) {
          targetRoot = String(directMatch.repo)
        } else {
          try {
            const resolved = await resolveRepository(repositoryPath)
            if (resolved !== undefined) targetRoot = resolved.root
          } catch (error) {
            if (!(error instanceof RepositoryIdentityError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
        const targetKey = normalizeRepositoryRoot(targetRoot)
        const matching = targets.git.filter(target => normalizeRepositoryRoot(String(target.repo)) === targetKey)
        const remaining = targets.git.filter(target => normalizeRepositoryRoot(String(target.repo)) !== targetKey)
        let removed = await removeOwnedHooks(hooks, matching)
        const unlisted = await cleanupUnlistedGitBindings(hooks, remaining)
        removed += unlisted.removed
        const remainingRoots = [...new Set(remaining.map(target => String(target.repo)))]
        await declareGitRepositories(hooks, remainingRoots)
        await store.forgetRepository(targetRoot)
        hookTargetsCache.invalidate()
        if (unlisted.failures.length) throw new Error(unlisted.failures.join('；'))
        store.clearError()
        return { removed }
      }
      let removed = await removeOwnedHooks(hooks, targets.git)
      const unlisted = await cleanupUnlistedGitBindings(hooks, targets.git)
      removed += unlisted.removed
      if (gitAi.attributionEnabled() && targets.icode) {
        removed += await removeGitAiHooks(hooks, targets.icode)
      }
      await declareGitRepositories(hooks, [])
      hookTargetsCache.invalidate()
      if (unlisted.failures.length) throw new Error(unlisted.failures.join('；'))
      store.clearError()
      return { removed }
    })
  }

  if (config.lifecycle !== 'installation-validation' && backgroundCall !== undefined) {
    const timer = setTimeout(() => {
      if (stopping || !startupHooksEnsurePending || !gitAi.attributionEnabled()) return
      startupHooksEnsurePending = false
      void (async () => {
        try {
          const effective = await resolveContext(backgroundCall)
          if (stopping || !gitAi.attributionEnabled() || !effective.consentEnabled || !effective.repositories.length) return
          const result = await installHooks(backgroundCall)
          logger.info('code-attribution.hooks.ensured', { repositories: result.repositories, installed: result.installed })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          store.recordError(`Git Hook 启动收敛失败：${reason}`)
          logger.warn('code-attribution.hooks.ensure-failed', { reason })
        }
      })()
    }, STARTUP_HOOKS_ENSURE_DELAY_MS)
    timer.unref()
    ctx.effect(() => () => {
      stopping = true
      clearTimeout(timer)
    })
  }

  let repoUnknownCount = 0

  const handleGitCommitDelivery = async (gitCommit: GitCommitDelivery, callPlugin: CallClientPlugin | undefined) => {
    return await ctx.observe.run('code-attribution.client.hook.git-commit', {
      componentId: COMPONENT_ID,
      version,
      'hook.event': gitCommit.event,
    }, async operation => {
      if (!gitAi.attributionEnabled()) {
        operation.event('hook.git-commit.aborted', { reason: 'attribution-source-disabled' })
        operation.result({ outcome: 'git-commit-aborted', reason: 'attribution-source-disabled' })
        return { outcome: 'git-commit-aborted' as const, reason: 'attribution-source-disabled' }
      }
      const effective = await resolveContext(callPlugin)
      if (!effective.consentEnabled) {
        logger.warn('code-attribution.hook.git-commit.aborted', { reason: 'consent-disabled' })
        operation.event('hook.git-commit.aborted', { reason: 'consent-disabled' })
        operation.result({ outcome: 'git-commit-aborted', reason: 'consent-disabled' })
        return { outcome: 'git-commit-aborted' as const, reason: 'consent-disabled' }
      }
      const matched = gitCommit.registrationId !== undefined
        ? effective.repositories.filter(item => gitPostCommitRegistrationId(item.root) === gitCommit.registrationId)
        : gitCommit.target !== undefined
          ? effective.repositories.filter(item => item.root === gitCommit.target)
          : []
      if (!matched.length) {
        repoUnknownCount += 1
        const reason = gitCommit.registrationId === undefined && gitCommit.target === undefined
          ? 'missing-registration-id'
          : 'unregistered-repository'
        logger.warn('code-attribution.hook.git-commit.repo-unknown', { reason, count: repoUnknownCount })
        operation.event('hook.git-commit.repo-unknown', { count: repoUnknownCount })
        operation.result({ outcome: 'repo-unknown', count: repoUnknownCount })
        return { outcome: 'repo-unknown' as const, count: repoUnknownCount, reason }
      }
      if (!effective.sessionsRoot) {
        operation.event('hook.git-commit.aborted', { reason: 'sessions-root-unconfigured' })
        operation.result({ outcome: 'git-commit-aborted', reason: 'sessions-root-unconfigured' })
        return { outcome: 'git-commit-aborted' as const, reason: 'sessions-root-unconfigured' }
      }
      const noteFormat = store.config().authorNote
      const sweep = await sweepCommits({
        dataDir: config.dataDir,
        version,
        sessionsRoot: effective.sessionsRoot,
        repositories: matched.map(repository => ({ repository })),
        index: mutationIndex,
        logger,
        consent: () => effective.consentEnabled && gitAi.attributionEnabled(),
        ...(noteFormat === undefined ? {} : { authorNote: noteFormat }),
      })
      store.updateStats({ candidates: mutationIndex.stats().entryCount })
      const upload = await uploader.drainEvidence(callPlugin ?? backgroundCall, matched)
      operation.event('hook.git-commit.settled', {
        repositories: matched.length,
        records: sweep.records,
        matched: sweep.matched,
        notes: sweep.notes,
        uploaded: upload.uploaded,
      })
      operation.result({ outcome: 'git-commit-settled', repositories: matched.length, records: sweep.records, uploaded: upload.uploaded })
      return {
        outcome: 'git-commit-settled' as const,
        repositories: matched.length,
        records: sweep.records,
        matched: sweep.matched,
        notes: sweep.notes,
        uploaded: upload.uploaded,
        ...(upload.lastError === undefined ? {} : { uploadError: upload.lastError }),
      }
    })
  }

  const readStatus = async (callPlugin: CallClientPlugin | undefined, refresh: boolean): Promise<AttributionStatusProjection> => {
    const channel = callPlugin ?? backgroundCall
    const [authProbe, effective] = await Promise.all([
      probeAuth(channel, config.businessUrl),
      resolveContext(channel),
    ])
    if (refresh && channel && authProbe.state === 'ready') await transport.probe(channel)
    const localConfig = store.config()
    const localState = store.state()
    const indexProjection = effective.sessionsRoot === undefined
      ? undefined
      : await indexStatusProjection({ dataDir: config.dataDir, sessionsRoot: effective.sessionsRoot, index: mutationIndex })
    const rawStats = store.stats()
    const candidates = indexProjection?.entryCount ?? rawStats.candidates
    const adoption: AdoptionStatus = !effective.consentEnabled
      ? {
        state: 'disabled',
        detail: '采集授权未开启',
        candidates,
        matchedFiles: rawStats.matchedFiles,
        adoptedLines: rawStats.adoptedLines,
        unmatchedStagedFiles: rawStats.unmatchedStagedFiles,
        deferred: rawStats.deferred,
        ...(rawStats.lastMatchAt === undefined ? {} : { lastMatchAt: rawStats.lastMatchAt }),
      }
      : localConfig.attributionMode === 'git-ai'
        ? {
          state: 'disabled',
          detail: '已选择本机 Git AI',
          candidates,
          matchedFiles: rawStats.matchedFiles,
          adoptedLines: rawStats.adoptedLines,
          unmatchedStagedFiles: rawStats.unmatchedStagedFiles,
          deferred: rawStats.deferred,
          ...(rawStats.lastMatchAt === undefined ? {} : { lastMatchAt: rawStats.lastMatchAt }),
        }
        : effective.sessionsRoot === undefined
          ? {
            state: 'unavailable',
            detail: '尚未配置会话根目录',
            candidates,
            matchedFiles: rawStats.matchedFiles,
            adoptedLines: rawStats.adoptedLines,
            unmatchedStagedFiles: rawStats.unmatchedStagedFiles,
            deferred: rawStats.deferred,
            ...(rawStats.lastMatchAt === undefined ? {} : { lastMatchAt: rawStats.lastMatchAt }),
          }
          : {
            state: 'ready',
            candidates,
            matchedFiles: rawStats.matchedFiles,
            adoptedLines: rawStats.adoptedLines,
            unmatchedStagedFiles: rawStats.unmatchedStagedFiles,
            deferred: rawStats.deferred,
            ...(rawStats.lastMatchAt === undefined ? {} : { lastMatchAt: rawStats.lastMatchAt }),
          }
    return {
      auth: authProbe.state,
      server: authProbe.state === 'ready' ? transport.server() : 'unchecked',
      ...(authProbe.state === 'ready' && transport.serverCheckedAt() ? { serverCheckedAt: transport.serverCheckedAt() } : {}),
      storage: localState.storage,
      consentEnabled: effective.consentEnabled,
      attributionMode: localConfig.attributionMode,
      ...(localConfig.authorNote === undefined ? {} : { authorNote: localConfig.authorNote }),
      adoption,
      ...(indexProjection === undefined ? {} : { index: indexProjection }),
      repositories: effective.repositories.length,
      ...(localState.lastError === undefined ? {} : { lastError: localState.lastError }),
    }
  }

  const executeCommand = async (command: CodeAttributionCommand, callPlugin: CallClientPlugin | undefined): Promise<unknown> => {
    if (command.action.startsWith('attribution.') && (store.config().attributionMode ?? 'teams') === 'git-ai') {
      throw new Error('已选择本机 Git AI：iCode Teams 的代码归因功能已停用，归因请在本机 Git AI 中查看')
    }
    return await ctx.observe.run(operationOf(command), attributesOf(command, version), async operation => {
      switch (command.action) {
        case 'status': {
          const projection = await readStatus(callPlugin, command.refresh === true)
          operation.result({ outcome: 'status-read', auth: projection.auth, mode: projection.attributionMode })
          return projection
        }
        case 'config.get': {
          const current = store.config()
          operation.result({ outcome: 'config-read', mode: current.attributionMode })
          return current
        }
        case 'config.set': {
          const current = store.config()
          const mode = command.attributionMode ?? current.attributionMode
          let authorNote: AuthorNoteFormat | undefined = current.authorNote
          if (mode === 'git-ai') {
            if (command.authorNote !== undefined && command.authorNote !== null && command.authorNote !== 'off') {
              throw new Error('已选择本机 Git AI：iCode Teams 不再写入 git-note，请先切回 Teams 原生归因')
            }
          } else if (command.authorNote === 'off' || command.authorNote === null) {
            authorNote = undefined
          } else if (command.authorNote !== undefined) {
            authorNote = command.authorNote
          }
          const sessionsRoot = command.sessionsRoot === null
            ? undefined
            : command.sessionsRoot !== undefined
              ? command.sessionsRoot
              : current.sessionsRoot
          const icodeConfigRoot = command.icodeConfigRoot === null
            ? undefined
            : command.icodeConfigRoot !== undefined
              ? command.icodeConfigRoot
              : current.icodeConfigRoot
          const next: AttributionConfig = {
            attributionMode: mode,
            ...(authorNote === undefined ? {} : { authorNote }),
            ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
            ...(icodeConfigRoot === undefined ? {} : { icodeConfigRoot }),
          }
          const saved = await store.setConfig(next)
          let hookFailure: string | undefined
          const effectiveCall = callPlugin ?? (backgroundCall as CallClientPlugin | undefined)
          if (command.attributionMode !== undefined) {
            const effective = await resolveContext(effectiveCall)
            try {
              if (current.attributionMode === 'git-ai' && mode === 'teams' && effective.consentEnabled) {
                await gitAi.reconcile(effectiveCall, { refresh: true })
              }
              if (effective.consentEnabled) await installHooks(effectiveCall)
              else if (mode === 'teams') await removeHooks(effectiveCall)
              else await gitAi.reconcile(effectiveCall, { refresh: true })
            } catch (error) {
              hookFailure = error instanceof Error ? error.message : String(error)
              store.recordError(`Git Hook 收敛失败：${hookFailure}`)
            }
          } else if (mode === 'teams' && effectiveCall && (command.authorNote !== undefined || command.sessionsRoot !== undefined)) {
            const effective = await resolveContext(effectiveCall)
            if (effective.consentEnabled && effective.repositories.length > 0) {
              try {
                await installHooks(effectiveCall)
              } catch (error) {
                const reason = error instanceof Error ? error.message : String(error)
                store.recordError(`Git Hook 收敛失败：${reason}`)
                logger.warn('code-attribution.hooks.ensure-failed', { reason })
              }
            }
          }
          operation.event('config.updated', {
            attributionMode: saved.attributionMode,
            authorNote: saved.authorNote ?? 'off',
          })
          if (hookFailure !== undefined) throw new Error('归因来源已保存，但 Hook 收敛失败：' + hookFailure)
          let gitAiUninstall: GitAiUninstallResult | undefined
          if (command.uninstallGitAi) {
            try {
              await gitAi.uninstall()
              gitAiUninstall = { removed: true }
              operation.event('gitAi.uninstalled', { removed: true })
            } catch (error) {
              gitAiUninstall = { removed: false, detail: error instanceof Error ? error.message : String(error) }
              operation.event('gitAi.uninstalled', { removed: false })
            }
          }
          operation.result({
            outcome: 'config-updated',
            mode: saved.attributionMode,
            ...(gitAiUninstall === undefined ? {} : { gitAiUninstalled: gitAiUninstall.removed }),
          })
          const result: AttributionConfigResult = {
            config: saved,
            ...(gitAiUninstall === undefined ? {} : { gitAiUninstall }),
          }
          return result
        }
        case 'gitAi.inspect': {
          const inspection = await gitAi.inspect(callPlugin, { refresh: command.refresh === true })
          operation.result({ outcome: `git-ai-${inspection.state}`, hooks: inspection.hooks.state })
          return inspection
        }
        case 'gitAi.install': {
          const result = await gitAi.install(callPlugin)
          operation.event('gitAi.installed', { installed: result.installed, hooks: result.inspection.hooks.state })
          operation.result({ outcome: result.installed ? 'git-ai-installed' : 'git-ai-install-failed', hooks: result.inspection.hooks.state })
          return result
        }
        case 'gitAi.hooks.install': {
          const result = await gitAi.installHooks(callPlugin)
          operation.event('gitAi.hooks', { changed: result.changed, state: result.inspection.hooks.state })
          operation.result({ outcome: 'git-ai-hooks-installed', changed: result.changed })
          return result
        }
        case 'gitAi.hooks.remove': {
          const result = await gitAi.removeHooks(callPlugin)
          operation.event('gitAi.hooks', { changed: -result.changed, state: result.inspection.hooks.state })
          operation.result({ outcome: 'git-ai-hooks-removed', changed: result.changed })
          return result
        }
        case 'hooks.inspect': {
          const channel = callPlugin ?? (backgroundCall as CallClientPlugin | undefined)
          const effective = await resolveContext(channel)
          const inspection = await inspectGitHooks(channel, {
            mode: store.config().attributionMode,
            consentEnabled: effective.consentEnabled,
            knownRoots: effective.repositories.slice(0, MAX_HOOK_REPOSITORIES).map(item => item.root),
            ...(channel === undefined ? {} : { loadTargets: () => hookTargetsCache.read(channel, { refresh: command.refresh === true }) }),
          })
          operation.result({ outcome: `hooks-${inspection.state}`, entries: inspection.entries.length, repositories: inspection.repositories.length })
          return inspection
        }
        case 'hooks.install': {
          const result = await installHooks(callPlugin, command.repository)
          operation.result({ outcome: 'hooks-installed', repositories: result.repositories, installed: result.installed })
          return result
        }
        case 'hooks.remove': {
          const result = await removeHooks(callPlugin, command.repository)
          operation.result({ outcome: 'hooks-removed', removed: result.removed })
          return result
        }
        case 'hooks.executions': {
          const result = await readHookExecutions(requireHookChannel(callPlugin), command.limit)
          operation.result({ outcome: 'hooks-executions', executions: result.executions.length, total: result.total })
          return result
        }
        case 'report.adoptions': {
          const page = await transport.adoptions(callPlugin, {
            ...(command.repositoryIdentity === undefined ? {} : { repositoryIdentity: command.repositoryIdentity }),
            ...(command.commitSha === undefined ? {} : { commitSha: command.commitSha }),
            ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId }),
          }, command.pageCursor, command.limit ?? 50)
          operation.result({ outcome: 'adoptions-read', items: page.items.length, pageCursorPresent: page.nextCursor !== undefined })
          return page
        }
        case 'attribution.stats': {
          const page = await transport.attributionStats(callPlugin, command.from, command.to)
          operation.result({ outcome: 'attribution-stats', items: page.items.length })
          return page
        }
        case 'attribution.list': {
          const result = await attribution.list(callPlugin, {
            ...(command.repositoryKey === undefined ? {} : { repositoryKey: command.repositoryKey }),
            ...(command.verdict === undefined ? {} : { verdict: command.verdict }),
            ...(command.source === undefined ? {} : { source: command.source }),
            ...(command.from === undefined ? {} : { from: command.from }),
            ...(command.to === undefined ? {} : { to: command.to }),
            ...(command.pageCursor === undefined ? {} : { pageCursor: command.pageCursor }),
            ...(command.limit === undefined ? {} : { limit: command.limit }),
          })
          operation.result({ outcome: 'attribution-list', items: result.items.length, pageCursorPresent: result.nextCursor !== undefined })
          return result
        }
        case 'attribution.get': {
          const result = await attribution.detail(callPlugin, command.repositoryKey, command.number)
          operation.result({ outcome: 'attribution-detail', verdict: result.run.verdict, files: result.files.length })
          return result
        }
        case 'attribution.refresh': {
          const result = await attribution.refresh(callPlugin, {
            ...(command.repositoryKey === undefined ? {} : { repositoryKey: command.repositoryKey }),
            ...(command.verdict === undefined ? {} : { verdict: command.verdict }),
            ...(command.source === undefined ? {} : { source: command.source }),
            ...(command.from === undefined ? {} : { from: command.from }),
            ...(command.to === undefined ? {} : { to: command.to }),
            ...(command.limit === undefined ? {} : { limit: command.limit }),
            ...(command.budgetMs === undefined ? {} : { budgetMs: command.budgetMs }),
            ...(command.windowDays === undefined ? {} : { windowDays: command.windowDays }),
          })
          operation.event('attribution.refreshed', { examined: result.sweep.examined, computed: result.sweep.computed, remaining: result.sweep.remaining })
          operation.result({ outcome: 'attribution-refreshed', items: result.items.length, remaining: result.sweep.remaining })
          return result
        }
        case 'attribution.diff': {
          const page = await attribution.diff(callPlugin, {
            repositoryKey: command.repositoryKey,
            number: command.number,
            path: command.path,
            mode: command.mode,
            ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
            ...(command.maxBytes === undefined ? {} : { maxBytes: command.maxBytes }),
          })
          operation.event('attribution.diff.served', { lines: page.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0), eof: page.eof })
          operation.result({ outcome: 'diff-served', eof: page.eof, claims: page.claims.length })
          return page
        }
        case 'attribution.locate': {
          const result = await attribution.locate(callPlugin, command.url)
          operation.result({ outcome: 'attribution-located', verdict: result.run.verdict, eligible: result.precondition.eligible })
          return result
        }
        case 'attribution.commit': {
          const effective = await resolveContext(callPlugin)
          if (!effective.consentEnabled) {
            throw new Error('采集授权未开启：attribution.commit 与采集共用同一道授权门，请先开启授权')
          }
          if (!effective.sessionsRoot) {
            throw new Error('会话根目录未配置：请先配置 sessionsRoot')
          }
          const repository = await resolveRepository(command.repository)
          if (!repository) throw new Error(`不是 git 仓库：${command.repository}`)
          await store.rememberRepositories([repository], MAX_HOOK_REPOSITORIES)
          const noteFormat = store.config().authorNote
          const settled = await settleCommitBySha({
            dataDir: config.dataDir,
            version,
            repository,
            sha: command.sha,
            sessionsRoot: effective.sessionsRoot,
            index: mutationIndex,
            logger,
            consent: () => effective.consentEnabled && gitAi.attributionEnabled(),
            ...(noteFormat === undefined ? {} : { authorNote: noteFormat }),
          })
          store.updateStats({ candidates: mutationIndex.stats().entryCount })
          const upload = await uploader.drainEvidence(callPlugin ?? backgroundCall, [repository])
          const adoptedLines = settled.items.reduce((sum, item) => sum + item.adoptedLines, 0)
          operation.event('attribution.commit.settled', {
            outcome: settled.outcome,
            items: settled.items.length,
            adoptedLines,
            uploaded: upload.uploaded,
          })
          operation.result({ outcome: settled.outcome, items: settled.items.length, uploaded: upload.uploaded })
          return {
            outcome: settled.outcome,
            repository: repository.identity,
            sha: command.sha,
            items: settled.items.length,
            adoptedLines,
            uploaded: upload.uploaded,
            ...(upload.lastError === undefined ? {} : { uploadError: upload.lastError }),
          }
        }
        case 'attribution.associate': {
          const result = await attribution.associate(callPlugin, {
            url: command.url,
            budgetMs: command.budgetMs ?? DEFAULT_FLUSH_BUDGET_MS,
            ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
          })
          operation.event('attribution.associated', { outcome: result.outcome })
          operation.result({ outcome: result.outcome })
          return result
        }
        case 'attribution.calibrate': {
          const result = await attribution.calibrate(callPlugin, {
            limit: command.limit ?? 20,
            budgetMs: command.budgetMs ?? MAX_FLUSH_BUDGET_MS,
          })
          operation.result({ outcome: result.outcome, samples: result.samples, state: result.state })
          return result
        }
      }
    })
  }

  let settingsWork: Promise<unknown> = Promise.resolve()
  const serializedCommand = (command: CodeAttributionCommand, callPlugin: CallClientPlugin | undefined): Promise<unknown> => {
    if (command.action !== 'config.set' && !command.action.startsWith('gitAi.') && !command.action.startsWith('hooks.')) {
      return executeCommand(command, callPlugin)
    }
    const run = () => executeCommand(command, callPlugin)
    settingsWork = settingsWork.then(run, run)
    return settingsWork
  }

  const uiOperations = new UiOperations()
  const cliOperations = createCodeAttributionCliOperationCache()

  const dispatch = async (input: unknown, callPlugin?: CallClientPlugin, _caller?: ClientPluginCaller): Promise<unknown> => {
    const gitCommit = readGitCommitDelivery(input)
    if (gitCommit) return await handleGitCommitDelivery(gitCommit, callPlugin)
    const command = checkedCommand(input)
    return await serializedCommand(command, callPlugin)
  }

  logger.info('code-attribution.client.initialized', {
    storage: store.state().storage,
    mode: store.config().attributionMode,
  })

  ctx.provide(COMPONENT_ID, {
    version,
    health() {
      return true
    },
    async call(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller, context?: ClientPluginRequestContext) {
      if (input && typeof input === 'object' && 'action' in input) {
        if (input.action === 'ui.result' && 'id' in input && typeof input.id === 'string') {
          const receiptIdentity = uiOperations.identityFor(input.id)
          const requestIdentity = JSON.stringify(context?.expectedIdentity)
          if (receiptIdentity === undefined) return uiOperations.read(input.id, requestIdentity)
          if (receiptIdentity !== requestIdentity) throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          if (!callPlugin) throw new Error('无法核对页面请求身份')
          const current = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
          return uiOperations.read(input.id, JSON.stringify(current))
        }
        if (input.action === 'ui.submit' && 'command' in input) {
          const taskCall = (backgroundCall ?? callPlugin) as CallClientPlugin | undefined
          if (!taskCall) throw new Error('页面任务需要宿主后台调用通道')
          const raw = input.command
          if (!raw || typeof raw !== 'object' || !('action' in raw)) throw new Error('无效的页面命令')
          const command = checkedCommand(raw)
          const identity = JSON.stringify(context?.expectedIdentity)
          if ('expectedIdentity' in raw && JSON.stringify(checkedClientRequestIdentity(raw.expectedIdentity)) !== identity) {
            throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          }
          return uiOperations.submit(() => dispatch(command, taskCall, caller), identity)
        }
      }
      if (isCodeAttributionCliInput(input)) {
        return executeCodeAttributionCli(input, {
          call: request => dispatch(request, callPlugin, caller),
          operations: cliOperations,
        })
      }
      return dispatch(input, callPlugin, caller)
    },
  })
}
