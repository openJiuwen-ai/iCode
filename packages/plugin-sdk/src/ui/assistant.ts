// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { UiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js'
import type { UiPluginConfig, UiStateOwner, UiStateRef } from '../../../../framework/client/ui/src/contracts/ui-state.js'
import type { AssistantObject, AssistantPage, AssistantPageAction } from '../../../../framework/client/ui/src/contracts/assistant.js'
import { accountIdentityState } from '../foundation/identity.js'

class AssistantPageChange {
  constructor(readonly commit: () => unknown) {}
}

const emptyDependencies: readonly UiStateRef<any, any>[] = []

export function createAssistantPagePublisher(ref: UiStateRef<AssistantPage | null, AssistantPageAction>) {
  type Handle = (action: AssistantPageAction, signal: AbortSignal) => unknown | Promise<unknown>
  let publication: { config: UiPluginConfig; owner: UiStateOwner<AssistantPage | null>; current?: { token: symbol; key?: string; handle?: Handle } } | undefined
  return {
    change: (commit: () => unknown) => new AssistantPageChange(commit),
    install(config: UiPluginConfig) {
      const lease: NonNullable<typeof publication> = { config, owner: config.provide(ref, async (action, signal) => {
        const current = lease.current
        if (!current?.handle || current.key !== action.objectKey) throw new Error('原页面处理对象已离开，请回到该对象继续')
        const result = await current.handle(action, signal)
        signal.throwIfAborted()
        if (lease.current !== current) throw new Error('原页面处理对象已变化，请核对原请求的处理结果')
        if (result instanceof AssistantPageChange) return result.commit()
        return result
      }) }
      publication = lease
      const invalidate = () => { lease.current = undefined; if (!config.signal.aborted) lease.owner.pending() }
      config.state.subscribe(accountIdentityState, invalidate)
      config.signal.addEventListener('abort', () => { if (publication === lease) publication = undefined }, { once: true })
    },
    usePage(context: UiMountContext, object: AssistantObject | null, handle?: Handle, dependencies: readonly UiStateRef<any, any>[] = emptyDependencies) {
      const serialized = JSON.stringify(object)
      const expected = JSON.stringify((context.regionInput as { requestIdentity?: unknown } | undefined)?.requestIdentity)
      const latestHandle = useRef(handle)
      useLayoutEffect(() => { latestHandle.current = handle }, [handle])
      const hash = context.route?.hash ?? context.navigation?.current()?.hash
      const subscribeDependencies = useCallback((listener: () => void) => {
        const state = context.state
        if (context.preview || !state) return () => {}
        const unsubs = [accountIdentityState, ...dependencies].map(dep => state.subscribe(dep, listener))
        return () => { for (const unsub of unsubs) unsub() }
      }, [context.preview, context.state, dependencies])
      const readDependencies = useCallback(() => {
        const state = context.state
        if (context.preview || !state) return 'preview'
        const revisions: number[] = []
        for (const dep of [accountIdentityState, ...dependencies]) {
          const snapshot = state.read(dep)
          if (snapshot.status !== 'ready') return 'waiting'
          revisions.push(snapshot.revision)
        }
        return revisions.join(':')
      }, [context.preview, context.state, dependencies])
      const dependencySignature = useSyncExternalStore(subscribeDependencies, readDependencies)
      useLayoutEffect(() => {
        const lease = publication
        if (context.preview || context.signal.aborted || !lease || context.state !== lease.config.state || lease.config.signal.aborted || !hash || dependencySignature === 'waiting') return
        const identity = lease.config.state.read(accountIdentityState)
        if (identity.status !== 'ready' || !identity.value.identity || expected !== JSON.stringify(identity.value.identity)) { lease.owner.pending(); return }
        const token = Symbol(ref.id)
        lease.current = { token, key: object?.key, handle: (action, signal) => {
          if (context.signal.aborted || !latestHandle.current) throw new Error('原处理对象已不可用')
          return latestHandle.current(action, AbortSignal.any([context.signal, signal]))
        } }
        lease.owner.publish({ identityRevision: identity.value.identityRevision, routeHash: hash, object: JSON.parse(serialized) as AssistantObject | null })
        return () => {
          if (publication === lease && lease.current?.token === token && !lease.config.signal.aborted) { lease.current = undefined; lease.owner.pending() }
        }
      }, [context.preview, context.signal, context.state, hash, serialized, expected, object?.key, dependencySignature])
    },
  }
}
