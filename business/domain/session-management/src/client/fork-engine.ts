// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, resolveUserCliCommand, type CallClientPlugin, type ClientPluginConfig, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ContextPackagePlan, ContextPackageReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type {
  ProjectSessionForkMode,
  SessionStorageContext,
  SharedSnapshotRef,
  historyExcerpt,
} from '@icode-teams/internal-session-ui/session-sharing'
import { SessionMaterializer } from './materialize.js'
import { ProjectSessionRecords, projectRecordHash, type ProjectRecordKind } from './project-records.js'
import {
  ACTIVE_FORK_CACHE_LIMIT,
  FORK_WATCH_INTERVAL_MS,
  FORK_WATCH_MAX_POLLS,
  TRANSIENT_IMPORT_STAGES,
  assertLoadedNativeEvidence,
  canonical,
  resolveContextPackageStage,
  validateNativeImportBase,
} from './fork-helpers.js'

export type ForkStep = 'prepare' | 'get' | 'load' | 'open'
export type ForkStage = 'materializing' | SessionImportReceipt['stage']

export interface FixedForkContract {
  input: {
    sessionId: string
    owner: SessionOwner
    configuration: { role: string; model: string }
    textVersion?: string
  }
  context?: SessionStorageContext
  contributorId: string
  originTitle?: string
  forkMode?: ProjectSessionForkMode
  textOnly?: boolean
  snapshot: SharedSnapshotRef | { streamId: string; sourceRevision: number; snapshotId: string }
}

export interface ForkReceiptBase {
  requestId: string
  stage: ForkStage
  historyLoaded: boolean
  forkMode?: ProjectSessionForkMode
  cliCommand?: string
  diagnostic?: string
  handoff?: { message: string; instructions?: string }
  native?: SessionImportReceipt['native']
  nativeImport?: SessionImportReceipt
  derivation?: unknown
}

export interface ForkExecutionAdapter<TFixed extends FixedForkContract, TReceipt extends ForkReceiptBase> {
  scopeKey: string
  failureBucket: ProjectRecordKind
  completionBucket: ProjectRecordKind
  materializePrefix: string
  records: ProjectSessionRecords
  authorize(fixed: TFixed): Promise<void>
  receiptIdentity(fixed: TFixed): Record<string, unknown>
  buildContextPlan(requestId: string, fixed: TFixed, excerpt: ReturnType<typeof historyExcerpt>): ContextPackagePlan
  preserveCompletion(updated: TReceipt, previous: TReceipt): TReceipt
  canCompleteContext(fixed: TFixed, result: TReceipt): boolean
  completeContextFork(requestId: string, fixed: TFixed, result: TReceipt, step: ForkStep): Promise<TReceipt>
  completeNativeFork(requestId: string, fixed: TFixed, result: TReceipt, native: SessionImportReceipt, invokedLoad: boolean): Promise<TReceipt>
}

export function buildForkContextManifest(
  requestId: string,
  fixed: FixedForkContract,
  excerpt: ReturnType<typeof historyExcerpt>,
  kind: 'project-session-fork' | 'personal-session-fork',
  extra?: Record<string, unknown>,
): ContextPackagePlan['manifest'] {
  return {
    contractVersion: 1,
    packageId: requestId,
    version: excerpt.textVersion,
    continuedFrom: {
      streamId: fixed.snapshot.streamId,
      sourceRevision: fixed.snapshot.sourceRevision,
      checkpoint: excerpt.textVersion,
    },
    inlineContext: {
      version: excerpt.textVersion,
      value: {
        kind,
        ...(extra ?? {}),
        ...excerpt,
        streamId: fixed.snapshot.streamId,
        ...(fixed.originTitle ? { title: fixed.originTitle } : {}),
      },
    },
    materials: [],
  }
}

function receiptCommon<TFixed extends FixedForkContract>(
  requestId: string,
  fixed: TFixed,
  identityFields: Record<string, unknown>,
): Record<string, unknown> {
  return {
    requestId,
    ...identityFields,
    ...(fixed.textOnly
      ? { sourceText: { sessionId: fixed.input.sessionId, version: fixed.input.textVersion! } }
      : { sourceSnapshot: fixed.snapshot }),
    owner: fixed.input.owner,
    configuration: fixed.input.configuration,
  }
}

function buildFailedReceipt<TFixed extends FixedForkContract, TReceipt extends ForkReceiptBase>(
  requestId: string,
  fixed: TFixed,
  identityFields: Record<string, unknown>,
  diagnostic: string,
): TReceipt {
  return {
    ...receiptCommon(requestId, fixed, identityFields),
    ...(fixed.forkMode ? { forkMode: fixed.forkMode } : {}),
    stage: 'failed',
    historyLoaded: false,
    diagnostic,
  } as unknown as TReceipt
}

