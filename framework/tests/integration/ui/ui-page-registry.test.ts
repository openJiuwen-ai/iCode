// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CapabilityState } from '../../../client/ui/src/views/capability-state.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { caseTest, flowTest, checkpoint, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { admitPageContributions, builtinPages, registeredPages, parseRoute, routeHash, pageRouteHash, breadcrumbs, routeIssue, visibleContribution, resolveNavigation, resolvePageHeader, resolveComposition, resolveRegionTabs } from '../../../client/ui/src/page-registry.js'
import { previewBundle } from '../../../client/ui/src/preview-extension.js'
import { currentUiSlots, syncUiBundles, uiBundleFailures } from '../../../client/ui/src/extension-runtime.js'
import { setBrowserTelemetryTestHook } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { navigationGroups, navigationNodes } from '../../../client/ui/src/contracts/navigation.js'
import type { OwnedSlot } from '../../../client/ui/src/extension-runtime.js'
import type { CustomPage } from '../../../client/ui/src/types.js'
import { selectDevelopmentUiPreview, developmentUiBundles, developmentUiMode } from '../../../client/ui/src/development-ui.js'
import type { DevelopmentUiManifest } from '../../../client/ui/src/contracts/development-ui.js'

const developmentDeclaration = (): DevelopmentUiManifest => ({ previews: [{ id: 'quality-lab', title: '质量预览', entry: '#extension/quality-plugin/content?view=review', exit: '#home', routes: ['extension/quality-plugin/content'], bundles: [{ id: 'quality-plugin', version: 'preview', uiApi: '2', module: '/development-ui/quality/ui.js' }] }] })

caseTest('development preview declarations own arbitrary entry routes and replace only declared resources', { category: 'unit', reason: 'The real declaration validator and selector accept an unknown owner without a shell business route list, and resource retries preserve unrelated installed modules.' }, () => {
  const value = developmentDeclaration()
  const preview = selectDevelopmentUiPreview(value, 'quality-lab')
  checkpoint.equal(preview, value.previews[0])
  checkpoint.equal(developmentUiMode(preview, 'extension/quality-plugin/content', 0), 'quality-lab:0')
  checkpoint.equal(developmentUiMode(preview, 'home', 0), 'installed')
  const installed = [{ id: 'quality-plugin', version: 'installed', module: '/api/bundles/quality-plugin/ui.js' }, { id: 'other-plugin', version: '1', module: '/api/bundles/other-plugin/ui.js' }]
  checkpoint.deepEqual(developmentUiBundles(installed, preview, 0), [installed[1], preview.bundles[0]])
  checkpoint.deepEqual(developmentUiBundles(installed, preview, 1), [installed[1], { ...preview.bundles[0], module: '/development-ui/quality/ui.js?development-retry=1' }])
  checkpoint.deepEqual(installed[0], { id: 'quality-plugin', version: 'installed', module: '/api/bundles/quality-plugin/ui.js' })
})

caseTest('development preview admission rejects ambiguous routes, unsafe modules and invalid UI contracts before loading', { category: 'unit', reason: 'Invalid explicit development configuration must fail instead of selecting installed resources or importing an arbitrary script.' }, () => {
  const invalid: Array<(value: DevelopmentUiManifest) => unknown> = [
    value => { value.previews.push(value.previews[0]); return value },
    value => { value.previews[0].routes.push(value.previews[0].routes[0]); return value },
    value => { value.previews[0].entry = '#unrelated'; return value },
    value => { value.previews[0].entry = 'https://foreign.invalid'; return value },
    value => { value.previews[0].exit = value.previews[0].entry; return value },
    value => { value.previews[0].bundles = []; return value },
    value => { value.previews[0].bundles.push(value.previews[0].bundles[0]); return value },
    ...['https://foreign.invalid/ui.js', 'data:text/javascript,export{}', '/api/bundles/quality-plugin/ui.js', '/development-ui/../private.js', '/development-ui/%2e%2e/private.js'].map(module => (value: DevelopmentUiManifest) => { value.previews[0].bundles[0].module = module; return value }),
    value => { value.previews[0].bundles[0].uiApi = '9'; return value },
    value => { value.previews[0].bundles[0].contributions = [{ id: 'content', title: 'Content', slot: 'page', hostPage: 'unknown' }]; return value },
  ]
  for (const mutate of invalid) checkpoint.throws(() => selectDevelopmentUiPreview(mutate(developmentDeclaration()), 'quality-lab'))
  checkpoint.throws(() => selectDevelopmentUiPreview(developmentDeclaration(), 'undeclared'), /未声明/)
  checkpoint.throws(() => selectDevelopmentUiPreview({ previews: [] }, 'quality-lab'), /格式错误/)
  checkpoint.throws(() => selectDevelopmentUiPreview({ ...developmentDeclaration(), extra: true }, 'quality-lab'), /格式错误/)
  const value = developmentDeclaration()
  value.previews[0].bundles[0] = { ...value.previews[0].bundles[0], uiApi: '9', contributions: [], uiExtensions: { provides: [], consumes: [] } }
  checkpoint.equal(selectDevelopmentUiPreview(value, 'quality-lab').bundles[0].uiApi, '9')
})

