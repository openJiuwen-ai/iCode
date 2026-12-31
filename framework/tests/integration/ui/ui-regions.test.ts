// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  launchTestBrowser,
  waitForScrollEnd,
  selectAntdOption,
  openAntdSelectDropdown,
  closeAntdSelectDropdown,
  assertLocatorCount,
  assertLocatorAttribute,
  assertLocatorDisabled,
} from '../../../../engineering/testing/browser.js'
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { caseTest } from "../../../../engineering/testing/flow-test.js";
import { browserObservation } from "../../../../observability/telemetry/src/adapters/browser/telemetry.js";
import {
  currentUiSlots,
  mountContribution,
  syncUiBundles,
  type UiBundle,
} from "../../../client/ui/src/extension-runtime.js";
import { validateUiContribution } from "../../../client/ui/src/contracts/ui-contributions.js";
import {
  debugEditorStates,
  hasDirtyEditors,
} from "../../../client/ui/src/edit-state.js";
import type {
  ObservedUiMountContext,
  UiRegionRequest,
} from "../../../client/ui/src/contracts/ui.js";

caseTest('global tools require API 8 and keep business selection out of mount visibility', { category: 'unit', reason: 'The global mount must survive business navigation, while old hosts and route-specific contribution fields remain rejected.' }, () => {
  const item = { id: 'global', slot: 'global-tool' as const, title: 'Global tool' };
  assert.doesNotThrow(() => validateUiContribution(item, '8'));
  assert.throws(() => validateUiContribution(item, '7'), /API 8/);
  assert.throws(() => validateUiContribution({ ...item, when: { team: 'required' } }, '8'), /public state/);
  assert.throws(() => validateUiContribution({ ...item, hostPage: 'projects' }, '8'), /Unsupported UI contribution field/);
});

caseTest('optional UI providers remain explicit and invalidate prepared navigation when installed or replaced', { category: 'unit', reason: 'Exercises optional dependency admission, version mismatch and revision fencing in the actual state runtime; required dependencies keep their existing strict behavior.' }, async () => {
  const { UiStateRuntime, orderUiStateBundles } = await import('../../../client/ui/src/ui-state-runtime.js');
  const runtime = new UiStateRuntime(), source = { id: 'optional-source.value', version: 1 }, view = { id: 'optional-view.value', version: 1 };
  const declaration = { provides: [view], consumes: [{ ...source, optional: true as const }], navigation: { state: view.id, contextKeys: [] } };
  validateUiExtensions('optional-view', '8', declaration);
  assert.equal(orderUiStateBundles([{ id: 'optional-view', uiExtensions: declaration }]).length, 1);
  assert.throws(() => orderUiStateBundles([{ id: 'optional-view', uiExtensions: { ...declaration, consumes: [source] } }]), /Missing or incompatible/);
  assert.throws(() => validateUiExtensions('optional-view', '8', { ...declaration, consumes: [{ ...source, optional: false }] }), /Invalid/);
  const consumer = runtime.prepare('optional-view', declaration), owner = consumer.provide(view);
  owner.publish({ dependency: 'not-read' });
  consumer.navigation(view, { async prepare(_location, preparation) { const value = { dependency: preparation.snapshot(source).status }; return { value, commit() { owner.publish(value) } } }, context() { return {} } });
  runtime.activate(consumer);
  assert.equal(consumer.access.read(source).status, 'unavailable');
  const location = { path: 'unrelated', hash: '#unrelated', params: {} }, signal = new AbortController().signal;
  const first = await runtime.prepareNavigation(location, signal); first();
  assert.deepEqual(consumer.access.read(view), { status: 'ready', revision: runtime.read(view).revision, value: { dependency: 'unavailable' } });
  const stale = await runtime.prepareNavigation(location, signal);
  const provider = runtime.prepare('optional-source', { provides: [source], consumes: [] }); provider.provide(source).publish({ actual: true }); runtime.activate(provider);
  assert.throws(stale, /superseded/); assert.equal(consumer.access.read(source).status, 'ready');
  const incompatible = { ...source, version: 2 }, replacement = runtime.prepare('optional-source', { provides: [incompatible], consumes: [] }); replacement.provide(incompatible).publish({ actual: 'new-version' }); runtime.activate(replacement);
  assert.equal(consumer.access.read(source).status, 'unavailable');
  await assert.rejects(consumer.access.request(source, {}), /Missing or incompatible/);
  replacement.dispose(); consumer.dispose();
});

caseTest('retained regions update inputs under one lease and reject replaced or changed scopes', { category: 'unit', reason: 'Exercises the actual registry, region mount primitive and replacement cleanup without business transport.' }, async () => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem() { return null }, setItem() {} } });
  const root = await mkdtemp(join(tmpdir(), 'retained-regions-'));
  const globals = globalThis as typeof globalThis & { retainedContexts?: ObservedUiMountContext[] };
  globals.retainedContexts = [];
  const context = { observation: browserObservation, contributionId: 'parent', signal: new AbortController().signal, device: 'local' as const, preview: true, setDirty() {}, reportError(error: unknown) { throw error } };
  const target = () => ({ inert: false, replaceChildren() {} }) as unknown as HTMLElement;
  const bundle = async (id: string, region: boolean, version = '1'): Promise<UiBundle> => {
    const item = region ? { id, slot: 'region' as const, title: id, target: 'test.retained', routeLifecycle: 'retained' as const } : { id, slot: 'page' as const, title: id };
    const module = join(root, `${id}-${version}.mjs`);
    const api = region ? (version === '1' ? '11' : '12') : '8'
    await writeFile(module, `export const version=${JSON.stringify(version)}; export const uiApi='${api}'; export const uiExtensions={provides:[],consumes:[]}; export default function(ctx,config){config.register(${JSON.stringify(item)})}; export function mount(element,context){globalThis.retainedContexts.push(context);return ()=>{}}`);
    return { id, version, uiApi: api, contributions: [item], uiExtensions: { provides: [], consumes: [] }, module: pathToFileURL(module).href };
  };
  try {
    const parent = await bundle('retained-parent', false), child = await bundle('retained-child', true);
    await syncUiBundles([parent, child], undefined, browserObservation);
    const stop = mountContribution(currentUiSlots().find(item => item.bundleId === parent.id)!, target(), context)!;
    const parentContext = globals.retainedContexts![0];
    const initial: UiRegionRequest = { target: 'test.retained', context: { device: 'local', preview: true, projectId: 'p' }, input: { page: 'overview' } };
    const mounted = parentContext.regions!.mount(target(), initial), childContext = globals.retainedContexts![1];
    assert.equal(parentContext.filePreview, undefined)
    assert.equal(typeof childContext.filePreview?.open, 'function')
    assert.equal(childContext.filePreview?.openFiles, undefined)
    assert.ok(mounted.update); let changes = 0;
    childContext.inputs!.subscribe(() => { changes++ });
    mounted.update!({ ...initial, input: { page: 'tasks' } });
    assert.equal(changes, 1); assert.deepEqual(childContext.inputs!.read().input, { page: 'tasks' });
    assert.equal(globals.retainedContexts!.length, 2); assert.equal(childContext.signal.aborted, false);
    assert.throws(() => mounted.update!({ ...initial, context: { ...initial.context, projectId: 'other' } }), /scope changed/);
    await syncUiBundles([parent, await bundle('retained-child', true, '2')], undefined, browserObservation);
    assert.equal(childContext.signal.aborted, true);
    assert.throws(() => mounted.update!({ ...initial, input: { page: 'workspace' } }), /no longer active/);
    assert.equal(changes, 1)
    parentContext.regions!.mount(target(), initial)
    const upgraded = globals.retainedContexts!.at(-1)!
    assert.equal(typeof upgraded.filePreview?.open, 'function')
    assert.equal(typeof upgraded.filePreview?.openFiles, 'function')
    stop();
  } finally { await syncUiBundles([], undefined, browserObservation); delete globals.retainedContexts; if (storage) Object.defineProperty(globalThis, 'localStorage', storage); else Reflect.deleteProperty(globalThis, 'localStorage'); await rm(root, { recursive: true, force: true }) }
});

