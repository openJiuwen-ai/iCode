// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createFilePreview } from './file-preview/service.js'
import { createPathPicker } from './path-picker/service.js'
import { failureMessage } from './contracts/browser-observation.js'
import type { SlotContribution } from './contracts/slot-contribution.js'
import type { UiBundle } from './contracts/ui-bundle.js'
import { createPluginContext, rollbackWithCleanup, runCleanupSteps, type PluginContextHandle } from '../../../shared/plugin-contracts/plugin-context.js'

import type { BrowserObservation } from './contracts/browser-observation.js'
import { isSupportedUiApi, declaresUiContributions, supportsUiFilePreview, supportsUiState, type UiMount, type UiRegionRequest, type UiRegionTab } from './contracts/ui.js'

import { validateUiExtensions, type UiExtensionsDeclaration } from './contracts/ui-state.js'
import { orderUiStateBundles, uiStateRuntime, type UiStateLease } from './ui-state-runtime.js'
import { resolveRegionTabs, visibleContribution, type OwnedSlot } from './page-registry.js'
import { uiNavigation } from './ui-navigation.js'
import { documentPalette } from './appearance.js'
import type { UiPaletteId } from './contracts/theme-palettes.js'
import { validateUiContribution } from './contracts/ui-contributions.js'
import { acquireEditor, hasDirtyEditors, retireEditors } from './edit-state.js'
import { clientNotifications, releaseClientNotifications } from './notifications.js'

export type { UiBundle } from './contracts/ui-bundle.js'

export type { OwnedSlot } from './page-registry.js'

const instances = new WeakMap<OwnedSlot, number>()
let nextInstance = 0
const failures = new Map<string, string>()
const failureListeners = new Set<(message: string) => void>()
export function subscribeUiFailures(listener: (message: string) => void) { failureListeners.add(listener); return () => { failureListeners.delete(listener) } }
export function reportUiCleanupFailure(item: OwnedSlot, error: unknown) {
  const message = `${item.bundleId}/${item.id} 清理失败：${failureMessage(error)}`
  failures.set(item.bundleId, message)
  for (const listener of failureListeners) listener(message)
}
export function uiBundleFailures() { return new Map(failures) }
const activeUi = new Map<string, { version: string, module: string, observation: Pick<BrowserObservation, 'observeBrowserOperation'>, bundle: UiBundle, runtime: PluginContextHandle, slots: OwnedSlot[], state?: UiStateLease, mount?: UiMount }>()

function copyUiBundle(bundle: UiBundle): UiBundle {
  return { ...bundle, ...(bundle.uiExtensions ? { uiExtensions: structuredClone(bundle.uiExtensions) } : {}), ...(Array.isArray(bundle.contributions) ? { contributions: bundle.contributions.map(item => item && typeof item === 'object'
    ? { ...item, ...(item.when && typeof item.when === 'object' && !Array.isArray(item.when) ? { when: { ...item.when } } : {}) } : item) } : {}) }
}
export function currentUiBundles(): UiBundle[] { return [...activeUi.values()].map(value => copyUiBundle(value.bundle)) }

function declarationKey(value: SlotContribution) {
  return JSON.stringify(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key,
    key === 'when' ? Object.entries(item).filter(([, condition]) => condition !== undefined).sort(([a], [b]) => a.localeCompare(b)) : item,
  ]))
}

function extensionsKey(value: UiExtensionsDeclaration | undefined) {
  if (!value) return undefined
  const refs = (items: typeof value.consumes) => items.map(({ id, version, optional }) => ({ id, version, ...(optional ? { optional } : {}) })).sort((a, b) => a.id.localeCompare(b.id))
  return JSON.stringify({ provides: refs(value.provides), consumes: refs(value.consumes), ...(value.navigation ? { navigation: { state: value.navigation.state, contextKeys: [...value.navigation.contextKeys].sort() } } : {}) })
}

function declaredContributions(bundle: UiBundle): Map<string, SlotContribution> {
  if (!declaresUiContributions(bundle.uiApi) || !Array.isArray(bundle.contributions)) throw new Error(`${bundle.id} UI API 5 requires manifest contributions`)
  const declarations = new Map<string, SlotContribution>()
  for (const item of bundle.contributions) {
    validateUiContribution(item, bundle.uiApi)
    if (declarations.has(item.id)) throw new Error(`Duplicate UI contribution: ${item.id}`)
    declarations.set(item.id, item)
  }
  return declarations
}