const context = { preview: true, device: 'local' as const, teamId: 'preview-team' }
caseTest('page navigation regions keep provider ownership and reject competing sidebar content', { category: 'unit', reason: 'Checks the actual sidebar region resolver and page composition against duplicate, hidden and removed providers, without embedding project data in the host.' }, async () => {
  const { validateUiContribution } = await import('../../../client/ui/src/contracts/ui-contributions.js')
  const page = builtinPages.find(item => item.id === 'projects')!
  const provider: OwnedSlot = { bundleId: 'project-provider', id: 'navigation', title: 'Navigation', slot: 'region', target: 'navigation.projects' }
  const current = { ...context, projectId: 'project-a' }
  const resolved = resolveNavigation(page, [provider], current)
  checkpoint.equal(resolved.entries[0].item, provider)
  checkpoint.equal(resolved.entries[0].context.projectId, 'project-a')
  checkpoint.deepEqual(resolveNavigation(page, [], current).entries, [])
  checkpoint.deepEqual(resolveNavigation(page, [{ ...provider, when: { device: 'local', previewOnly: true } }], { ...current, preview: false }).entries, [])
  checkpoint.deepEqual(resolveNavigation(page, [provider, { ...provider, bundleId: 'competitor' }], current).entries, [])
  checkpoint.match(resolveNavigation(page, [provider, { ...provider, bundleId: 'competitor' }], current).issue!, /冲突/)
  checkpoint.deepEqual(resolveNavigation(builtinPages.find(item => item.id === 'resources')!, [provider], current).entries, [])
  const declaration = { id: 'content', slot: 'page', title: 'Projects', hostPage: 'projects', region: 'main', workspace: 'full' } as const
  const main: OwnedSlot = { ...declaration, bundleId: provider.bundleId }
  validateUiContribution(declaration, '6')
  checkpoint.throws(() => validateUiContribution(declaration, '5'), /independent/)
  checkpoint.throws(() => validateUiContribution({ ...declaration, region: 'additional' }, '6'), /independent/)
  checkpoint.equal(registeredPages([main, provider], current).filter(item => item.route === 'projects').length, 1)
  checkpoint.equal(registeredPages([main, provider], current).some(item => item.route.startsWith('extension/project-provider/')), false)
  checkpoint.equal(resolveComposition(page, { path: 'projects' }, [main, provider], current).fullWorkspace, true)
})
caseTest('object, team and project tab routes round-trip without losing identity', { category: 'unit', reason: 'Pure route and registry calculations.' }, () => {
  const route = { path: 'projects', objectId: '项目 / 甲', tab: 'work', params: { object: '项目 / 甲', tab: 'work', team: '团队 & 乙' } }
  checkpoint.deepEqual(parseRoute(routeHash(route)), route)
  checkpoint.deepEqual(breadcrumbs(builtinPages.find(page => page.id === 'projects'), route), ['团队空间', '项目', '项目 / 甲', '工作项'])
  checkpoint.equal(parseRoute('#unknown').path, 'unknown')
  checkpoint.equal(parseRoute('#app-demo').path, 'custom:demo')
  checkpoint.equal(parseRoute('').path, 'home')
  const project = builtinPages.find(page => page.id === 'projects')
  checkpoint.equal(routeIssue(project, { path: 'projects', objectId: 'id' }, context), undefined, 'business route authorization belongs to the navigation provider')
})
caseTest('navigation links delegate selection inheritance without encoding business query parameters', { category: 'unit', reason: 'The shared link builder preserves the context required by visible plugin pages across sidebar, search and external launchers.' }, () => {
  const target = { route: 'extension/example/team-view' }
  const source = { device: 'local' as const, preview: false, teamId: 'team / 甲', projectId: 'project & 乙', objectId: 'previous-object', tab: 'previous-tab' }
  checkpoint.deepEqual(parseRoute(pageRouteHash(target, source)), { path: target.route, objectId: undefined, tab: undefined, params: {} })
  checkpoint.equal(pageRouteHash(target, {}), '#extension/example/team-view')
  checkpoint.equal(pageRouteHash(builtinPages.find(page => page.id === 'resources')!, source), '#resources')
  const insights = builtinPages.find(page => page.id === 'insights')!
  checkpoint.deepEqual(parseRoute(pageRouteHash(insights, source)).params, { team: source.teamId })
  checkpoint.equal(pageRouteHash(insights, {}), '#insights')
  const unavailable = renderToStaticMarkup(createElement(CapabilityState, { page: insights, context: source }))
  checkpoint.match(unavailable, /返回团队项目/)
  checkpoint.deepEqual(parseRoute(unavailable.match(/href="([^"]+)"/)![1]).params, { team: source.teamId })
})

caseTest('registered extension pages keep independent routes and reject duplicates', { category: 'unit', reason: 'Pure contribution identity and navigation calculation.' }, () => {
  const slots = ['one', 'two'].map(id => ({ bundleId: 'extension/a', id, slot: 'page' as const, title: id }))
  const pages = registeredPages(slots, context).filter(page => page.groupId === 'custom')
  checkpoint.equal(pages.length, 2)
  checkpoint.equal(visibleContribution({ ...slots[0], when: { team: 'required' } }, { preview: false, device: 'local' }), false)
  checkpoint.equal(visibleContribution({ ...slots[0], when: { previewOnly: true } }, { preview: false, device: 'local' }), false)
  checkpoint.notEqual(pages[0].route, pages[1].route)
  checkpoint.throws(() => registeredPages([slots[0], slots[0]], context), /重复页面路由/)
})

caseTest('one registry orders fixed pages before native H5 and MiniApp contributions in framework groups', { category: 'unit', reason: 'Pure registry behavior verifies cross-source ordering, group identity, host ownership and breadcrumb projection.' }, () => {
  const slots: OwnedSlot[] = [
    { bundleId: 'zeta', id: 'page', title: 'Native team page', slot: 'page', groupId: 'team', order: -100 },
    { bundleId: 'alpha', id: 'shared', title: 'Native shared page', slot: 'page', groupId: 'shared', order: 4 },
    { bundleId: 'resource-provider', id: 'content', title: '资源广场', slot: 'page', hostPage: 'resources' },
    { bundleId: 'legacy', id: 'page', title: 'Default custom page', slot: 'page' },
  ]
  const external: CustomPage[] = [
    { id: 'alpha', pageId: 'team', title: 'H5 team page', type: 'h5', version: '1', uiApi: '5', path: 'team.html', groupId: 'team', icon: 'members', order: -100 },
    { id: 'zeta', pageId: 'shared', title: 'MiniApp shared page', type: 'miniapp', version: '1', uiApi: '5', path: 'index.html', groupId: 'shared', order: 4 },
    { id: 'external-default', pageId: 'page', title: 'Default external page', type: 'h5', version: '1' },
  ]
  const pages = registeredPages(slots, context, external)
  checkpoint.deepEqual(pages.filter(page => page.groupId === 'team').map(page => page.id), ['projects', 'insights', 'team-settings', 'connections', 'alpha:team', 'zeta:page'])
  checkpoint.deepEqual(pages.filter(page => page.groupId === 'shared').map(page => page.id), ['subscriptions', 'resources', 'publications', 'alpha:shared', 'zeta:shared'])
  checkpoint.deepEqual(pages.filter(page => page.groupId === 'custom').map(page => page.id), ['external-default:page', 'legacy:page'])
  checkpoint.deepEqual(registeredPages([...slots].reverse(), context, [...external].reverse()).map(page => page.id), pages.map(page => page.id))
  checkpoint.equal(pages.some(page => page.id === 'resource-provider:content'), false, 'host content must not create a second navigation entry')
  const h5 = pages.find(page => page.id === 'alpha:team')!
  checkpoint.equal(h5.icon, 'members')
  checkpoint.deepEqual(breadcrumbs(h5, { path: h5.route }), ['团队空间', 'H5 team page'])
  checkpoint.deepEqual(navigationGroups.map(group => group.id), ['personal', 'team', 'shared', 'custom'])
  checkpoint.deepEqual(navigationNodes.filter(node => node.kind === 'page'), [{ kind: 'page', pageId: 'extensions' }])
  checkpoint.equal(pages.find(page => page.id === 'extensions')?.groupId, undefined)
  checkpoint.deepEqual(breadcrumbs(pages.find(page => page.id === 'extensions'), { path: 'extensions', tab: 'mine' }), ['Teams 扩展', '我的扩展'])
})

caseTest('native and external declarations share admission visibility and final route collision checks', { category: 'unit', reason: 'Pure registry checks deny invalid destinations and hidden deep links across native and external page declarations.' }, () => {
  const native: OwnedSlot = { bundleId: 'native', id: 'private', title: 'Native team only', slot: 'page', groupId: 'personal', when: { team: 'required' } }
  const h5: CustomPage = { id: 'external', pageId: 'private', title: 'H5 team only', type: 'h5', version: '1', uiApi: '5', groupId: 'personal', when: { team: 'required' } }
  const local = { preview: false, device: 'local' as const }
  const hidden = registeredPages([native], local, [h5])
  checkpoint.equal(hidden.find(page => page.route === 'extension/native/private'), undefined)
  checkpoint.equal(hidden.find(page => page.route === 'extension/external/private'), undefined)
  const shown = registeredPages([native], { ...local, teamId: 'team-a' }, [h5])
  checkpoint.deepEqual(shown.filter(page => page.contribution || page.external).map(page => page.id), ['external:private', 'native:private'])
  checkpoint.equal(registeredPages([], local, [{ ...h5, when: { previewOnly: true } }]).some(page => page.external), false)
  checkpoint.equal(registeredPages([], context, [{ ...h5, when: { previewOnly: true } }]).some(page => page.external), true)
  for (const groupId of ['settings', 'extensions', '共享能力', 'missing', '']) {
    checkpoint.throws(() => registeredPages([{ ...native, groupId } as never], context), /navigation group/)
    checkpoint.throws(() => registeredPages([], context, [{ ...h5, groupId } as never]), /navigation group/)
  }
  checkpoint.throws(() => registeredPages([{ ...native, hostPage: 'resources' }], context), /independent page/)
  checkpoint.throws(() => registeredPages([{ ...native, slot: 'settings' }], context), /independent page/)
  checkpoint.throws(() => registeredPages([native], local, [{ ...h5, id: native.bundleId, pageId: native.id }]), /重复页面路由/, 'hidden declarations still participate in collision validation')
  checkpoint.throws(() => registeredPages([], context, [{ ...h5, when: { team: 'optional' } } as never]), /visibility condition/)
  checkpoint.throws(() => registeredPages([], context, [{ ...h5, uiApi: undefined }]), /requires UI API 5/)
  checkpoint.throws(() => registeredPages([], context, [{ ...h5, uiApi: '4' }]), /UI API is not supported/)
})

caseTest('final navigation admission rejects every conflicting entry and preserves unrelated healthy pages', { category: 'unit', reason: 'The actual admission resolver reports invalid declarations and cross-source collisions explicitly without leaving ambiguous routes in the framework.' }, () => {
  const conflict: OwnedSlot = { bundleId: 'conflict', id: 'page', title: 'Native conflict', slot: 'page', groupId: 'shared', when: { team: 'required' } }
  const healthy: OwnedSlot = { bundleId: 'healthy', id: 'page', title: 'Healthy native', slot: 'page', groupId: 'team' }
  const external: CustomPage = { id: 'conflict', pageId: 'page', title: 'External conflict', type: 'h5', version: '1', uiApi: '5', groupId: 'shared' }
  const goodExternal: CustomPage = { ...external, id: 'healthy-external', type: 'miniapp' }
  const invalid = { ...external, id: 'invalid', groupId: 'settings' } as never
  const admitted = admitPageContributions([conflict, healthy], { device: 'local', preview: false }, [external, goodExternal, invalid])
  checkpoint.deepEqual(admitted.slots, [healthy])
  checkpoint.deepEqual(admitted.externalPages, [goodExternal])
  checkpoint.equal(admitted.issues.length, 2)
  checkpoint.match(admitted.issues.join('\n'), /Unknown UI navigation group: settings/)
  checkpoint.match(admitted.issues.join('\n'), /重复页面路由：extension\/conflict\/page/)
  const pages = registeredPages(admitted.slots, context, admitted.externalPages)
  checkpoint.equal(pages.some(page => page.route === 'extension/conflict/page'), false)
  checkpoint.equal(pages.some(page => page.route === 'extension/healthy/page'), true)
  checkpoint.equal(pages.some(page => page.route === 'extension/healthy-external/page'), true)
  checkpoint.equal(pages.some(page => page.id === 'extensions'), true)
  const externalOnly = admitPageContributions([], context, [external])
  checkpoint.deepEqual(externalOnly.issues, [], 'once the old native provider is withdrawn the same route admits its external replacement')
  checkpoint.equal(registeredPages(externalOnly.slots, context, externalOnly.externalPages).find(page => page.route === 'extension/conflict/page')?.external?.version, '1')
})

caseTest('external page identity changes with installed content while withdrawal removes every dynamic route', { category: 'unit', reason: 'Pure registry behavior keeps navigation URLs stable across external updates while making mount identity version and source specific.' }, () => {
  const external: CustomPage = { id: 'external', pageId: 'report', title: 'Report', type: 'h5', version: '1', uiApi: '5', entry: 'https://example.test/app/', path: 'report.html', groupId: 'shared' }
  const registered = (item: CustomPage) => registeredPages([], context, [item]).find(page => page.external)!
  const initial = registered(external)
  for (const changed of [{ ...external, version: '2' }, { ...external, path: 'new.html' }, { ...external, entry: 'https://example.test/new/' }]) {
    const updated = registered(changed)
    checkpoint.equal(updated.route, initial.route)
    checkpoint.notEqual(updated.external!.identity, initial.external!.identity)
    checkpoint.equal(updated.external!.version, changed.version)
  }
  const withdrawn = registeredPages([], context, [])
  checkpoint.equal(withdrawn.find(page => page.route === initial.route), undefined)
  checkpoint.equal(withdrawn.find(page => page.title === external.title), undefined)
  checkpoint.deepEqual(withdrawn.filter(page => page.groupId === 'shared').map(page => page.id), ['subscriptions', 'resources', 'publications'])
})

flowTest('preview extension registers multiple pages and a card and withdraws all contributions', { category: 'business' }, async flow => {
  const telemetry = setupTelemetry({ serviceName: 'ui-framework-test' })
  const records: TelemetryRecord[] = []
  const release = setBrowserTelemetryTestHook(record => records.push(record))
  try {
    await observedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal: 'ok', event: 'ui.bundles.synced', attributes: { requested: 1, active: 1, slots: 3 } }, async (assert: Assertions) => {
      const slots = await syncUiBundles([previewBundle], undefined, browserObservation)
      assert.equal(slots.filter(slot => slot.slot === 'page').length, 2)
      assert.equal(slots.find(slot => slot.slot === 'card')?.target, 'home.activity')
      assert.ok(slots.every(slot => slot.bundleId === previewBundle.id))
    })
    await observedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal: 'ok', event: 'ui.bundles.synced', attributes: { requested: 0, active: 0, slots: 0 } }, async (assert: Assertions) => {
      await syncUiBundles([], undefined, browserObservation)
      assert.deepEqual(currentUiSlots(), [])
    })
  } finally { await syncUiBundles([], undefined, browserObservation); await telemetry.shutdown(); release() }
})