caseTest(
  "nested UI regions isolate ownership, reject ambiguity/cycles and retire child intents",
  {
    category: "unit",
    reason:
      "Runs the real contribution registry with synthetic presentation providers; no business or service calls.",
  },
  async () => {
    const previousStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem() {
          return null;
        },
        setItem() {},
      },
    });
    const root = await mkdtemp(join(tmpdir(), "teams-ui-regions-"));
    const values: unknown[] = [];
    const globals = globalThis as typeof globalThis & {
      regionContext?: ObservedUiMountContext;
      regionDisposed?: number;
    };
    const artifact = async (
      id: string,
      slot: "page" | "region",
      target?: string,
      version = "1",
    ): Promise<UiBundle> => {
      const item = { id, slot, title: id, ...(target ? { target } : {}) };
      const path = join(root, `${id}-${version}.mjs`);
      await writeFile(
        path,
        `export const version=${JSON.stringify(version)};export const uiApi='6';
      export default function(ctx,config){ctx.effect(()=>config.register(${JSON.stringify(item)}))}
      export function mount(container,context){globalThis.regionContext=context;return ()=>{globalThis.regionDisposed=(globalThis.regionDisposed||0)+1}}`,
      );
      return {
        id,
        version,
        uiApi: "6",
        contributions: [item],
        module: pathToFileURL(path).href,
      };
    };
    const target = () =>
      ({ inert: false, replaceChildren() {} }) as unknown as HTMLElement;
    const context = (signal: AbortSignal): ObservedUiMountContext => ({
      observation: browserObservation,
      signal,
      contributionId: "parent",
      preview: true,
      device: "local",
      setDirty() {},
      reportError(error) {
        throw error;
      },
    });
    try {
      assert.throws(
        () =>
          validateUiContribution(
            { id: "x", slot: "region", target: "unknown", title: "x" },
            "2",
          ),
        /API 6/,
      );
      assert.throws(
        () =>
          validateUiContribution(
            { id: "x", slot: "region", target: "", title: "x" },
            "6",
          ),
        /named target/,
      );
      const parent = await artifact("parent", "page"),
        child = await artifact("child", "region", "test.child");
      await syncUiBundles([parent, child], undefined, browserObservation);
      const abort = new AbortController(),
        parentSlot = currentUiSlots().find(
          (item) => item.bundleId === "parent",
        )!;
      const stop = mountContribution(
        parentSlot,
        target(),
        context(abort.signal),
      )!;
      const parentContext = globals.regionContext!;
      const request: UiRegionRequest = {
        target: "test.child",
        context: { device: "local", preview: true, projectId: "p1" },
        input: { title: "demo" },
        onIntent: (value) => values.push(value),
      };
      assert.throws(
        () =>
          parentContext.regions!.mount(target(), {
            ...request,
            target: "test.absent",
          }),
        /found 0/,
      );
      const dispose = parentContext.regions!.mount(target(), request),
        childContext = globals.regionContext!;
      assert.equal(childContext.projectId, "p1");
      childContext.setDirty(true);
      assert.equal(hasDirtyEditors("child"), true);
      childContext.emitIntent!({ type: "navigate" });
      assert.deepEqual(values, [{ type: "navigate" }]);
      assert.throws(
        () => childContext.regions!.mount(target(), request),
        /Recursive/,
      );
      const duplicate = await artifact("duplicate", "region", "test.child");
      await syncUiBundles(
        [parent, child, duplicate],
        undefined,
        browserObservation,
      );
      assert.throws(
        () => parentContext.regions!.mount(target(), request),
        /found 2/,
      );
      abort.abort();
      assert.equal(childContext.signal.aborted, true);
      assert.equal(hasDirtyEditors("child"), false);
      childContext.emitIntent!({ late: true });
      assert.equal(values.length, 1);
      dispose();
      stop();
      assert.equal(globals.regionDisposed, 2);
      assert.equal(debugEditorStates().length, 0);
      assert.throws(
        () => parentContext.regions!.mount(target(), request),
        /no longer active/,
      );
    } finally {
      await syncUiBundles([], () => false, browserObservation);
      delete globals.regionContext;
      delete globals.regionDisposed;
      await rm(root, { recursive: true, force: true });
      if (previousStorage)
        Object.defineProperty(globalThis, "localStorage", previousStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  },
);

import { UiStateRuntime, orderUiStateBundles } from '../../../client/ui/src/ui-state-runtime.js'
import { validateUiExtensions, readyUiState, type UiStateRef } from '../../../client/ui/src/contracts/ui-state.js'
import { UiNavigationController, navigationLocation } from '../../../client/ui/src/ui-navigation.js'

caseTest('typed UI contribution discovery grants only declared owner states and retires calls on replacement', { category: 'unit', reason: 'Runs the production registry with unrelated namespaces, incompatible versions, dynamic dependencies and an in-flight action; no business provider list or policy is encoded in the host.' }, async () => {
  const runtime = new UiStateRuntime(), point = { id: 'reader.extensions', version: 1 }, ref = { id: 'new-provider.context', version: 1 }, privateRef = { id: 'new-provider.private', version: 1 }
  const consumer = runtime.prepare('reader', { provides: [], consumes: [], discovers: [point] }); runtime.activate(consumer)
  const outsider = runtime.prepare('outsider', { provides: [], consumes: [] }); runtime.activate(outsider)
  assert.deepEqual(consumer.access.discover(point).entries, [])
  assert.throws(() => outsider.access.discover(point), /Undeclared/)
  let changes = 0, release: (() => void) | undefined
  const stop = consumer.access.subscribeContributions(point, () => changes++)
  const declaration = { provides: [ref, privateRef], consumes: [], contributes: [{ id: 'new-provider.extension', point, state: ref, data: { format: 1 } }] }
  assert.throws(() => runtime.prepare('forged', declaration), /namespace/)
  assert.throws(() => runtime.prepare('new-provider', { ...declaration, contributes: [{ ...declaration.contributes[0], state: { id: 'new-provider.not-declared', version: 1 } }] }), /owned state/)
  const provider = runtime.prepare('new-provider', declaration)
  provider.provide(ref, async (_, signal) => { await new Promise<void>(resolve => { release = resolve }); signal.throwIfAborted(); return 'late' }).publish({ value: 1 })
  provider.provide(privateRef).publish('private'); runtime.activate(provider)
  assert.equal(changes, 1)
  const first = consumer.access.discover(point).entries[0]
  assert.equal(first.providerId, 'new-provider'); assert.equal(first.status, 'ready')
  assert.equal(consumer.access.read(ref).status, 'ready')
  assert.throws(() => consumer.access.read(privateRef), /Undeclared/)
  assert.throws(() => outsider.access.read(ref), /Undeclared/)
  const pending = consumer.access.request(ref, {})
  const denied = assert.rejects(pending, /retired|superseded/)
  const replacement = runtime.prepare('new-provider', { ...declaration, contributes: [{ ...declaration.contributes[0], point: { ...point, version: 2 } }] })
  replacement.provide(ref).publish({ value: 2 }); replacement.provide(privateRef).publish('private'); runtime.activate(replacement)
  release!(); await denied
  assert.equal(consumer.access.discover(point).entries[0].status, 'incompatible')
  assert.notEqual(consumer.access.discover(point).entries[0].leaseId, first.leaseId)
  assert.throws(() => consumer.access.read(ref), /Undeclared/)
  replacement.dispose(); assert.deepEqual(consumer.access.discover(point).entries, [])
  stop(); consumer.dispose(); outsider.dispose()
})

caseTest('UI state leases isolate owners, invalidate dependencies atomically and reject late publications', { category: 'unit', reason: 'Exercises the generic state contract with synthetic namespaces; no account, team or project policy is encoded in the host.' }, async () => {
  const runtime = new UiStateRuntime()
  const parent: UiStateRef<{ id: string }, { type: 'read' }> = { id: 'source.selection', version: 1 }
  const child: UiStateRef<{ parent: string; id: string }> = { id: 'consumer.selection', version: 1 }
  const source = runtime.prepare('source', { provides: [parent], consumes: [] })
  const owner = source.provide(parent, () => 'owner result')
  owner.publish({ id: 'a' }); runtime.activate(source)
  const consumer = runtime.prepare('consumer', { provides: [child], consumes: [parent] })
  const downstream = consumer.provide(child)
  downstream.publish({ parent: 'a', id: 'one' }); runtime.activate(consumer)
  const late = downstream.begin()
  const observations: string[] = []
  runtime.subscribe(() => { const a = runtime.read(parent), b = runtime.read(child); if (a.status === 'ready' && b.status === 'ready') observations.push(`${a.value.id}/${b.value.parent}`) })
  owner.publish({ id: 'b' })
  assert.equal(runtime.read(child).status, 'pending')
  assert.equal(late.signal.aborted, true)
  assert.throws(() => late.publish({ parent: 'a', id: 'late' }), /superseded/)
  downstream.publish({ parent: 'b', id: 'two' })
  assert.deepEqual(observations, ['b/b'])
  assert.throws(() => consumer.provide(parent), /Undeclared/)
  assert.throws(() => source.access.read(child), /Undeclared/)
  assert.equal(await consumer.access.request(parent, { type: 'read' }), 'owner result')
  assert.throws(() => owner.publish(new Map() as never), /plain data/)
  const stagedRef = { id: 'staged.selection', version: 1 }, staged = runtime.prepare('staged', { provides: [stagedRef], consumes: [parent] })
  staged.provide(stagedRef).publish({ parent: 'b' }); owner.publish({ id: 'changed-before-activation' }); runtime.activate(staged)
  assert.equal(runtime.read(stagedRef).status, 'pending', 'staged publication cannot outlive the basis checked before fiber activation'); staged.dispose()
  assert.equal(runtime.read({ ...parent, version: 2 }).status, 'unavailable')
  source.dispose()
  assert.equal(runtime.read(child).status, 'pending')
  assert.throws(() => owner.publish({ id: 'retired' }), /no longer active/)
  assert.throws(() => downstream.publish({ parent: 'b', id: 'unsafe' }), /dependency is not ready/)
  const replacement = runtime.prepare('source', { provides: [parent], consumes: [] }), nextOwner = replacement.provide(parent)
  nextOwner.publish({ id: 'c' }); runtime.activate(replacement)
  const replaced = nextOwner.begin()
  const next = runtime.prepare('source', { provides: [parent], consumes: [] }); next.provide(parent).publish({ id: 'd' }); runtime.activate(next)
  assert.equal(replaced.signal.aborted, true)
  assert.equal(readyUiState(consumer.access, parent).id, 'd')
  assert.throws(() => validateUiExtensions('consumer', '8', { provides: [parent], consumes: [] }), /namespace/)
  assert.throws(() => validateUiExtensions('consumer', '7', { provides: [], consumes: [] }), /API 8/)
  assert.throws(() => orderUiStateBundles([{ id: 'consumer', uiExtensions: { provides: [child], consumes: [{ ...parent, version: 2 }] } }, { id: 'source', uiExtensions: { provides: [parent], consumes: [] } }]), /incompatible/)
  assert.throws(() => orderUiStateBundles([{ id: 'consumer', uiExtensions: { provides: [child], consumes: [parent] } }, { id: 'source', uiExtensions: { provides: [parent], consumes: [child] } }]), /Cyclic/)
  consumer.dispose(); next.dispose()
})