export function currentUiSlots(): OwnedSlot[] {
  return [...activeUi.values()].flatMap(bundle => bundle.slots)
}

const UI_BUNDLE_IMPORT_CONCURRENCY = 3

function declaresStartupContribution(bundle: UiBundle): boolean {
  return Array.isArray(bundle.contributions)
    && bundle.contributions.some(item => item !== null && typeof item === 'object' && item.slot === 'startup')
}

const regionListeners = new Set<() => void>()
let syncQueue: Promise<unknown> = Promise.resolve()
export function syncUiBundles(bundles: UiBundle[], deferReplacement: (bundleId: string) => boolean = hasDirtyEditors, observation: Pick<BrowserObservation, 'observeBrowserOperation'>): Promise<OwnedSlot[]> {
  const requested = bundles.map(copyUiBundle)
  const task = syncQueue.then(() => performSync(requested, deferReplacement, observation))
  syncQueue = task.then(() => undefined, () => undefined)
  return task
}
async function performSync(bundles: UiBundle[], deferReplacement: (bundleId: string) => boolean, observation: Pick<BrowserObservation, 'observeBrowserOperation'>): Promise<OwnedSlot[]> {
  return observation.observeBrowserOperation('ui.bundles.sync', { requested: bundles.length }, async operation => {
    const errors: string[] = []
    for (const id of failures.keys()) if (!bundles.some(bundle => bundle.id === id)) failures.delete(id)
    for (const [id, loaded] of activeUi) {
      if (bundles.some(bundle => bundle.id === id)) continue
      if (deferReplacement(id)) continue
      retireEditors(id)
      releaseClientNotifications(`plugin:${id}`)
      failures.delete(id)
      activeUi.delete(id)
      try { await runCleanupSteps([() => loaded.state?.dispose(), () => loaded.runtime.dispose()], `${id} cleanup failed`) }
      catch (cause) {
        const message = `${id}: 清理失败：${failureMessage(cause)}`
        failures.set(id, message)
        for (const listener of failureListeners) listener(message)
        errors.push(message)
      }
    }
    const reject = (bundle: UiBundle, cause: unknown) => {
      const message = failureMessage(cause)
      failures.set(bundle.id, message); errors.push(`${bundle.id}: ${message}`)
      if (supportsUiState(bundle.uiApi) && !deferReplacement(bundle.id)) activeUi.get(bundle.id)?.state?.dispose()
    }
    const admitted = bundles.filter(bundle => { try { validateUiExtensions(bundle.id, bundle.uiApi, bundle.uiExtensions); return true } catch (cause) { reject(bundle, cause); return false } })
    const prioritized = [
      ...admitted.filter(declaresStartupContribution),
      ...admitted.filter(bundle => !declaresStartupContribution(bundle)),
    ]
    const ordered = orderUiStateBundles(prioritized, reject)
    const loadBundle = (module: string) => Promise.allSettled([import(/* @vite-ignore */ module)]).then(([result]) => result)
    const imports = new Map<UiBundle, ReturnType<typeof loadBundle>>()
    const queue: Array<{ module: string; resolve: (result: Awaited<ReturnType<typeof loadBundle>>) => void }> = []
    for (const bundle of ordered) {
      const existing = activeUi.get(bundle.id)
      if (existing && existing.module === bundle.module && existing.observation === observation) continue
      let resolve!: (result: Awaited<ReturnType<typeof loadBundle>>) => void
      const promise = new Promise<Awaited<ReturnType<typeof loadBundle>>>(done => { resolve = done })
      imports.set(bundle, promise)
      queue.push({ module: bundle.module, resolve })
    }
    let nextTask = 0
    const workerCount = Math.min(UI_BUNDLE_IMPORT_CONCURRENCY, queue.length)
    for (let worker = 0; worker < workerCount; worker++) {
      void (async () => {
        while (nextTask < queue.length) {
          const item = queue[nextTask++]!
          item.resolve(await loadBundle(item.module))
        }
      })()
    }
    for (const bundle of ordered) {
      let state: UiStateLease | undefined
      try {
      const current = activeUi.get(bundle.id)
      if (current?.module === bundle.module && current.observation === observation && !current.state?.disposed) {
        if (extensionsKey(current.bundle.uiExtensions) !== extensionsKey(bundle.uiExtensions)) throw new Error(`${bundle.id} UI extensions changed without a new module`)
        if (current.version !== bundle.version) throw new Error(`${bundle.id} UI version mismatch`)
        if (declaresUiContributions(current.bundle.uiApi) || declaresUiContributions(bundle.uiApi)) {
          const previous = declaredContributions(current.bundle), next = declaredContributions(bundle)
          if (previous.size !== next.size || [...previous].some(([id, item]) => !next.has(id) || declarationKey(item) !== declarationKey(next.get(id)!))) throw new Error(`${bundle.id} UI declarations changed without a new module`)
        }
        current.state?.refresh()
        failures.delete(bundle.id)
        continue
      }
      if (current && deferReplacement(bundle.id)) continue
      const slots: OwnedSlot[] = []
      const loaded = await (imports.get(bundle) ?? loadBundle(bundle.module))
      if (loaded.status === 'rejected') {
        const rawMessage = loaded.reason instanceof Error ? loaded.reason.message : String(loaded.reason)
        if (/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(rawMessage)) {
          throw new Error('扩展前端模块加载失败', { cause: loaded.reason })
        }
        throw loaded.reason
      }
      const module = loaded.value
      if (module.version !== bundle.version) throw new Error(`${bundle.id} UI version mismatch`)
      if (!isSupportedUiApi(module.uiApi)) throw new Error(`${bundle.id} UI API is not supported`)
      if (bundle.uiApi !== undefined && bundle.uiApi !== module.uiApi) throw new Error(`${bundle.id} UI API mismatch`)
      validateUiExtensions(bundle.id, module.uiApi, module.uiExtensions)
      if (extensionsKey(module.uiExtensions) !== extensionsKey(bundle.uiExtensions)) throw new Error(`${bundle.id} UI extensions differ from manifest`)
      if (supportsUiState(module.uiApi)) {
        if (typeof (observation as BrowserObservation).tracedJson !== 'function') throw new Error('UI API 8 requires browser observation transport')
        state = uiStateRuntime.prepare(bundle.id, module.uiApi, bundle.uiExtensions!)
      }
      const declarations = declaresUiContributions(module.uiApi) ? declaredContributions(bundle) : undefined
      if (current && deferReplacement(bundle.id)) continue
      const runtime = createPluginContext()
      if (state) {
        const lease = state
        runtime.ctx.effect(() => () => lease.dispose(), 'ui-state-lease')
      }
      const config = {
        ...(state ? { state: state.access, navigate: uiNavigation, signal: state.controller.signal, observation, provide: state.provide.bind(state), onRefresh: state.onRefresh.bind(state), navigation: state.navigation.bind(state) } : {}),
        register(value: SlotContribution) {
          validateUiContribution(value, module.uiApi)
          if (value.href !== undefined) throw new Error('Native UI pages use registered routes, not href')
          if (slots.some(slot => slot.id === value.id)) throw new Error(`Duplicate UI contribution: ${value.id}`)
          if (declarations && (!declarations.has(value.id) || declarationKey(declarations.get(value.id)!) !== declarationKey(value))) throw new Error(`UI contribution differs from manifest: ${value.id}`)
          const contribution = { ...value, ...(value.when ? { when: { ...value.when } } : {}), bundleId: bundle.id }
          instances.set(contribution, ++nextInstance)
          slots.push(contribution)
          return () => {
            const index = slots.indexOf(contribution)
            if (index >= 0) slots.splice(index, 1)
          }
        },
      }
      try {
        await runtime.scope.collectResult(module.default(runtime.ctx, config), bundle.id)
        if (declarations && (declarations.size !== slots.length || slots.some(slot => !declarations.has(slot.id)))) throw new Error(`${bundle.id} UI did not register every manifest contribution`)
        if (slots.length && typeof module.mount !== 'function') throw new Error('UI contributions require a mount implementation')
      } catch (error) {
        await rollbackWithCleanup(error, [() => state?.dispose(), () => runtime.dispose()], `${bundle.id} startup and cleanup failed`)
      }
      if (current && deferReplacement(bundle.id)) {
        await runCleanupSteps([() => state?.dispose(), () => runtime.dispose()], `${bundle.id} deferred cleanup failed`)
        continue
      }
      retireEditors(bundle.id)
      if (current) releaseClientNotifications(`plugin:${bundle.id}`)
      const previous = activeUi.get(bundle.id)
      try { if (state) uiStateRuntime.activate(state) }
      catch (error) {
        await rollbackWithCleanup(error, [() => state?.dispose(), () => runtime.dispose()], `${bundle.id} activation and cleanup failed`)
      }
      activeUi.set(bundle.id, { version: bundle.version, module: bundle.module, observation, bundle, runtime, slots, state, mount: typeof module.mount === 'function' ? module.mount : undefined })
      failures.delete(bundle.id)
      if (previous) {
        try { await runCleanupSteps([() => previous.state?.dispose(), () => previous.runtime.dispose()], `${bundle.id} replacement cleanup failed`) }
        catch (cause) {
          const message = `${bundle.id}: 清理失败：${failureMessage(cause)}`
          failures.set(bundle.id, message)
          for (const listener of failureListeners) listener(message)
          errors.push(message)
        }
      }
      } catch (cause) {
        state?.dispose()
        const previous = activeUi.get(bundle.id)
        if (supportsUiState(bundle.uiApi) && previous && (previous.module !== bundle.module || previous.observation !== observation)) previous.state?.dispose()
        const message = failureMessage(cause)
        failures.set(bundle.id, message)
        errors.push(`${bundle.id}: ${message}`)
      }
    }
    for (const notify of regionListeners) notify()
    if (errors.length) throw new Error(errors.join('; '))
    const slots = currentUiSlots()
    operation.event('ui.bundles.synced', { requested: bundles.length, active: activeUi.size, slots: slots.length })
    return slots
  })
}