function buildContextReceipt<TFixed extends FixedForkContract, TReceipt extends ForkReceiptBase>(
  requestId: string,
  fixed: TFixed,
  identityFields: Record<string, unknown>,
  contextReceipt?: ContextPackageReceipt,
  cliCommand?: string,
): TReceipt {
  const { stage, historyLoaded } = resolveContextPackageStage(contextReceipt)
  return {
    ...receiptCommon(requestId, fixed, identityFields),
    forkMode: 'context-package',
    ...(cliCommand ? { cliCommand } : {}),
    stage,
    historyLoaded,
    ...(contextReceipt?.native ? { native: contextReceipt.native } : {}),
    ...(contextReceipt?.handoff ? { handoff: contextReceipt.handoff } : {}),
    ...(contextReceipt?.diagnostic ? { diagnostic: contextReceipt.diagnostic } : {}),
  } as unknown as TReceipt
}

function buildNativeReceipt<TFixed extends FixedForkContract, TReceipt extends ForkReceiptBase>(
  requestId: string,
  fixed: TFixed,
  identityFields: Record<string, unknown>,
  directoryRoot: string,
  native?: SessionImportReceipt,
): TReceipt {
  const result = {
    ...receiptCommon(requestId, fixed, identityFields),
    forkMode: fixed.forkMode ?? 'native-import',
    stage: 'materializing' as ForkStage,
    historyLoaded: false,
  } as unknown as TReceipt
  if (!native) return result
  result.stage = native.stage
  result.native = native.native
  result.nativeImport = native
  if (assertLoadedNativeEvidence(native, directoryRoot)) result.historyLoaded = true
  return result
}

interface ActiveForkState<TFixed extends FixedForkContract, TReceipt extends ForkReceiptBase> {
  identity: ClientRequestIdentity
  fixed: TFixed
  directoryRoot: string
  authority: { subject: string; serviceBinding: string }
  receipt: TReceipt
  polling: boolean
  pollError?: unknown
  identityFields: Record<string, unknown>
  preserveCompletion(updated: TReceipt, previous: TReceipt): TReceipt
}

export class SessionForkEngine<TFixed extends FixedForkContract, TReceipt extends ForkReceiptBase> {
  private readonly activeForks = new Map<string, ActiveForkState<TFixed, TReceipt>>()
  private readonly completingForks = new Map<string, Promise<TReceipt>>()

  constructor(
    private readonly config: Pick<ClientPluginConfig, 'dependencies' | 'launcher'>,
    private readonly materializer: SessionMaterializer,
  ) {}

  private forkKey(identity: ClientRequestIdentity, scopeKey: string, requestId: string): string {
    return JSON.stringify([identity.subject, identity.serviceBindingId, scopeKey, requestId])
  }

  private rememberFork(key: string, state: ActiveForkState<TFixed, TReceipt>): void {
    this.activeForks.delete(key)
    this.activeForks.set(key, state)
    if (this.activeForks.size > ACTIVE_FORK_CACHE_LIMIT) {
      for (const [oldKey, oldState] of this.activeForks) {
        if (!oldState.polling && oldKey !== key) {
          this.activeForks.delete(oldKey)
          if (this.activeForks.size <= ACTIVE_FORK_CACHE_LIMIT) break
        }
      }
    }
  }

  private watchForkImport(key: string, state: ActiveForkState<TFixed, TReceipt>): void {
    const bgCall = this.config.dependencies?.call
    if (!bgCall || state.polling || !TRANSIENT_IMPORT_STAGES.has(state.receipt.stage)) return
    state.polling = true
    state.pollError = undefined
    void (async () => {
      try {
        for (let attempt = 0; attempt < FORK_WATCH_MAX_POLLS; attempt++) {
          await new Promise(resolve => setTimeout(resolve, FORK_WATCH_INTERVAL_MS))
          if (this.activeForks.get(key) !== state) return
          const current = checkedClientRequestIdentity(await bgCall('account-access', { action: 'request-identity' }))
          if (canonical(current) !== canonical(state.identity)) return
          const native = await bgCall('agent-management', {
            action: 'session.import.get',
            requestId: state.receipt.requestId,
            expectedAuthority: state.authority,
          }) as SessionImportReceipt | undefined
          if (this.activeForks.get(key) !== state) return
          if (!native || state.fixed.textOnly) continue
          validateNativeImportBase(native, state.receipt.requestId, {
            owner: state.fixed.input.owner,
            configuration: state.fixed.input.configuration,
            snapshot: state.fixed.snapshot as SharedSnapshotRef,
            contributorId: state.fixed.contributorId,
          }, state.authority, state.directoryRoot)
          const updated = buildNativeReceipt<TFixed, TReceipt>(
            state.receipt.requestId,
            state.fixed,
            state.identityFields,
            state.directoryRoot,
            native,
          )
          state.receipt = state.preserveCompletion(updated, state.receipt)
          if (!TRANSIENT_IMPORT_STAGES.has(state.receipt.stage)) return
        }
      } catch (error) {
        if (this.activeForks.get(key) === state) state.pollError = error
      } finally {
        state.polling = false
      }
    })()
  }