caseTest('upstream UI requests survive their derived consumers becoming ready during cold initialization', { category: 'unit', reason: 'A real state request publishes an upstream owner and its two-level derived chain; initializing that chain must not cancel the request which made it ready.' }, async () => {
  const runtime = new UiStateRuntime(), root = { id: 'source.current', version: 1 }, child = { id: 'derived.current', version: 1 }, leaf = { id: 'leaf.current', version: 1 }
  const source = runtime.prepare('source', { provides: [root], consumes: [] })
  let requestSignal: AbortSignal | undefined
  const rootOwner = source.provide(root, async (_, signal) => {
    requestSignal = signal
    rootOwner.publish('authoritative source')
    childOwner.publish('derived source')
    leafOwner.publish('derived leaf')
    await Promise.resolve()
    signal.throwIfAborted()
    return 'confirmed source'
  })
  runtime.activate(source)
  const derived = runtime.prepare('derived', { provides: [child], consumes: [root] }), childOwner = derived.provide(child); runtime.activate(derived)
  const downstream = runtime.prepare('leaf', { provides: [leaf], consumes: [child] }), leafOwner = downstream.provide(leaf); runtime.activate(downstream)
  const reader = runtime.prepare('reader', { provides: [], consumes: [root, child, leaf] }); runtime.activate(reader)
  try {
    assert.deepEqual([root, child, leaf].map(ref => runtime.read(ref).status), ['pending', 'pending', 'pending'])
    assert.equal(await reader.access.request(root, {}), 'confirmed source')
    assert.equal(requestSignal!.aborted, false)
    assert.deepEqual([root, child, leaf].map(ref => runtime.read(ref).status), ['ready', 'ready', 'ready'])
  } finally { reader.dispose(); downstream.dispose(); derived.dispose(); source.dispose() }
})

caseTest('upstream UI requests still reject late replies when an independent consumer scope changes', { category: 'unit', reason: 'The caller-only identity is independent of the requested owner; allowing derived-state initialization must retain that scope fence even when the target has no dependencies.' }, async () => {
  const runtime = new UiStateRuntime(), root = { id: 'source.current', version: 1 }, child = { id: 'derived.current', version: 1 }, identity = { id: 'identity.current', version: 1 }
  const source = runtime.prepare('source', { provides: [root], consumes: [] })
  let complete: (() => void) | undefined, requestSignal: AbortSignal | undefined
  source.provide(root, async (_, signal) => { requestSignal = signal; await new Promise<void>(resolve => { complete = resolve }); return 'retired caller reply' }).publish('source'); runtime.activate(source)
  const derived = runtime.prepare('derived', { provides: [child], consumes: [root] }); derived.provide(child).publish('derived'); runtime.activate(derived)
  const principal = runtime.prepare('identity', { provides: [identity], consumes: [] }), actor = principal.provide(identity); actor.publish('alice'); runtime.activate(principal)
  const reader = runtime.prepare('reader', { provides: [], consumes: [root, child, identity] }); runtime.activate(reader)
  try {
    const pending = reader.access.request(root, {}), rejected = assert.rejects(pending, /superseded/)
    actor.publish('bob')
    assert.equal(requestSignal!.aborted, true)
    complete!(); await rejected
  } finally { reader.dispose(); principal.dispose(); derived.dispose(); source.dispose() }
})

caseTest('upstream UI requests retain derived-owner and independent ancestor fences', { category: 'unit', reason: 'Derived values may recompute; replacing their owner or changing their independent identity must still reject a delayed reply.' }, async () => {
  for (const change of ['identity', 'owner']) {
    const runtime = new UiStateRuntime(), root = { id: 'source.current', version: 1 }, child = { id: 'derived.current', version: 1 }, identity = { id: 'identity.current', version: 1 }
    const source = runtime.prepare('source', { provides: [root], consumes: [] })
    let complete: (() => void) | undefined, requestSignal: AbortSignal | undefined
    source.provide(root, async (_, signal) => { requestSignal = signal; await new Promise<void>(resolve => { complete = resolve }); return 'retired scope reply' }).publish('source'); runtime.activate(source)
    const principal = runtime.prepare('identity', { provides: [identity], consumes: [] }), actor = principal.provide(identity); actor.publish('alice'); runtime.activate(principal)
    const declaration = { provides: [child], consumes: [root, identity] }, derived = runtime.prepare('derived', declaration); derived.provide(child).publish('derived'); runtime.activate(derived)
    const reader = runtime.prepare('reader', { provides: [], consumes: [root, child] }); runtime.activate(reader)
    let replacement: ReturnType<UiStateRuntime['prepare']> | undefined
    try {
      const pending = reader.access.request(root, {}).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
      if (change === 'identity') actor.publish('bob')
      else { replacement = runtime.prepare('derived', declaration); replacement.provide(child).publish('replacement'); runtime.activate(replacement) }
      const aborted = requestSignal!.aborted
      complete!(); const result = await pending
      assert.equal(aborted, true, change)
      assert.match(String(result.error), /retired|superseded/, change)
      assert.equal(result.value, undefined, change)
    } finally { reader.dispose(); replacement?.dispose(); derived.dispose(); principal.dispose(); source.dispose() }
  }
})

caseTest('discovered UI requests abort when their declared identity dependency changes', { category: 'unit', reason: 'The production discovery lease fences a delayed provider response on an upstream revision change even while both plugin fibers remain installed.' }, async () => {
  const runtime = new UiStateRuntime(), principal = { id: 'identity.current', version: 1 }, context = { id: 'provider.current', version: 1 }, point = { id: 'reader.contexts', version: 1 }
  const identity = runtime.prepare('identity', { provides: [principal], consumes: [] }), actor = identity.provide(principal); actor.publish('alice'); runtime.activate(identity)
  const provider = runtime.prepare('provider', { provides: [context], consumes: [principal], contributes: [{ id: 'provider.context', point, state: context, data: {} }] })
  let complete: (() => void) | undefined, signal: AbortSignal | undefined
  provider.provide(context, async (_, current) => { signal = current; await new Promise<void>(resolve => { complete = resolve }); return 'alice private reply' }).publish('alice page'); runtime.activate(provider)
  const reader = runtime.prepare('reader', { provides: [], consumes: [principal], discovers: [point] }); runtime.activate(reader)
  const delayed = reader.access.request(context, {}), rejected = assert.rejects(delayed, /superseded/)
  actor.publish('bob'); assert.equal(signal!.aborted, true)
  complete!(); await rejected
  reader.dispose(); provider.dispose(); identity.dispose()
})

caseTest('initial navigation hydrates without departing an editor and cannot bypass later confirmation', {
  category: 'unit', reason: 'Exercises initial preparation racing with editing and subsequent navigation; initialization is single-use and superseded work cannot commit.',
}, async () => {
  let release!: () => void
  const prepared = new Promise<void>(resolve => { release = resolve })
  let confirmations = 0, dirty = false
  const committed: string[] = []
  const accepted: string[] = []
  const controller = new UiNavigationController(async location => {
    if (location.path === 'initial') await prepared
    return () => { committed.push(location.hash) }
  }, async () => { confirmations++; return !dirty }, location => { accepted.push(location.hash) })
  const initialization = controller.initialize('#initial')
  await assert.rejects(controller.initialize('#another'), /already started/)
  dirty = true
  release()
  assert.equal(await initialization, true)
  assert.equal(confirmations, 0, 'a draft created during initial preparation has no departing page')
  assert.equal(await controller.go('#another'), false)
  assert.equal(confirmations, 1, 'every subsequent navigation still asks for confirmation')
  assert.deepEqual(committed, ['#initial'])
  assert.deepEqual(accepted, ['#initial'])
  controller.dispose()

  let releaseLate!: () => void
  const pending = new Promise<void>(resolve => { releaseLate = resolve })
  const latest: string[] = []
  const interrupted = new UiNavigationController(async location => {
    if (location.path === 'initial') await pending
    return () => { latest.push(location.hash) }
  }, async () => true, () => {})
  const late = interrupted.initialize('#initial')
  assert.equal(await interrupted.go('#latest'), true)
  releaseLate()
  assert.equal(await late, false)
  assert.deepEqual(latest, ['#latest'])
  interrupted.dispose()
})