flowTest('one rejected extension does not prevent healthy sibling registration', { category: 'business' }, async flow => {
  const telemetry = setupTelemetry({ serviceName: 'ui-framework-failure-test' })
  const records: TelemetryRecord[] = []
  const release = setBrowserTelemetryTestHook(record => records.push(record))
  const broken = { id: 'broken-preview', version: '2.0.0', module: 'data:text/javascript,export const version="1.0.0";export default function(){}' }
  try {
    await observedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal: 'error', attributes: { requested: 2 } }, async (assert: Assertions) => {
      await assert.rejects(syncUiBundles([broken, previewBundle], undefined, browserObservation), /UI version mismatch/)
      assert.equal(currentUiSlots().filter(slot => slot.bundleId === previewBundle.id).length, 3)
      assert.match(uiBundleFailures().get(broken.id) ?? '', /UI version mismatch/)
    })
    await observedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal: 'ok', event: 'ui.bundles.synced', attributes: { requested: 0, active: 0, slots: 0 } }, async (assert: Assertions) => {
      await syncUiBundles([], undefined, browserObservation)
      assert.equal(uiBundleFailures().size, 0)
      assert.deepEqual(currentUiSlots(), [])
    })
  } finally { await syncUiBundles([], undefined, browserObservation); await telemetry.shutdown(); release() }
})