export function UnavailablePluginPage({ removed }: { removed: boolean }) {
  return <div role="status"><p>{removed ? '该功能已被新版移除。' : '该插件未提供页面，或已停用。'}</p><a href="#extensions?tab=mine">返回 Teams 扩展</a></div>
}

export function mountContribution(item: OwnedSlot, container: HTMLElement, context: Parameters<UiMount>[1], ancestors: readonly OwnedSlot[] = []) {
  const loaded = activeUi.get(item.bundleId)
  if (!loaded?.mount) throw new Error('插件未提供可挂载界面。')
  const notifications = clientNotifications().scope(`plugin:${item.bundleId}`, () => !context.signal.aborted && activeUi.get(item.bundleId) === loaded)
  const appearance = {
    mode: (): 'light' | 'dark' => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
    palette: (): UiPaletteId => documentPalette(),
    subscribe(listener: () => void) {
      const observer = new MutationObserver(listener)
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] })
      return () => observer.disconnect()
    },
  }
  const cleanups = new Set<() => void>()
  const pageInput = (value: Parameters<UiMount>[1]) => ({ device: value.device, ...(value.remoteEndpoint ? { remoteEndpoint: { id: value.remoteEndpoint.id, name: value.remoteEndpoint.name } } : {}), preview: value.preview, teamId: value.teamId, projectId: value.projectId, tab: value.tab, objectId: value.objectId, route: value.route })
  function mountRegion(child: OwnedSlot, target: HTMLElement, request: UiRegionRequest) {
    if (context.signal.aborted || !isCurrentUiContribution(item) || !isCurrentUiContribution(child)) throw new Error('Region owner is no longer active')
    let currentRequest = request
    let inputSnapshot = Object.freeze({ context: structuredClone(pageInput(request.context as Parameters<UiMount>[1])), input: structuredClone(request.input) })
    const regionScope = inputSnapshot.context, regionTarget = request.target
    const inputListeners = new Set<() => void>()
    const inputs = { read: () => inputSnapshot, subscribe(listener: () => void) { inputListeners.add(listener); return () => { inputListeners.delete(listener) } } }
    if (child === item || ancestors.includes(child) || context.signal.aborted) throw new Error('Recursive UI region')
    const abort = new AbortController()
    const editor = acquireEditor(child.bundleId, contributionInstance(child), () => { target.inert = true; dispose(); target.textContent = '此区域的插件已更新或停用，请重新打开页面。'; target.inert = false })
    let cleanup: void | (() => void)
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true; abort.abort(); context.signal.removeEventListener('abort', dispose)
      try { cleanup?.() } catch (error) { reportUiCleanupFailure(child, error) }
      finally { inputListeners.clear(); editor.release(); target.replaceChildren(); cleanups.delete(dispose) }
    }
    cleanups.add(dispose)
    context.signal.addEventListener('abort', dispose, { once: true })
    try {
      cleanup = mountContribution(child, target, { ...request.context, observation: context.observation, ...(child.routeLifecycle === 'retained' ? { inputs } : {}),
        contributionId: child.id, regionInput: structuredClone(request.input), signal: abort.signal,
        setDirty: editor.setDirty, reportError: context.reportError,
        emitIntent(intent) {
          if (!abort.signal.aborted && isCurrentUiContribution(item) && isCurrentUiContribution(child)) currentRequest.onIntent?.(structuredClone(intent))
        },
      }, [...ancestors, item])
    } catch (error) { dispose(); throw error }
    return Object.assign(dispose, child.routeLifecycle === 'retained' ? { update(next: typeof request) {
      if (disposed || abort.signal.aborted || !isCurrentUiContribution(item) || !isCurrentUiContribution(child)) throw new Error('Region owner is no longer active')
      if (next.target !== regionTarget || next.context.remoteEndpoint?.id !== regionScope.remoteEndpoint?.id || ['device', 'preview', 'teamId', 'projectId'].some(key => next.context[key as keyof typeof next.context] !== regionScope[key as keyof typeof regionScope])) throw new Error('Retained region scope changed; remount is required')
      currentRequest = next
      inputSnapshot = Object.freeze({ context: structuredClone(pageInput(next.context as Parameters<UiMount>[1])), input: structuredClone(next.input) })
      for (const listener of inputListeners) listener()
    } } : {})
  }
  const hasRegion = (target: string): boolean => {
    if (context.signal.aborted || !isCurrentUiContribution(item)) return false
    return currentUiSlots().some(slot => slot.slot === 'region' && slot.target === target && visibleContribution(slot, context))
  }
  const subscribeRegions = (listener: () => void) => {
    if (context.signal.aborted || !isCurrentUiContribution(item)) return () => {}
    const notify = () => { if (!context.signal.aborted && isCurrentUiContribution(item)) listener() }
    const dispose = () => {
      regionListeners.delete(notify)
      cleanups.delete(dispose)
      context.signal.removeEventListener('abort', dispose)
    }
    regionListeners.add(notify)
    cleanups.add(dispose)
    context.signal.addEventListener('abort', dispose, { once: true })
    return dispose
  }
  const regions: NonNullable<typeof context.regions> = {
    mount(target, request) {
      if (context.signal.aborted || !isCurrentUiContribution(item)) throw new Error('Region owner is no longer active')
      const matches = currentUiSlots().filter(slot => slot.slot === 'region' && slot.target === request.target && visibleContribution(slot, request.context))
      if (matches.length !== 1) throw new Error(`Region ${request.target}: expected one provider, found ${matches.length}`)
      return mountRegion(matches[0], target, request)
    },
    has: hasRegion,
    observe(target) {
      return {
        read: () => hasRegion(target),
        subscribe: subscribeRegions,
      }
    },
    subscribe: subscribeRegions,
    tabs(target) {
      let providers: OwnedSlot[] = []
      let snapshot: readonly UiRegionTab[] = []
      return {
        read() {
          const tabs = context.signal.aborted || !isCurrentUiContribution(item) ? [] : resolveRegionTabs(currentUiSlots(), target, context)
          if (tabs.length !== providers.length || tabs.some(({ item: child }, i) => providers[i] !== child)) {
            providers = tabs.map(tab => tab.item)
            snapshot = tabs.map(({ key, title, bundleId, contributionId, order, item: child }) => ({
              key, title, bundleId, contributionId, ...(order !== undefined ? { order } : {}),
              mount: container => mountRegion(child, container, { target, context: { ...pageInput(context), tab: key, route: uiNavigation.current() } }),
            }))
          }
          return snapshot
        },
        subscribe: subscribeRegions,
      }
    },
  }
  try {
    const filePreview = supportsUiFilePreview(loaded.bundle.uiApi) ? createFilePreview(context, loaded.bundle.uiApi) : undefined
    const pathPicker = createPathPicker(context)
    const cleanup = loaded.mount(container, { ...context, notifications, regions, appearance, filePreview, pathPicker, ...(loaded.state ? { state: loaded.state.access, navigation: uiNavigation } : {}) })
    return () => { for (const dispose of [...cleanups]) dispose(); cleanup?.() }
  } catch (error) { for (const dispose of [...cleanups]) dispose(); throw error }
}

export function contributionInstance(item: OwnedSlot): string {
  const loaded = activeUi.get(item.bundleId)
  return JSON.stringify([item.bundleId, item.id, instances.get(item), loaded?.version, loaded?.module])
}

export function isCurrentUiContribution(item: OwnedSlot): boolean {
  return activeUi.get(item.bundleId)?.slots.includes(item) === true
}