caseTest('generic navigation prepares without publication, cancels dirty exits and supersedes late requests', { category: 'unit', reason: 'Checks the actual transaction coordinator and plugin extension contract, including a newly registered destination with no selection-saving logic.' }, async () => {
  const runtime = new UiStateRuntime(), ref: UiStateRef<{ selected: string }> = { id: 'fixture.current', version: 1 }
  const lease = runtime.prepare('fixture', { provides: [ref], consumes: [], navigation: { state: ref.id, contextKeys: ['selected'] } })
  const owner = lease.provide(ref); let selected = 'original'
  owner.publish({ selected })
  let release: (() => void) | undefined
  lease.navigation(ref, { async prepare(location) {
    const value = { selected: location.params.pick ?? selected }
    if (value.selected === 'slow') await new Promise<void>(resolve => { release = resolve })
    return { value, commit() { selected = value.selected; owner.publish(value) } }
  }, context: value => value })
  runtime.activate(lease)
  let allow = false, accepted = ''
  const controller = new UiNavigationController(runtime.prepareNavigation.bind(runtime), async () => allow, location => { accepted = location.hash })
  const prepared = await runtime.prepareNavigation(navigationLocation('#any?pick=candidate'), new AbortController().signal)
  assert.equal(readyUiState(lease.access, ref).selected, 'original')
  assert.equal(await controller.go('#account?pick=cancelled'), false)
  assert.equal(readyUiState(lease.access, ref).selected, 'original')
  allow = true
  assert.equal(await controller.go('#new-plugin-page'), true)
  assert.deepEqual(runtime.context(), { selected: 'original' })
  const slow = controller.go('#new-plugin-page?pick=slow')
  await Promise.resolve()
  assert.equal(await controller.go('#settings?pick=latest'), true)
  release!(); assert.equal(await slow, false)
  assert.equal(accepted, '#settings?pick=latest')
  assert.equal(readyUiState(lease.access, ref).selected, 'latest')
  assert.throws(prepared, /superseded/)
  controller.dispose(); lease.dispose()
})

import { uiStateRuntime } from '../../../client/ui/src/ui-state-runtime.js'
caseTest('API 8 manifests bind fiber state ownership and retain selection on an unrelated bare page', { category: 'unit', reason: 'Loads real Cordis UI bundles, verifies declaration admission and lifecycle revocation, and navigates to a page with no selection code.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-state-fibers-'))
  const ref: UiStateRef<{ selected: string }> = { id: 'fiber-owner.current', version: 1 }
  const declaration = { provides: [ref], consumes: [], navigation: { state: ref.id, contextKeys: ['selected'] } }
  const globals = globalThis as typeof globalThis & { stateFiberOwner?: import('../../../client/ui/src/contracts/ui-state.js').UiStateOwner<{ selected: string }> }
  const bundle = async (version: string): Promise<UiBundle> => {
    const path = join(root, `owner-${version}.mjs`)
    await writeFile(path, `export const version=${JSON.stringify(version)},uiApi='8',uiExtensions=${JSON.stringify({ consumes: [], navigation: declaration.navigation, provides: [ref] })};
      export default function(ctx,config){const ref=${JSON.stringify(ref)};const owner=config.provide(ref);globalThis.stateFiberOwner=owner;owner.publish({selected:'${version}'});config.navigation(ref,{async prepare(){const value=config.state.read(ref).value;return {value,commit(){owner.publish(value)}}},context(value){return value}})}`)
    return { id: 'fiber-owner', version, module: pathToFileURL(path).href, uiApi: '8', contributions: [], uiExtensions: declaration }
  }
  const pagePath = join(root, 'new-page.mjs'), page = { id: 'new', slot: 'page', title: 'Unrelated page' }
  await writeFile(pagePath, `export const version='1',uiApi='2';export function mount(){};export default function(ctx,config){config.register(${JSON.stringify(page)})}`)
  const unrelated: UiBundle = { id: 'unrelated', version: '1', module: pathToFileURL(pagePath).href }
  try {
    await syncUiBundles([await bundle('1'), unrelated], undefined, browserObservation)
    const old = globals.stateFiberOwner!
    const controller = new UiNavigationController(uiStateRuntime.prepareNavigation.bind(uiStateRuntime), async () => true, () => {})
    assert.equal(await controller.go('#extension/unrelated/new'), true)
    assert.deepEqual(uiStateRuntime.context(), { selected: '1' })
    await syncUiBundles([await bundle('2'), unrelated], () => true, browserObservation)
    old.publish({ selected: '1' }); assert.deepEqual(uiStateRuntime.context(), { selected: '1' }, 'a deferred replacement preserves the active publishing lease')
    await syncUiBundles([await bundle('2'), unrelated], undefined, browserObservation)
    assert.throws(() => old.publish({ selected: 'late' }), /no longer active/)
    assert.deepEqual(uiStateRuntime.context(), { selected: '2' })
    const missing: UiBundle = { id: 'missing-consumer', version: '1', module: 'file:///unused-missing-consumer.mjs', uiApi: '8', contributions: [], uiExtensions: { provides: [], consumes: [{ id: 'absent.provider', version: 1 }] } }
    await assert.rejects(syncUiBundles([unrelated, await bundle('2'), missing], undefined, browserObservation), /Missing or incompatible/)
    assert.deepEqual(uiStateRuntime.context(), { selected: '2' }, 'a missing provider rejects its consumer without preventing healthy fibers')
    await syncUiBundles([unrelated], undefined, browserObservation)
    assert.equal(uiStateRuntime.read(ref).status, 'unavailable')
    assert.throws(() => globals.stateFiberOwner!.publish({ selected: 'removed' }), /no longer active/)
    controller.dispose()
  } finally { await syncUiBundles([], undefined, browserObservation); delete globals.stateFiberOwner; await rm(root, { recursive: true, force: true }) }
})