caseTest('registration rejects unsupported capabilities and impossible layouts before mounting', { category: 'unit', reason: 'Exercises the actual registration validator, including negative slot and field combinations.' }, async () => {
  const { validateUiContribution } = await import('../../../client/ui/src/contracts/ui-contributions.js')
  const base = { id: 'unknown', title: 'Unknown', slot: 'page' as const }
  for (const invalid of [
    { ...base, slot: 'command', command: 'anything' }, { ...base, slot: 'navigation', href: '#unknown' },
    { ...base, slot: 'new-unhosted-slot' }, { ...base, hostPage: 'agent', workspace: 'full' },
    { ...base, slot: 'settings', workspace: 'full' }, { ...base, region: 'additional' },
    { ...base, slot: 'card', target: 'unregistered.region' }, { ...base, hostPage: 'unregistered-page' },
    { ...base, when: { team: 'ignored-condition' } },
  ]) checkpoint.throws(() => validateUiContribution(invalid as never), /UI|host|workspace/)
})

caseTest('targeted UI fault variants are rejected by visibility context and editable lifecycle assertions', { category: 'harness', reason: 'Compiles small valid mutations of actual production modules and verifies the expected behavioral assertion fails; syntax/import failures cannot count as a killed mutant.' }, async () => {
  const { build } = await import('esbuild')
  const { readFile } = await import('node:fs/promises')
  const { resolve, dirname } = await import('node:path')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const compile = async (file: string, transform: (source: string) => string) => {
    const source = await readFile(file, 'utf8')
    const changed = transform(source)
    checkpoint.notEqual(changed, source, 'mutation must change its exact target')
    const compiled = await build({ stdin: { contents: changed, loader: 'ts', resolveDir: dirname(resolve(file)) }, bundle: true, write: false, format: 'esm', platform: 'browser' })
    return importFixtureModule(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`) as Promise<any>
  }
  const original = await import('../../../client/ui/src/page-registry.js')
  const contributions = [{ bundleId: 'unknown', id: 'p', slot: 'page' as const, title: 'p', hostPage: 'work', when: { team: 'required' as const } }]
  const page = builtinPages.find(p => p.id === 'work')!
  const visibility = (module: typeof original) => checkpoint.equal(module.resolveComposition(page, { path: 'work' }, contributions, { device: 'local', preview: false }).entries.length, 0, 'visibility must reject mounting')
  const local = (module: typeof original) => checkpoint.equal(module.resolveComposition(builtinPages.find(p => p.id === 'agent')!, { path: 'agent' }, [{ ...contributions[0], hostPage: 'agent', when: undefined }], { device: 'local', preview: false, teamId: 'owner' }).entries[0].context.teamId, undefined, 'local context must omit team ownership')
  visibility(original); local(original)
  const noWhen = await compile('framework/client/ui/src/page-registry.ts', source => source.replace('candidates.filter(item => visibleContribution(item, contextFor(item)))', 'candidates.filter(() => true)'))
  checkpoint.throws(() => visibility(noWhen), error => error instanceof Error && error.name === 'AssertionError' && error.message.includes('visibility must reject mounting'))
  const lostPolicy = await compile('framework/client/ui/src/page-registry.ts', source => source.replace("? { device: context.device, preview: context.preview, ...(item.hostTab ? { tab: item.hostTab } : {}) } : context", '? context : context'))
  checkpoint.throws(() => local(lostPolicy), error => error instanceof Error && error.name === 'AssertionError' && error.message.includes('local context must omit team ownership'))
  const edit = await import('../../../client/ui/src/edit-state.js')
  const lifecycle = (module: typeof edit) => {
    const editor = module.acquireEditor('alpha', 'instance')
    try { editor.setDirty(true); checkpoint.equal(module.hasDirtyEditors('beta'), false, 'unrelated bundles must update'); editor.setDirty(false); checkpoint.equal(module.hasDirtyEditors('alpha'), false, 'save must clear dirty') }
    finally { editor.release() }
  }
  lifecycle(edit)
  const global = await compile('framework/client/ui/src/edit-state.ts', source => source.replace("(bundleId === undefined || entry.bundleId === bundleId)", 'true'))
  checkpoint.throws(() => lifecycle(global), error => error instanceof Error && error.name === 'AssertionError' && error.message.includes('unrelated bundles must update'))
  const sticky = await compile('framework/client/ui/src/edit-state.ts', source => source.replace('entry.dirty = dirty', 'entry.dirty = entry.dirty || dirty'))
  checkpoint.throws(() => lifecycle(sticky), error => error instanceof Error && error.name === 'AssertionError' && error.message.includes('save must clear dirty'))
})

caseTest('missing page contributions describe unavailable capabilities without claiming empty data', { category: 'unit', reason: 'Server-rendered production states distinguish missing providers from empty business results without network or browser fixtures.' }, () => {
  const titles = new Set<string>()
  for (const id of ['home', 'agent-sessions', 'insights', 'members', 'team-settings', 'connections', 'subscriptions', 'resources', 'publications']) {
    const page = builtinPages.find(item => item.id === id)!
    const html = renderToStaticMarkup(createElement(CapabilityState, { page }))
    checkpoint.match(html, new RegExp(`${page.title}能力状态`))
    checkpoint.match(html, /尚未接入/)
    checkpoint.doesNotMatch(html, /等待业务插件接入|暂无局部扩展卡片|0 个|0 条/)
    const title = html.match(/<h3>(.*?)<\/h3>/)![1]
    checkpoint(!titles.has(title), `each unavailable page must retain its purpose: ${id}`)
    titles.add(title)
    checkpoint.doesNotMatch(html, /<a |<button|打开我的工作/, 'Presentation-only capability copy must not introduce new primary navigation')
  }
})

caseTest('region tabs preserve owner identity and filter by placement and visibility', { category: 'unit', reason: 'Resolves contributions without a shell or network.' }, () => {
  const first: OwnedSlot = { bundleId: 'a', id: 'report', title: 'Report', slot: 'region', target: 'demo.tabs', order: 2 }
  const second: OwnedSlot = { ...first, bundleId: 'b', order: 1, when: { team: 'required' } }
  const unordered: OwnedSlot = { bundleId: 'c', id: 'overview', title: 'Overview', slot: 'region', target: 'demo.tabs' }
  const slots: OwnedSlot[] = [first, { ...first, id: 'other', target: 'demo.other' }, second, unordered,
    { ...first, id: 'preview', when: { previewOnly: true } }]
  const context = { device: 'local' as const, preview: false }
  const initial = resolveRegionTabs(slots, 'demo.tabs', context)
  checkpoint.deepEqual(initial.map(tab => tab.item), [unordered, first])
  checkpoint.deepEqual(initial.map(({ key, title, bundleId, contributionId, order }) => ({ key, title, bundleId, contributionId, order })), [
    { key: 'extension:c:overview', title: 'Overview', bundleId: 'c', contributionId: 'overview', order: undefined },
    { key: 'extension:a:report', title: 'Report', bundleId: 'a', contributionId: 'report', order: 2 },
  ])
  checkpoint.equal(Object.hasOwn(initial[0], 'order'), false)
  const tabs = resolveRegionTabs(slots, 'demo.tabs', { ...context, teamId: 'selected' })
  checkpoint.deepEqual(tabs.map(tab => tab.key), ['extension:c:overview', 'extension:b:report', 'extension:a:report'])
  checkpoint.deepEqual(tabs.map(tab => [tab.bundleId, tab.contributionId, tab.order]), [
    ['c', 'overview', undefined],
    ['b', 'report', 1],
    ['a', 'report', 2],
  ])
  checkpoint.deepEqual(tabs.map(tab => tab.item), [unordered, second, first])
  checkpoint.deepEqual(resolveRegionTabs([], 'demo.tabs', context), [])
})

caseTest('page header regions respect route visibility and reject competing providers', { category: 'unit', reason: 'Exercises the generic API 6 chrome resolver including absence, preview-only tools and provider conflicts.' }, () => {
  const page = builtinPages.find(item => item.id === 'projects')!
  const header: OwnedSlot = { id: 'header', bundleId: 'provider', slot: 'region', target: 'header.projects', title: 'Context' }
  checkpoint.equal(resolvePageHeader(page, [header], context).entries[0].item, header)
  checkpoint.equal(resolvePageHeader(builtinPages[0], [header], context).entries.length, 0)
  checkpoint.equal(resolvePageHeader(page, [{ ...header, when: { previewOnly: true } }], { ...context, preview: false }).entries.length, 0)
  checkpoint.match(resolvePageHeader(page, [header, { ...header, bundleId: 'other' }], context).issue!, /冲突/)
  checkpoint.equal(resolvePageHeader(page, [header], context, 'header-actions').entries.length, 0)
  const pluginPageSlot: OwnedSlot = { id: 'guide-page', bundleId: 'user-guide', slot: 'page', title: '使用指南' }
  const pluginPage = registeredPages([pluginPageSlot], context).find(item => item.id === 'user-guide:guide-page')!
  const pluginHeader: OwnedSlot = { id: 'guide-header', bundleId: 'user-guide', slot: 'region', target: 'header.user-guide.guide-page', title: '使用指南顶栏' }
  const pluginActions: OwnedSlot = { id: 'guide-actions', bundleId: 'user-guide', slot: 'region', target: 'header-actions.user-guide.guide-page', title: '使用指南操作' }
  checkpoint.equal(resolvePageHeader(pluginPage, [pluginHeader, pluginActions], context).entries[0].item, pluginHeader)
  checkpoint.equal(resolvePageHeader(pluginPage, [pluginHeader, pluginActions], context, 'header-actions').entries[0].item, pluginActions)
})

caseTest('API 7 keeps hidden routes and isolates providers by host tab', { category: 'unit', reason: 'Exercises route admission, tab-specific conflicts and local context isolation for migrated pages.' }, async () => {
  const { validateUiContribution } = await import('../../../client/ui/src/contracts/ui-contributions.js')
  const records: OwnedSlot = { bundleId: 'records', id: 'records', title: 'Records', slot: 'page', hostPage: 'agent-sessions', hostTab: 'records' }
  const sync: OwnedSlot = { ...records, bundleId: 'sync', id: 'sync', hostTab: 'sync' }
  const hidden: OwnedSlot = { bundleId: 'records', id: 'old', title: 'Old', slot: 'page', navigation: 'hidden' }
  for (const { bundleId: _bundle, ...slot } of [records, sync, hidden]) validateUiContribution(slot, '7')
  checkpoint.throws(() => validateUiContribution({ id: 'old', title: 'Old', slot: 'page', navigation: 'hidden' }, '6'), /API 7/)
  checkpoint.throws(() => validateUiContribution({ id: 'bad', title: 'Bad', slot: 'page', hostPage: 'agent-sessions', hostTab: 'unknown' }, '7'), /Unknown host tab/)
  const pages = registeredPages([records, sync, hidden], context)
  const legacy = pages.find(page => page.contribution === hidden)!
  checkpoint.equal(legacy.navigation, 'hidden')
  checkpoint.equal(resolveComposition(legacy, { path: legacy.route }, [hidden], context).entries[0].item, hidden)
  const page = pages.find(page => page.id === 'agent-sessions')!
  for (const tab of [undefined, 'records', 'sync']) {
    const composition = resolveComposition(page, { path: page.id, tab }, [records, sync], { ...context, projectId: 'private', objectId: 'private' })
    checkpoint.equal(composition.entries.length, 1)
    checkpoint.equal(composition.entries[0].item, tab === 'sync' ? sync : records)
    checkpoint.deepEqual(composition.entries[0].context, { device: 'local', preview: true, tab: tab ?? 'records' })
  }
  checkpoint.match(resolveComposition(page, { path: page.id, tab: 'bad' }, [records, sync], context).issue!, /页签不存在/)
  checkpoint.match(resolveComposition(page, { path: page.id }, [records, { ...records, bundleId: 'competitor' }, sync], context).issue!, /冲突/)
  checkpoint.equal(resolveComposition(page, { path: page.id, tab: 'sync' }, [records, { ...records, bundleId: 'competitor' }, sync], context).entries.length, 1)
})

caseTest('shipped structural UI contributions match their manifests and advertised API', { category: 'unit', reason: 'Builds the actual browser entrypoints to catch manifest/module mismatches that would prevent installed plugins from mounting.' }, async () => {
  const { readFile } = await import('node:fs/promises')
  const { build } = await import('esbuild')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { validateUiContribution } = await import('../../../client/ui/src/contracts/ui-contributions.js')
  for (const path of ['domain/code-attribution', 'domain/data-access', 'domain/data-platform', 'domain/session-management', 'domain/team-collaboration', 'foundation/team-groups']) {
    const manifest = JSON.parse(await readFile(`business/${path}/manifest.json`, 'utf8')).client
    const result = await build({ entryPoints: [`business/${path}/src/client/ui/index.ts`], bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"test"', 'process.env.NODE_ENV': '"production"' } })
    const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
    checkpoint.equal(module.uiApi, manifest.uiApi, path)
    const byId = <T extends { id: string }>(items: T[]) => [...items].sort((left, right) => left.id.localeCompare(right.id))
    checkpoint.deepEqual(byId(module.contributions), byId(manifest.contributions), path)
    for (const contribution of module.contributions) validateUiContribution(contribution, module.uiApi)
  }
})