  async tryCachedGet(
    identity: ClientRequestIdentity,
    scopeKey: string,
    requestId: string,
    validate: (fixed: TFixed) => Promise<void>,
  ): Promise<TReceipt | undefined> {
    if (!this.config.dependencies?.call) return undefined
    const key = this.forkKey(identity, scopeKey, requestId)
    const tracked = this.activeForks.get(key)
    if (!tracked || canonical(tracked.identity) !== canonical(identity)) return undefined
    if (tracked.pollError !== undefined) {
      tracked.pollError = undefined
      return undefined
    }
    if (tracked.polling || !TRANSIENT_IMPORT_STAGES.has(tracked.receipt.stage)) {
      await validate(tracked.fixed)
      return structuredClone(tracked.receipt)
    }
    return undefined
  }

  async execute(input: {
    step: ForkStep
    requestId: string
    identity: ClientRequestIdentity
    authority: { subject: string; serviceBinding: string }
    fixed: TFixed
    directoryRoot: string
    excerpt?: ReturnType<typeof historyExcerpt>
    peer: CallClientPlugin
    adapter: ForkExecutionAdapter<TFixed, TReceipt>
  }): Promise<TReceipt> {
    const { step, requestId, identity, authority, fixed, directoryRoot, excerpt, peer, adapter } = input
    const forkKey = this.forkKey(identity, adapter.scopeKey, requestId)
    const identityFields = adapter.receiptIdentity(fixed)
    const makeState = (receipt: TReceipt): ActiveForkState<TFixed, TReceipt> => ({
      identity,
      fixed,
      directoryRoot,
      authority,
      receipt,
      polling: false,
      identityFields,
      preserveCompletion: adapter.preserveCompletion,
    })

    const mode: ProjectSessionForkMode = fixed.forkMode ?? 'native-import'
    if (mode === 'context-package') {
      let contextReceipt: ContextPackageReceipt | undefined
      if (step === 'prepare') {
        try {
          if (!fixed.textOnly || !excerpt) throw new Error('A fixed conversation version is required')
          const plan = adapter.buildContextPlan(requestId, fixed, excerpt)
          contextReceipt = await peer('agent-management', {
            action: 'context.prepare',
            requestId,
            expectedAuthority: authority,
            plan,
          }) as ContextPackageReceipt
          await adapter.records.remove(adapter.failureBucket, requestId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const failed = buildFailedReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, message)
          await adapter.records.put(adapter.failureBucket, requestId, { message, failedAt: new Date().toISOString() })
          this.rememberFork(forkKey, makeState(failed))
          throw error
        }
      } else if (step === 'load') {
        contextReceipt = await peer('agent-management', {
          action: 'context.load',
          requestId,
          expectedAuthority: authority,
        }) as ContextPackageReceipt
      } else {
        contextReceipt = await peer('agent-management', {
          action: 'context.get',
          requestId,
          expectedAuthority: authority,
        }) as ContextPackageReceipt | undefined
        if (!contextReceipt) {
          const failure = await adapter.records.get<{ message: string; failedAt: string }>(adapter.failureBucket, requestId)
          if (failure) {
            if (step === 'get') return buildFailedReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, failure.message)
            throw new Error(failure.message)
          }
          return buildContextReceipt<TFixed, TReceipt>(
            requestId,
            fixed,
            identityFields,
            undefined,
            resolveUserCliCommand(this.config.launcher, process.env, process.platform),
          )
        }
        if (
          step === 'open'
          && contextReceipt.native
          && contextReceipt.start === 'started'
          && (contextReceipt.context === 'loaded' || contextReceipt.context === 'inherited')
        ) {
          contextReceipt = await peer('agent-management', {
            action: 'context.get',
            requestId,
            expectedAuthority: authority,
            review: true,
          }) as ContextPackageReceipt
        }
      }

      const result = buildContextReceipt<TFixed, TReceipt>(
        requestId,
        fixed,
        identityFields,
        contextReceipt,
        resolveUserCliCommand(this.config.launcher, process.env, process.platform),
      )
      if (!adapter.canCompleteContext(fixed, result)) {
        this.rememberFork(forkKey, makeState(result))
        return result
      }
      const existingInflight = this.completingForks.get(forkKey)
      if (existingInflight) return await existingInflight
      const completeFork = (async (): Promise<TReceipt> => {
        const fullReceipt = await adapter.completeContextFork(requestId, fixed, result, step)
        this.rememberFork(forkKey, makeState(fullReceipt))
        return fullReceipt
      })()
      this.completingForks.set(forkKey, completeFork)
      try {
        return await completeFork
      } finally {
        if (this.completingForks.get(forkKey) === completeFork) this.completingForks.delete(forkKey)
      }
    }