import { build } from 'esbuild'
import { createServer } from 'node:http'
import { once } from 'node:events'
caseTest('browser navigation unifies bare links history refresh dirty cancellation and superseded preparations', { category: 'unit', reason: 'Chromium exercises the production browser adapter and state runtime with a synthetic owner and pages that contain no selection-saving logic.', timeout: 30_000 }, async () => {
  const source = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {UiStateRuntime} from './framework/client/ui/src/ui-state-runtime.ts';
    import {installBrowserUiNavigation,uiNavigation} from './framework/client/ui/src/ui-navigation.ts';
    const runtime=new UiStateRuntime(),ref={id:'fixture.selection',version:1};
    const lease=runtime.prepare('fixture',{provides:[ref],consumes:[],navigation:{state:ref.id,contextKeys:['selected']}});
    const owner=lease.provide(ref);let selected=localStorage.getItem('fixture.selection')||'none';owner.publish({selected});
    lease.navigation(ref,{async prepare(location){const value={selected:location.params.pick??selected};if(value.selected==='slow')await new Promise(resolve=>window.release=resolve);return{value,commit(){selected=value.selected;localStorage.setItem('fixture.selection',selected);owner.publish(value)}}},context(value){return value}});runtime.activate(lease);
    window.allow=true;window.dirty=false;window.go=uiNavigation.go;window.errors=[];
    installBrowserUiNavigation({prepare:runtime.prepareNavigation.bind(runtime),confirm:async()=>!window.dirty||window.allow,dirty:()=>window.dirty,failed:error=>window.errors.push(String(error)),accept:location=>document.querySelector('output').textContent=JSON.stringify({path:location.path,selected:runtime.read(ref).value.selected})});
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm' })
  const server = createServer((request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(source.outputFiles[0].text); return }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<output></output><a href="#first?pick=a">First</a><a href="#second?pick=b">Second</a><a href="#account">Account</a><a href="#extension/new/page">New page</a><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const wait = (path: string, selected: string) => page.waitForFunction(([path, selected]) => {
    const text = document.querySelector('output')?.textContent
    return text && JSON.parse(text).path === path && JSON.parse(text).selected === selected
  }, [path, selected])
  try {
    await page.goto(`${origin}/#first?pick=a`); await wait('first', 'a')
    await page.getByRole('link', { name: 'Account', exact: true }).click(); await wait('account', 'a')
    await page.getByRole('link', { name: 'New page', exact: true }).click(); await wait('extension/new/page', 'a')
    await page.getByRole('link', { name: 'Second', exact: true }).click(); await wait('second', 'b')
    await page.evaluate(() => { (window as any).dirty = true; (window as any).allow = false; location.hash = '#cancelled?pick=bad' })
    await page.waitForFunction(() => location.hash === '#second?pick=b')
    await wait('second', 'b')
    await page.goBack(); await page.waitForFunction(() => location.hash === '#second?pick=b'); await wait('second', 'b')
    await page.evaluate(() => { (window as any).dirty = false })
    await page.goBack(); await wait('extension/new/page', 'b')
    await page.goBack(); await wait('account', 'b')
    await page.goBack(); await wait('first', 'a')
    await page.goForward(); await wait('account', 'a')
    await page.goForward(); await wait('extension/new/page', 'a')
    await page.goForward(); await wait('second', 'b')
    await page.getByRole('link', { name: 'Account', exact: true }).click(); await wait('account', 'b')
    await page.reload(); await wait('account', 'b')
    await page.evaluate(() => { void (window as any).go('#slow?pick=slow') })
    await page.waitForFunction(() => typeof (window as any).release === 'function')
    await page.getByRole('link', { name: 'First', exact: true }).click(); await wait('first', 'a')
    await page.evaluate(() => (window as any).release()); await wait('first', 'a')
    assert.deepEqual(await page.evaluate(() => (window as any).errors), [])
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

caseTest('data discovery requires API 9 while legacy API 8 state remains accepted', {category:'unit',reason:'New contribution consumers must be rejected at manifest admission on the old API; existing state and global-tool contracts keep their compatibility.'},()=>{
  const point={id:'consumer.contexts',version:1}, legacy={provides:[],consumes:[]}
  assert.doesNotThrow(()=>validateUiExtensions('consumer','8',legacy))
  assert.throws(()=>validateUiExtensions('consumer','8',{...legacy,discovers:[point]}),/API 9/)
  assert.doesNotThrow(()=>validateUiExtensions('consumer','9',{...legacy,discovers:[point]}))
})

caseTest('API 11 preview binds verified bytes to one version, runs only after confirmation and isolates its window', {
  category: 'unit', reason: 'A synthetic content provider drives the real browser preview service without a project or business backend.', timeout: 60_000,
}, async () => {
  const { createHash } = await import('node:crypto')
  const sources = [
    `<h1>原型</h1><button onclick="this.textContent=123">测试</button>
      <img src="/probe"><script src="/probe"></script>
      <script>
        document.querySelector("h1").textContent="已运行"
        const result=document.createElement("p")
        document.body.append(result)
        fetch("/probe").then(()=>result.textContent="意外联网",()=>result.textContent="请求被拒绝")
      </script>`,
    ['# 交接说明', '正文\n\n'.repeat(25), '## **决策**', '**已采用**', '记录\n\n'.repeat(25),
      ...Array.from({ length: 25 }, (_, index) => '### 记录 ' + index), '### 补充',
      '<script>document.body.remove()</script>', '![外部图片](/probe)', '[外部](https://outside.invalid)'].join('\n\n'),
    'const version = 2' + '\r\n// line'.repeat(255) + '\r\n// end',
    `${'<div>'.repeat(105)}深层原型${'</div>'.repeat(105)}<script>document.body.textContent="深层原型已运行"</script>`,
  ]
  const source = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {createFilePreview,startPreviewWindow} from './framework/client/ui/src/file-preview/service.tsx'
    import {uiCss} from './framework/client/ui/src/styles.ts'
    const style=document.createElement('style'); style.textContent=uiCss; document.head.append(style)
    const observation={tracedFetch:(_name,url,init)=>fetch(url,init)}
    const identity={contractVersion:1,subject:'fixture',serviceBindingId:'sha256:'+'a'.repeat(64)}
    const owner=new AbortController()
    const preview=createFilePreview({signal:owner.signal,observation})
    const item=(key,name)=>({key,name,componentId:'fixture-docs',reference:{version:Number(key)},label:'v'+key})
    if (!startPreviewWindow(observation)) document.querySelector('button').onclick=()=>preview.open({
      requestIdentity:identity, initialGroupKey:'a', groups:[
        {key:'a',initialKey:'0',versions:[item('0','原型.html'),item('1','交接.md')]},
        {key:'b',initialKey:'2',versions:[item('2','source.js')]},
        {key:'c',initialKey:'3',versions:[item('3','复杂原型.html')]},
      ]})
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', metafile: true })
  assert.deepEqual(Object.keys(source.metafile.inputs).filter(path => /(?:^|\/)(?:css-tree\/(?:dist|lib)\/data\.js|mdn-data\/)/.test(path)), [])
  const reads: number[] = []
  let corrupt = false
  let probes = 0
  const server = createServer((req, res) => {
    if (req.url === '/probe') { probes++; res.writeHead(200).end(); return }
    if (req.url === '/app.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(source.outputFiles[0].contents)
    if (req.url === '/api/business/fixture-docs/content' && req.method === 'POST') {
      let data = ''
      req.on('data', chunk => { data += chunk })
      req.on('end', () => {
        if (!String(req.headers['x-icode-expected-identity']).includes('fixture')) return void res.writeHead(403).end()
        const index = JSON.parse(data).reference.version
        reads.push(index)
        const bytes = Buffer.from(sources[index])
        res.writeHead(200, { 'content-type': ['text/html', 'text/markdown', 'text/javascript', 'text/html'][index], 'content-length': bytes.length,
          'x-icode-content-sha256': corrupt ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex') }).end(bytes)
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end('<!doctype html><div id="root"><button>打开</button></div><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(6000)
  try {
    await page.goto('http://127.0.0.1:' + (server.address() as { port: number }).port)
    await page.getByText('打开', { exact: true }).click()
    const frame = page.frameLocator('iframe')
    const toolbar = page.getByRole('group', { name: '文件预览工具栏' })
    await frame.getByText('原型', { exact: true }).waitFor()
    await assertLocatorCount(toolbar, 1)
    await toolbar.getByRole('button', { name: '复制 HTML' }).waitFor()
    await toolbar.getByRole('button', { name: '运行交互' }).waitFor()
    await assertLocatorCount(frame.locator('button'), 0)
    await page.getByText('运行交互').click()
    await page.locator('dialog').getByText('取消', { exact: true }).click()
    assert.deepEqual(reads, [0])
    await page.getByText('运行交互').click()
    await page.getByText('继续预览').click()
    await frame.getByText('已运行').waitFor()
    await assertLocatorCount(toolbar.getByRole('button', { name: '复制 HTML' }), 0)
    await frame.getByText('测试').click()
    await frame.getByText('123').waitFor()
    await assertLocatorAttribute(page.locator('iframe'), 'sandbox', 'allow-scripts')
    assert.equal(await frame.locator('body').evaluate(() => self.origin), 'null')
    await frame.getByText('请求被拒绝').waitFor()
    assert.equal(probes, 0)
    assert.deepEqual(reads, [0, 0])
    await page.getByRole('button', { name: '重置', exact: true }).click()
    await frame.getByText('测试').waitFor()
    assert.deepEqual(reads, [0, 0, 0])
    await assertLocatorCount(page.locator('iframe'), 1)
    await page.getByRole('button', { name: '停止' }).click()
    await frame.getByText('原型', { exact: true }).waitFor()
    await selectAntdOption(page, page.locator('.ant-select-selector, .ant-select').first(), 'v1')
    const article = page.getByRole('article', { name: '交接.md' })
    await article.getByRole('heading', { name: '交接说明' }).waitFor()
    await assertLocatorCount(page.locator('iframe'), 0)
    await assertLocatorCount(article.locator('script, img, a[href]'), 0)
    await page.getByText('已限制外部资源').waitFor()
    assert.equal(probes, 0)
    await toolbar.getByRole('button', { name: '复制 Markdown' }).waitFor()
    await toolbar.getByRole('button', { name: '源码' }).waitFor()
    await toolbar.getByRole('button', { name: '下载' }).waitFor()
    await assertLocatorCount(toolbar.getByRole('button', { name: /运行|停止|重置/ }), 0)
    const directory = toolbar.getByRole('button', { name: '文档目录' })
    const outline = page.getByRole('navigation', { name: '章节导航' })
    const url = page.url()
    const jump = async (direction: 'up' | 'down', checkInstant = false) => {
      const link = outline.getByRole('link', { name: '决策' })
      await waitForScrollEnd(article, async () => {
        if (!checkInstant) return link.click()
        const offset = await link.evaluate(anchor => {
          const link = anchor as HTMLAnchorElement
          const target = document.querySelector(link.hash)!
          const container = target.closest('article')!
          link.click()
          return target.getBoundingClientRect().top - container.getBoundingClientRect().top
        })
        assert.ok(Math.abs(offset - 20) < 2, 'reduced-motion navigation must land synchronously')
      }, direction)
      await outline.waitFor({ state: 'hidden' })
      const top = await article.evaluate(el => el.querySelector('h2')!.getBoundingClientRect().top - el.getBoundingClientRect().top)
      assert.ok(Math.abs(top - 20) < 2, `决策 heading landed at ${top}px`)
      assert.equal(page.url(), url)
    }
    await directory.click()
    await outline.getByRole('link', { name: '补充' }).waitFor()
    await jump('down')
    await article.evaluate(el => { el.scrollTop += 140 })
    await directory.click()
    await outline.locator('.ant-anchor-link-title-active').filter({ hasText: '决策' }).waitFor()
    await jump('up', true)
    await directory.click()
    await article.evaluate(el => { el.scrollTop = 0 })
    const current = outline.locator('.ant-anchor-link-title-active')
    await current.filter({ hasText: '交接说明' }).waitFor()
    await article.evaluate(el => { el.scrollTop = el.scrollHeight })
    await current.filter({ hasText: '补充' }).waitFor()
    assert.equal(await current.evaluate(el => {
      const item = el.getBoundingClientRect()
      const list = el.closest('nav')!.getBoundingClientRect()
      return item.top >= list.top - 1 && item.bottom <= list.bottom + 1
    }), true)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await jump('up')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await directory.click()
    await current.filter({ hasText: '决策' }).waitFor()
    await page.keyboard.press('Escape')
    await outline.waitFor({ state: 'hidden' })
    await article.waitFor()
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button', { name: '新窗口打开' }).click()])
    popup.setDefaultTimeout(6000)
    await popup.getByRole('article').getByRole('heading', { name: '交接说明' }).waitFor()
    assert.equal(await popup.evaluate(() => location.hash + location.search), '')
    assert.equal(await popup.evaluate(() => window.opener === null), true)
    await popup.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await popup.getByRole('button', { name: '复制 Markdown' }).click()
    await popup.waitForFunction(async expected => (await navigator.clipboard.readText()) === expected, sources[1])
    await popup.evaluate(() => navigator.clipboard.writeText(''))
    await popup.getByRole('button', { name: '源码' }).click()
    const sourceTools = popup.getByRole('group', { name: '文件预览工具栏' })
    await sourceTools.getByRole('button', { name: '阅读' }).waitFor()
    await assertLocatorCount(sourceTools.getByRole('button', { name: /复制 Markdown|放大|缩小/ }), 0)
    await assertLocatorCount(sourceTools.getByLabel('文档目录'), 0)
    await popup.locator('pre').hover()
    await popup.getByRole('button', { name: '复制全文' }).click()
    await popup.waitForFunction(async expected => (await navigator.clipboard.readText()) === expected, sources[1])
    await popup.reload()
    await popup.getByText('预览已失效，请从文件入口重新打开').waitFor()
    await popup.close()
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '下载' }).click()])
    assert.equal(download.suggestedFilename(), '交接.md')
    assert.equal(await (await import('node:fs/promises')).readFile(await download.path(), 'utf8'), sources[1])
    assert.deepEqual(reads.slice(-3), [1, 1, 1])
    await page.getByRole('button', { name: '下一份' }).click()
    await page.locator('pre').getByText('const', { exact: true }).waitFor()
    const [codeWindow] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button', { name: '新窗口打开' }).click()])
    codeWindow.setDefaultTimeout(6000)
    await codeWindow.locator('pre').getByText('const', { exact: true }).hover()
    await codeWindow.getByRole('button', { name: '复制全文' }).waitFor()
    await codeWindow.keyboard.press('Escape')
    await assertLocatorCount(codeWindow.locator('dialog[open]'), 1)
    await codeWindow.mouse.move(1, 1)
    await codeWindow.locator('pre').hover()
    await codeWindow.getByRole('button', { name: '复制全文' }).click()
    await codeWindow.waitForFunction(async expected => (await navigator.clipboard.readText()) === expected, sources[2])
    await codeWindow.close()
    await page.getByRole('button', { name: '下一份' }).click()
    await page.getByText(/嵌套过深/).waitFor()
    await assertLocatorCount(page.locator('iframe'), 0)
    await page.getByRole('button', { name: '源码' }).click()
    await page.locator('pre').getByText(/深层原型已运行/).waitFor()
    await page.getByRole('button', { name: '运行交互' }).click()
    await page.getByText('继续预览').click()
    await frame.getByText('深层原型已运行').waitFor()
    await assertLocatorAttribute(page.locator('iframe'), 'sandbox', 'allow-scripts')
    await page.getByRole('button', { name: '上一份' }).click()
    await page.locator('pre').getByText('const', { exact: true }).waitFor()
    corrupt = true
    await page.getByRole('button', { name: '上一份' }).click()
    await page.getByText(/固定版本不符/).waitFor()
    await assertLocatorCount(page.locator('iframe'), 0)
    await assertLocatorDisabled(page.getByRole('button', { name: '下载' }), true)
    await page.getByRole('button', { name: '关闭预览' }).click()
    corrupt = false
    await page.evaluate(() => {
      const host = window as unknown as { __leakedEscapes?: number }
      host.__leakedEscapes = 0
      window.addEventListener('keydown', event => { if (event.key === 'Escape') host.__leakedEscapes = (host.__leakedEscapes ?? 0) + 1 })
    })
    await page.getByText('打开', { exact: true }).click()
    await frame.getByText('原型', { exact: true }).waitFor()
    await page.getByText('运行交互').click()
    await assertLocatorCount(page.locator('dialog[open]'), 2)
    await page.keyboard.press('Escape')
    await assertLocatorCount(page.locator('dialog[open]'), 1)
    await openAntdSelectDropdown(page, page.locator('.ant-select-selector, .ant-select').first())
    await closeAntdSelectDropdown(page)
    await assertLocatorCount(page.locator('dialog[open]'), 1)
    await page.getByRole('button', { name: '全屏' }).click()
    await assertLocatorCount(page.locator('dialog.fp-full'), 1)
    await page.keyboard.press('Escape')
    await assertLocatorCount(page.locator('dialog.fp-full'), 0)
    await assertLocatorCount(page.locator('dialog[open]'), 1)
    await page.keyboard.press('Escape')
    await assertLocatorCount(page.locator('dialog[open]'), 0)
    assert.equal(await page.evaluate(() => (window as unknown as { __leakedEscapes?: number }).__leakedEscapes), 0)
    await page.evaluate(() => { location.hash = '#workspace?taskId=private' })
    await page.getByText('打开', { exact: true }).click()
    const [clean] = await Promise.all([page.waitForEvent('popup'), page.getByText('在新窗口运行').click()])
    clean.setDefaultTimeout(6000)
    await clean.getByText('继续预览').click()
    const child = clean.frameLocator('iframe')
    await child.getByText('已运行').waitFor()
    assert.equal(await child.locator('body').evaluate(() => document.baseURI), new URL('/', page.url()).href)
    assert.equal(await page.evaluate(() => location.hash), '#workspace?taskId=private')
    await assertLocatorAttribute(page.locator('iframe'), 'sandbox', '')
    const closed = clean.waitForEvent('close')
    await page.evaluate(() => window.dispatchEvent(new Event('teams-account-state-changed')))
    await closed
    await assertLocatorCount(page.locator('dialog'), 0)
    assert.deepEqual(errors, [])
  } finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

caseTest('file sets snapshot a bounded relative tree and isolate reads from cancelled previews', {
  category: 'unit', reason: 'Only listed files can be selected and local reads must obey the shared format limits.',
}, async () => {
  const { maxMarkdownBytes } = await import('../../../client/ui/src/components/markdown-document.js')
  const { snapshotFileSet, readPreviewEntry } = await import('../../../client/ui/src/file-preview/content.js')
  const { identify } = await import('../../../client/ui/src/file-preview/formats.js')
  const life = new AbortController()
  let reads = 0
  const read = async () => { reads++; return new TextEncoder().encode('const version = 1') }
  const file = { path: 'scripts/check.mts', read }
  const input = { name: '指南', layout: 'directory' as const, prefix: 'test/', files: [file] }
  const extra = { ...input, files: [{ ...file, run: true }] }
  const snapshot = snapshotFileSet(extra)
  assert.deepEqual(snapshot, input)
  assert.throws(() => snapshotFileSet({ ...input, layout: 'document', files: [file, { path: 'notes.md', read }] }), /布局无效/)
  assert.equal(reads, 0)
  for (const path of ['.', 'a/../b', 'a/./b', 'a//b', '/tmp/x', 'C:\\test', 'x:\\file', 'a\0b']) {
    assert.throws(() => snapshotFileSet({ ...input, files: [{ path, read }] }), /无效/)
  }
  assert.throws(() => snapshotFileSet({ ...input, files: [file, file] }), /重复/)
  assert.throws(() => snapshotFileSet({ ...input, files: [file, { path: 'scripts', read }] }), /无效/)
  assert.throws(() => snapshotFileSet({ ...input, files: [] }), /无效/)
  const entry = snapshot.files[0]
  file.path = 'replaced.md'
  const content = await readPreviewEntry(entry, life.signal)
  assert.equal(identify(entry.path, content).language, 'typescript')
  assert.equal(reads, 1)
  const late = readPreviewEntry(entry, life.signal)
  life.abort()
  await assert.rejects(late, { name: 'AbortError' })
  await assert.rejects(readPreviewEntry(entry, life.signal), { name: 'AbortError' })
  assert.equal(reads, 2)
  const text = '字'.repeat(Math.floor(maxMarkdownBytes / 3))
  const markdown = (value: string) => identify('test.md', { ...content, bytes: new TextEncoder().encode(value) })
  assert.equal(markdown(text).kind, 'markdown')
  assert.throws(() => markdown(text + '字'), /超过/)
  assert.throws(() => markdown('a\0b'), /二进制/)
})

caseTest('preview checks formats and reconstructs inert HTML, markdown and embedded resources', {
  category: 'unit', reason: 'Untrusted filenames, markup and binary image headers are inputs to platform rendering policy.',
}, async () => {
  const { readingDocument } = await import('../../../client/ui/src/file-preview/documents.js')
  const { identify } = await import('../../../client/ui/src/file-preview/formats.js')
  const file = (contentType: string, bytes: Uint8Array<ArrayBuffer>) => ({
    bytes, meta: { contentType, sizeBytes: bytes.length, sha256: 'a'.repeat(64) },
  })
  const bytes = new TextEncoder().encode('<script>bad()</script>')
  assert.throws(() => identify('test.html', file('text/plain', bytes)), /不匹配/)
  assert.throws(() => identify('test.pdf', file('application/pdf', bytes)), /不匹配/)
  assert.throws(() => identify('test.html', file('text/html', new Uint8Array([255]))))
  assert.throws(() => identify('html', file('application/octet-stream', bytes)), /不支持预览/)
  assert.throws(() => identify('.html', file('text/html', bytes)), /不支持预览/)
  assert.equal(identify('test.svg', file('image/svg+xml', bytes)).kind, 'text')
  assert.equal(identify('test.pdf', file('application/pdf', new TextEncoder().encode('%PDF-1.4'))).kind, 'pdf')
  const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  assert.throws(() => identify('png', file('application/octet-stream', png)), /不支持预览/)
  assert.equal(identify('test.png', file('image/png', png)).kind, 'image')
  new DataView(png.buffer).setUint32(16, 16_000_001)
  assert.throws(() => identify('test.png', file('image/png', png)), /像素/)
  const vp8x = (width: number, height: number, flags = 0x10) => {
    const out = new Uint8Array(30)
    out.set(new TextEncoder().encode('RIFF'), 0)
    new DataView(out.buffer).setUint32(4, 22, true)
    out.set(new TextEncoder().encode('WEBPVP8X'), 8)
    new DataView(out.buffer).setUint32(16, 10, true)
    out[20] = flags
    const w = width - 1
    const h = height - 1
    out[24] = w & 0xff; out[25] = (w >> 8) & 0xff; out[26] = (w >> 16) & 0xff
    out[27] = h & 0xff; out[28] = (h >> 8) & 0xff; out[29] = (h >> 16) & 0xff
    return out
  }
  assert.equal(identify('transparent.webp', file('image/webp', vp8x(800, 600))).kind, 'image')
  assert.throws(() => identify('bomb.webp', file('image/webp', vp8x(16_384, 65_537))), /像素/)
  assert.throws(() => identify('short.webp', file('image/webp', vp8x(800, 600).slice(0, 29))), /不匹配|不受支持/)
  const { validateUiExtensions } = await import('../../../client/ui/src/contracts/ui-state.js')
  assert.throws(() => validateUiExtensions('sample', '11', {
    provides: [{ id: 'sample.nav', version: 1 }],
    consumes: [],
    navigation: { state: 'sample.nav', contextKeys: ['filePreview'] },
  }), /Invalid UI navigation declaration/)
  const html = readingDocument('<style>@import "https://outside.invalid"; p {color:red;background:url(https://outside.invalid)}</style>' +
    '<h1>报告</h1><h2><span>嵌套<b>标题</b></span></h2><p onclick="bad()">正文</p><img src="https://outside.invalid"><a href="javascript:bad()">单击</a>' +
    '<svg><foreignObject><iframe src="bad"></iframe></foreignObject><rect width="20"/></svg><script>bad()</script>')
  assert.equal(html.restricted, true)
  assert.deepEqual(html.anchors, [{ id: 'section-0', title: '报告' }, { id: 'section-1', title: '嵌套标题' }])
  assert.match(html.html, /color:red/)
  assert.doesNotMatch(html.html, /outside\.invalid|bad\(|<iframe|<script|foreignObject|href=|onclick=/)
  assert.equal(readingDocument('<script>bad()</script>').visible, false)
  const { markdownDocument } = await import('../../../client/ui/src/components/markdown-document.js')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const markdown = markdownDocument('# 章节\n\n**内容**\n\n<script>bad()</script>\n\n![alt](https://outside.invalid)', 'doc')
  const markup = renderToStaticMarkup(markdown.content)
  assert.match(markup, /<strong>内容<\/strong>/)
  assert.doesNotMatch(markup, /outside\.invalid|<script|bad\(/)
  assert.equal(markdown.restricted, true)
  const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const image = markdownDocument('![图](' + pixel + ')', 'img')
  assert.equal(image.restricted, false)
  assert.ok(renderToStaticMarkup(image.content).includes('src="' + pixel + '"'))
  assert.deepEqual(markdown.sections, [])
  const outline = markdownDocument('# 章节\n\n### **记录**\n\n### 记录\n\n## 最后', 'doc').sections
  assert.deepEqual(outline[0].children.map(item => [item.title, item.href]), [['记录', '#doc-1'], ['记录', '#doc-2'], ['最后', '#doc-3']])
  assert.throws(() => markdownDocument('> '.repeat(105) + '深层', 'doc'), /嵌套过深/)
  assert.throws(() => markdownDocument('![图片](data:image/png;base64,YQ==)', 'doc'), /图片不完整/)
})

caseTest('preview retains safe CSS while removing unsafe syntax and enforcing a shared style budget', {
  category: 'unit', reason: 'Untrusted stylesheets and inline declarations must share one resource bound and retain the rendering security policy.',
}, async () => {
  const { readingDocument } = await import('../../../client/ui/src/file-preview/documents.js')
  const result = readingDocument('<style>@import "https://outside.invalid";@font-face{font-family:x;src:url(https://outside.invalid)}' +
    '@media screen{p{display:none}}p{color:rgb(1,2,3);margin:calc(1px + 2px);background:url(https://outside.invalid);' +
    '--remote:red;padding:var(--remote);content:"<img>";broken}</style>' +
    '<p style="color:hsl(0,100%,50%);transform:translateX(2px);background:url(https://outside.invalid)">正文</p>')
  assert.equal(result.restricted, true)
  assert.match(result.html, /color:rgb\(1,2,3\)/)
  assert.match(result.html, /margin:calc\(1px \+ 2px\)/)
  assert.match(result.html, /color:hsl\(0,100%,50%\);transform:translateX\(2px\)/)
  assert.match(result.html, /content:"\\3c img>"/)
  assert.doesNotMatch(result.html, /outside\.invalid|@import|@font-face|@media|url\(|var\(|--remote|broken|<img>/)
  const declarations = 'color:red;'.repeat(9_000)
  assert.doesNotThrow(() => readingDocument('<style>p{' + declarations + '}</style>'))
  assert.doesNotThrow(() => readingDocument('<p style="' + declarations + '">正文</p>'))
  assert.throws(() => readingDocument('<style>p{' + declarations + '}</style><p style="' + declarations + '">正文</p>'), /样式过于复杂/)
})

caseTest('preview rejects missing, truncated, oversized and corrupted content before rendering', {
  category: 'unit', reason: 'Test stream boundaries separately from the browser transport and its HTTP header normalization.',
}, async () => {
  const { contentDigestHeader, contentReferenceLimit, readFileContent } = await import('../../../client/ui/src/file-preview/content.js')
  const streamContract = await import('../../../shared/plugin-contracts/content-stream.js')
  assert.equal(contentDigestHeader, streamContract.contentDigestHeader)
  assert.equal(contentReferenceLimit, streamContract.contentReferenceLimit)
  const identity = { contractVersion: 1 as const, subject: 'fixture', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const version = { componentId: 'fixture-docs', key: 'v2', name: 'f.txt', label: 'v2', reference: { version: 2 } }
  const read = (length?: string) => readFileContent({
    ...browserObservation,
    tracedFetch: async () => new Response('abc', { headers: {
      'content-type': 'text/plain', 'x-icode-content-sha256': '0'.repeat(64),
      ...(length ? { 'content-length': length } : {}),
    } }),
  }, version, identity, new AbortController().signal)
  await assert.rejects(read(), /超限/)
  await assert.rejects(read('20971521'), /超限/)
  await assert.rejects(read('4'), /不完整/)
  await assert.rejects(read('2'), /超过声明/)
  await assert.rejects(read('3'), /摘要不匹配/)
})

caseTest('API 13 admits file-set preview, probes region presence reactively, exposes tab metadata and preserves strict mount errors', {
  category: 'unit',
  reason: 'Exercises the real UI extension runtime with synthetic API 13 bundles across dynamic sync, visibility filtering, tab updates, and explicit missing-provider failures.',
}, async () => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem() { return null }, setItem() {} } })
  const root = await mkdtemp(join(tmpdir(), 'teams-ui-api13-'))
  const globals = globalThis as typeof globalThis & { api13Contexts?: Map<string, ObservedUiMountContext>; api13Disposed?: string[] }
  globals.api13Contexts = new Map()
  globals.api13Disposed = []
  const target = () => ({ inert: false, replaceChildren() {} }) as unknown as HTMLElement
  const makeBundle = async (
    id: string,
    item: import('../../../client/ui/src/contracts/slot-contribution.js').SlotContribution,
    version = '1',
    uiApi: '13' | '12' = '13',
  ): Promise<UiBundle> => {
    const file = join(root, `${id}-${version}.mjs`)
    await writeFile(file, `
      export const version = ${JSON.stringify(version)}
      export const uiApi = ${JSON.stringify(uiApi)}
      export const uiExtensions = { provides: [], consumes: [] }
      export default function(ctx, config) { config.register(${JSON.stringify(item)}) }
      export function mount(element, context) {
        globalThis.api13Contexts.set(${JSON.stringify(`${id}:${item.id}`)}, context)
        return () => { globalThis.api13Disposed.push(${JSON.stringify(`${id}:${item.id}`)}) }
      }
    `)
    return { id, version, uiApi, contributions: [item], uiExtensions: { provides: [], consumes: [] }, module: pathToFileURL(file).href }
  }
  try {
    assert.doesNotThrow(() => validateUiExtensions('probe-host', '13', { provides: [], consumes: [] }))
    assert.doesNotThrow(() => validateUiExtensions('probe-host', '14', { provides: [], consumes: [] }))
    assert.throws(() => validateUiExtensions('probe-host', '15', { provides: [], consumes: [] }), /UI extensions require UI API/)

    const host = await makeBundle('probe-host', { id: 'page', slot: 'page', title: 'Probe Host' }, '1', '13')
    const hiddenRegion = await makeBundle('hidden-provider', { id: 'team-panel', slot: 'region', target: 'test.optional', title: 'Team Panel', when: { team: 'required' } })
    const visibleRegion = await makeBundle('visible-provider', { id: 'local-panel', slot: 'region', target: 'test.optional', title: 'Local Panel' })
    const tabA = await makeBundle('tab-a', { id: 'first', slot: 'region', target: 'test.tabs', title: 'First Tab', order: 10 })
    const tabB = await makeBundle('tab-b', { id: 'second', slot: 'region', target: 'test.tabs', title: 'Second Tab', order: 20 })
    const tabC = await makeBundle('tab-c', { id: 'default-order', slot: 'region', target: 'test.tabs', title: 'Default Tab' })

    await syncUiBundles([host], undefined, browserObservation)
    const abort = new AbortController()
    const hostSlot = currentUiSlots().find(slot => slot.bundleId === host.id)!
    const stopHost = mountContribution(hostSlot, target(), {
      observation: browserObservation,
      contributionId: hostSlot.id,
      signal: abort.signal,
      device: 'local',
      preview: false,
      setDirty() {},
      reportError(error) { throw error },
    })!

    const hostContext = globals.api13Contexts.get('probe-host:page')!
    assert.equal(typeof hostContext.filePreview?.open, 'function')
    assert.equal(typeof hostContext.filePreview?.openFiles, 'function')

    const regions = hostContext.regions!
    assert.equal(regions.has!('test.optional'), false)
    const presence = regions.observe!('test.optional')
    assert.equal(presence.read(), false)
    assert.throws(
      () => regions.mount(target(), { target: 'test.optional', context: { device: 'local', preview: false } }),
      /Region test\.optional: expected one provider, found 0/,
    )

    let presenceEvents = 0
    let directEvents = 0
    let tabEvents = 0
    const stopPresence = presence.subscribe(() => { presenceEvents++ })
    const stopDirect = regions.subscribe!(() => { directEvents++ })
    const tabStore = regions.tabs!('test.tabs')
    const stopTabs = tabStore.subscribe(() => { tabEvents++ })

    const emptyTabs = tabStore.read()
    assert.deepEqual(emptyTabs, [])
    assert.equal(tabStore.read(), emptyTabs)

    await syncUiBundles([host, hiddenRegion], undefined, browserObservation)
    assert.equal(presenceEvents, 1)
    assert.equal(directEvents, 1)
    assert.equal(tabEvents, 1)
    assert.equal(regions.has!('test.optional'), false)
    assert.equal(presence.read(), false)
    assert.throws(
      () => regions.mount(target(), { target: 'test.optional', context: { device: 'local', preview: false } }),
      /Region test\.optional: expected one provider, found 0/,
    )
    const stopHiddenMount = regions.mount(target(), { target: 'test.optional', context: { device: 'local', preview: false, teamId: 't1' } })
    assert.equal(globals.api13Contexts.get('hidden-provider:team-panel')?.teamId, 't1')
    stopHiddenMount()

    stopDirect()
    await syncUiBundles([host, visibleRegion, tabB, tabA, tabC], undefined, browserObservation)
    assert.equal(presenceEvents, 2)
    assert.equal(directEvents, 1)
    assert.equal(tabEvents, 2)
    assert.equal(regions.has!('test.optional'), true)
    assert.equal(presence.read(), true)

    const resolvedTabs = tabStore.read()
    assert.equal(tabStore.read(), resolvedTabs)
    assert.deepEqual(
      resolvedTabs.map(({ key, title, bundleId, contributionId, order }) => ({ key, title, bundleId, contributionId, order })),
      [
        { key: 'extension:tab-c:default-order', title: 'Default Tab', bundleId: 'tab-c', contributionId: 'default-order', order: undefined },
        { key: 'extension:tab-a:first', title: 'First Tab', bundleId: 'tab-a', contributionId: 'first', order: 10 },
        { key: 'extension:tab-b:second', title: 'Second Tab', bundleId: 'tab-b', contributionId: 'second', order: 20 },
      ],
    )
    const unmountTab = resolvedTabs[1].mount(target())
    assert.equal(globals.api13Contexts.get('tab-a:first')?.tab, 'extension:tab-a:first')
    unmountTab()

    const reorderedTabB = await makeBundle('tab-b', { id: 'second', slot: 'region', target: 'test.tabs', title: 'Second Tab Promoted', order: -5 }, '2')
    await syncUiBundles([host, reorderedTabB, tabA], undefined, browserObservation)
    assert.equal(presenceEvents, 3)
    assert.equal(tabEvents, 3)
    assert.equal(regions.has!('test.optional'), false)
    assert.equal(presence.read(), false)
    assert.throws(
      () => regions.mount(target(), { target: 'test.optional', context: { device: 'local', preview: false } }),
      /Region test\.optional: expected one provider, found 0/,
    )

    const reorderedTabs = tabStore.read()
    assert.notEqual(reorderedTabs, resolvedTabs)
    assert.deepEqual(
      reorderedTabs.map(({ title, bundleId, contributionId, order }) => ({ title, bundleId, contributionId, order })),
      [
        { title: 'Second Tab Promoted', bundleId: 'tab-b', contributionId: 'second', order: -5 },
        { title: 'First Tab', bundleId: 'tab-a', contributionId: 'first', order: 10 },
      ],
    )

    await syncUiBundles([host], undefined, browserObservation)
    assert.equal(tabEvents, 4)
    assert.deepEqual(tabStore.read(), [])

    abort.abort()
    stopHost()
    assert.equal(regions.has!('test.optional'), false)
    assert.equal(presence.read(), false)
    assert.deepEqual(tabStore.read(), [])
    const lateUnsubscribe = regions.subscribe!(() => { directEvents++ })
    await syncUiBundles([host, visibleRegion], undefined, browserObservation)
    assert.equal(presenceEvents, 4)
    assert.equal(tabEvents, 4)
    assert.equal(directEvents, 1)
    lateUnsubscribe()
    stopPresence()
    stopTabs()
  } finally {
    await syncUiBundles([], undefined, browserObservation)
    delete globals.api13Contexts
    delete globals.api13Disposed
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Region optional uses observe/has without speculative mount and surfaces real mount errors', {
  category: 'unit',
  reason: 'Verifies SDK Region component subscribes to regions.observe instead of swallowing mount errors by string matching.',
  timeout: 30_000,
}, async () => {
  const source = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React from 'react'
        import { mountReact, Region } from './packages/plugin-sdk/src/ui/workspace/components.tsx'
        let present = false
        let failMount = false
        let mountAttempts = 0
        const absentEvents: boolean[] = []
        const listeners = new Set<() => void>()
        const regions = {
          has(target: string) { return target === 'test.opt' && present },
          observe(target: string) {
            return {
              read: () => target === 'test.opt' && present,
              subscribe(listener: () => void) {
                listeners.add(listener)
                return () => { listeners.delete(listener) }
              },
            }
          },
          mount(container: HTMLElement, request: { target: string }) {
            mountAttempts++
            if (failMount) throw new Error('real mount failure')
            if (!present || request.target !== 'test.opt') throw new Error('Region ' + request.target + ': expected one provider, found 0')
            container.textContent = 'mounted:' + request.target
            return () => { container.textContent = '' }
          },
        }
        const ctx = {
          contributionId: 'host',
          signal: new AbortController().signal,
          device: 'local' as const,
          preview: false,
          appearance: { mode: () => 'light' as const, subscribe: () => () => {} },
          regions,
          setDirty() {},
          reportError(error: unknown) { (window as any).reportedErrors.push(String(error)) },
        }
        ;(window as any).reportedErrors = []
        ;(window as any).state = () => ({ mountAttempts, absentEvents })
        ;(window as any).setRegionState = (nextPresent: boolean, nextFail = false) => {
          present = nextPresent
          failMount = nextFail
          for (const listener of listeners) listener()
        }
        mountReact(document.getElementById('root')!, ctx, <Region context={ctx} target="test.opt" optional onAbsent={value => absentEvents.push(value)} />)
      `,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const server = createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(source.outputFiles[0].text)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end('<!doctype html><div id="root"></div><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage()
  page.setDefaultTimeout(5_000)
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.waitForFunction(() => (window as any).state?.().absentEvents.length >= 1)
    assert.deepEqual(await page.evaluate(() => (window as any).state()), { mountAttempts: 0, absentEvents: [true] })

    await page.evaluate(() => (window as any).setRegionState(true, false))
    await page.getByText('mounted:test.opt', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).state()), { mountAttempts: 1, absentEvents: [true, false] })

    await page.evaluate(() => (window as any).setRegionState(false, false))
    await page.waitForFunction(() => (window as any).state().absentEvents.at(-1) === true)
    await assertLocatorCount(page.getByText('mounted:test.opt', { exact: true }), 0)

    await page.evaluate(() => (window as any).setRegionState(true, true))
    await page.getByRole('alert').filter({ hasText: 'real mount failure' }).waitFor()
    assert.equal((await page.evaluate(() => (window as any).state())).mountAttempts, 2)
  } finally {
    await browser.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