    if (fixed.textOnly) throw new Error('Invalid native request')
    let native: SessionImportReceipt | undefined
    let invokedLoad = false
    if (step === 'prepare') {
      try {
        if (!fixed.context) throw new Error('Fixed snapshot storage context is required')
        const materialized = await this.materializer.prepare({
          action: 'shared-session.materialize',
          requestId: adapter.materializePrefix + projectRecordHash(requestId),
          snapshotRef: fixed.snapshot as SharedSnapshotRef,
          context: fixed.context,
          expectedIdentity: identity,
        }, peer)
        if (materialized.state !== 'ready') {
          await adapter.records.remove(adapter.failureBucket, requestId)
          const pending = buildNativeReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, directoryRoot)
          this.rememberFork(forkKey, makeState(pending))
          return pending
        }
        await adapter.authorize(fixed)
        native = await peer('agent-management', {
          action: 'session.import.prepare',
          requestId,
          expectedAuthority: authority,
          owner: fixed.input.owner,
          plan: {
            snapshot: materialized.snapshot,
            source: materialized.source,
            mapping: [{ sourceRoot: materialized.source.cwd, targetRoot: directoryRoot }],
            configuration: fixed.input.configuration,
          },
        }) as SessionImportReceipt
        await adapter.records.remove(adapter.failureBucket, requestId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const failed = buildFailedReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, message)
        await adapter.records.put(adapter.failureBucket, requestId, { message, failedAt: new Date().toISOString() })
        this.rememberFork(forkKey, makeState(failed))
        throw error
      }
    } else {
      native = await peer('agent-management', {
        action: 'session.import.get',
        requestId,
        expectedAuthority: authority,
      }) as SessionImportReceipt | undefined
      if (!native) {
        const failure = await adapter.records.get<{ message: string; failedAt: string }>(adapter.failureBucket, requestId)
        if (failure) {
          if (step === 'get') {
            const failed = buildFailedReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, failure.message)
            this.rememberFork(forkKey, makeState(failed))
            return failed
          }
          throw new Error(failure.message)
        }
        return buildNativeReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, directoryRoot)
      }
      if (step === 'load' && ['prepared', 'failed'].includes(native.stage)) {
        invokedLoad = true
        native = await peer('agent-management', {
          action: 'session.import.load',
          requestId,
          expectedAuthority: authority,
        }) as SessionImportReceipt
      }
      if (step === 'open' && ['loaded', 'open-unknown', 'opened'].includes(native.stage)) {
        native = await peer('agent-management', {
          action: 'session.import.open',
          requestId,
          expectedAuthority: authority,
        }) as SessionImportReceipt
      }
    }

    validateNativeImportBase(native, requestId, {
      owner: fixed.input.owner,
      configuration: fixed.input.configuration,
      snapshot: fixed.snapshot as SharedSnapshotRef,
      contributorId: fixed.contributorId,
    }, authority, directoryRoot)
    const result = buildNativeReceipt<TFixed, TReceipt>(requestId, fixed, identityFields, directoryRoot, native)
    if (!result.historyLoaded) {
      const state = makeState(result)
      this.rememberFork(forkKey, state)
      this.watchForkImport(forkKey, state)
      return result
    }
    const existingCompletion = await adapter.records.get<Partial<TReceipt>>(adapter.completionBucket, requestId)
    if (existingCompletion) {
      const fullReceipt = { ...result, ...existingCompletion } as TReceipt
      const state = makeState(fullReceipt)
      this.rememberFork(forkKey, state)
      this.watchForkImport(forkKey, state)
      return fullReceipt
    }
    if (step === 'get') {
      const state = makeState(result)
      this.rememberFork(forkKey, state)
      this.watchForkImport(forkKey, state)
      return result
    }
    const fullReceipt = await adapter.completeNativeFork(requestId, fixed, result, native, invokedLoad)
    const state = makeState(fullReceipt)
    this.rememberFork(forkKey, state)
    this.watchForkImport(forkKey, state)
    return fullReceipt
  }
}
