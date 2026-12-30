// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { theme as antdTheme } from 'antd'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { createPluginContext, rollbackWithCleanup } from '../../../shared/plugin-contracts/plugin-context.js'
import { designSystemCss } from '../../../client/ui/src/design-system.js'
import { teamsTheme } from '../../../client/ui/src/theme.js'
import {
  THIRD_PARTY_HOST_API,
  THIRD_PARTY_SOURCE_KIND,
  createPluginHttpError,
  defineClientPlugin,
  defineThirdPartyManifest,
} from '../../../sdk/src/index.js'
import {
  UI_TOKENS,
  createPluginBrowserClient,
  createTeamsAntdThemeConfig,
  defaultUiPalette,
  isUiPaletteId,
  uiPaletteIds,
  uiPaletteLabels,
  uiClasses,
  uiVar,
} from '../../../sdk/src/ui.js'
import {
  EXTERNAL_RECORDS_CAPABILITY,
  EXTERNAL_RECORDS_DISPATCH_ACTIONS,
  defineExternalRecordsProvider,
  externalRecordNotFound,
  externalRecordsLoginRequired,
  externalRecordsManifestDefaults,
} from '../../../sdk/src/external-records.js'
import {
  IM_CHANNEL_CAPABILITY,
  IMChannelError,
  decodeIMCursor,
  defineIMChannelProvider,
  encodeIMCursor,
  hasIMCapability,
  imChannelManifestDefaults,
  imConversationKey,
  imMessageKey,
  readIMChannelErrorKind,
} from '../../../sdk/src/im-channel.js'
import {
  buildTerminalWebSocketPath,
  isValidTerminalId,
  isValidTerminalTicket,
  terminalRoute,
} from '../../../sdk/src/terminal.js'
import {
  createMockPluginHarness,
  validateThirdPartyManifest,
  validateThirdPartyPackageJson,
  verifyExternalRecordsProvider,
  verifyIMChannelProvider,
} from '../../../sdk/src/testing.js'

const execFileAsync = promisify(execFile)
const repoRoot = resolve(import.meta.dirname, '../../../..')
const sdkDir = resolve(repoRoot, 'framework/sdk')

caseTest('root SDK defines Host API 6 third-party manifests, plugins and structured Worker errors', {
  category: 'unit',
  reason: 'Verifies the universal non-datasource plugin root entry, lifecycle mount/dispose and structured HTTP error validation.',
}, async () => {
  const manifest = defineThirdPartyManifest({
    id: 'sample-tool',
    version: '1.2.3',
    business: 'business.js',
    contract: 'contract.js',
    ui: 'ui.js',
    uiApi: '2',
    contributions: [{ id: 'main-page', slot: 'page', title: 'Sample Tool', icon: 'appstore' }],
  })
  checkpoint.equal(manifest.hostApi, THIRD_PARTY_HOST_API)
  checkpoint.equal(manifest.sourceKind, THIRD_PARTY_SOURCE_KIND)
  checkpoint.deepEqual(manifest.pluginScope, { layer: 'business', id: 'sample-tool' })
  checkpoint.equal(validateThirdPartyManifest(manifest).id, 'sample-tool')

  const order: string[] = []
  const entry = defineClientPlugin({
    id: 'sample-tool',
    version: '1.2.3',
    setup(ctx, config) {
      const log = ctx.logger('sample-tool')
      ctx.effect(() => () => {
        order.push('first')
        log.info('cleaned')
      }, 'first')
      ctx.effect(() => async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
        order.push('second')
      }, 'second')
      return {
        async call(input) {
          log.info('called', input)
          return { ok: true, dataDir: config.dataDir }
        },
      }
    },
  })

  const harness = createMockPluginHarness({ dataDir: '/tmp/sample-tool-data' })
  const service = await harness.mount(entry, 'sample-tool', '1.2.3')
  const reply = await service.call({ action: 'ping' }, undefined)
  checkpoint.deepEqual(reply, { ok: true, dataDir: '/tmp/sample-tool-data' })
  await harness.dispose()
  checkpoint.deepEqual(order, ['second', 'first'])
  checkpoint.ok(harness.logs.some(item => item.scope === 'sample-tool' && item.args[0] === 'cleaned'))

  const multiErrorHarness = createMockPluginHarness()
  const failingEntry = defineClientPlugin({
    id: 'failing-tool',
    version: '1.0.0',
    setup(ctx) {
      ctx.effect(() => () => { throw new Error('cleanup-one') })
      ctx.effect(() => () => { throw new Error('cleanup-two') })
      return { async call() { return true } }
    },
  })
  await multiErrorHarness.mount(failingEntry, 'failing-tool', '1.0.0')
  await checkpoint.rejects(
    () => multiErrorHarness.dispose(),
    (error: unknown) => error instanceof AggregateError && error.errors.length === 2,
  )

  const httpError = createPluginHttpError(404, 'item-not-found', 'missing item')
  checkpoint.equal(httpError.status, 404)
  checkpoint.equal(httpError.code, 'item-not-found')
  checkpoint.throws(() => createPluginHttpError(200, 'ok', 'not an error'), /400 and 599/)
  checkpoint.throws(() => createPluginHttpError(400, '', 'bad code'), /non-empty identifier/)
})

caseTest('UI SDK tokens and pure Antd theme config stay aligned with host design-system and theme', {
  category: 'unit',
  reason: 'Guarantees zero drift between @icode-teams/plugin-sdk/ui tokens/palette and the Teams client UI design system.',
}, async () => {
  const lightBlock = designSystemCss.match(/:root\{([^}]*)\}/)?.[1] ?? ''
  const darkBlock = designSystemCss.match(/:root\[data-theme='dark'\]\{([^}]*)\}/)?.[1] ?? ''
  const declaredLight = new Set([...lightBlock.matchAll(/(--ui-[a-z0-9-]+)\s*:/g)].map(match => match[1]))
  const declaredDark = new Set([...darkBlock.matchAll(/(--ui-[a-z0-9-]+)\s*:/g)].map(match => match[1]))

  for (const token of Object.values(UI_TOKENS.color)) {
    checkpoint.ok(declaredLight.has(token), `light theme defines ${token}`)
    checkpoint.ok(declaredDark.has(token), `dark theme defines ${token}`)
  }
  for (const token of Object.values(UI_TOKENS.shadow)) {
    checkpoint.ok(declaredLight.has(token), `light theme defines ${token}`)
    checkpoint.ok(declaredDark.has(token), `dark theme defines ${token}`)
  }
  for (const token of [
    ...Object.values(UI_TOKENS.typography),
    ...Object.values(UI_TOKENS.space),
    ...Object.values(UI_TOKENS.radius),
  ]) {
    checkpoint.ok(declaredLight.has(token), `root defines ${token}`)
  }

  checkpoint.equal(uiVar(UI_TOKENS.color.surface), 'var(--ui-color-surface)')
  checkpoint.equal(uiVar(UI_TOKENS.radius.card, '12px'), 'var(--ui-radius-card, 12px)')
  checkpoint.equal(uiClasses.form, 'ui-form')
  checkpoint.equal(uiClasses.buttonPrimary, 'ui-button-primary')

  checkpoint.deepEqual(createTeamsAntdThemeConfig('light', antdTheme), teamsTheme('light'))
  checkpoint.deepEqual(createTeamsAntdThemeConfig('dark', antdTheme), teamsTheme('dark'))
  checkpoint.equal(createTeamsAntdThemeConfig('light').algorithm, undefined)
  for (const palette of uiPaletteIds) {
    checkpoint.deepEqual(createTeamsAntdThemeConfig('light', antdTheme, palette), teamsTheme('light', palette))
    checkpoint.deepEqual(createTeamsAntdThemeConfig('dark', antdTheme, palette), teamsTheme('dark', palette))
  }
  checkpoint.ok(isUiPaletteId('sumi') && !isUiPaletteId('unknown'))
  checkpoint.equal(uiPaletteLabels[defaultUiPalette], '紫藤')

  const seenRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    seenRequests.push({ url, headers, body: String(init?.body ?? '') })
    if (url.endsWith('/api/browser-session')) {
      return new Response(JSON.stringify({ csrfToken: 'csrf-token-123' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/ticket')) {
      return new Response(JSON.stringify({ result: { ticket: 'A'.repeat(43), expiresAt: 123456 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ result: { echoed: JSON.parse(String(init?.body ?? '{}')) } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const client = createPluginBrowserClient('sample-tool', { fetch: fakeFetch })
  const callRes = await client.call<{ echoed: { action: string } }>({ action: 'status' })
  checkpoint.deepEqual(callRes, { echoed: { action: 'status' } })
  checkpoint.equal(seenRequests[1]?.headers['x-icode-csrf'], 'csrf-token-123')

  const boundIdentity = { contractVersion: 1 as const, subject: 'user-1', serviceBindingId: `sha256:${'a'.repeat(64)}` }
  await client.callBound({ action: 'save' }, boundIdentity)
  checkpoint.equal(seenRequests[3]?.url, '/api/bundles/sample-tool/call-bound')
  checkpoint.equal(seenRequests[3]?.headers['x-icode-expected-identity'], JSON.stringify(boundIdentity))

  const ticket = await client.issueTerminalTicket('term_1')
  checkpoint.equal(ticket.ticket, 'A'.repeat(43))
  checkpoint.throws(() => createPluginBrowserClient('Invalid_ID'), /invalid Teams pluginId/)
})

caseTest('external-records SDK dispatcher and conformance kit verify compliant providers and reject violations', {
  category: 'unit',
  reason: 'Ensures defineExternalRecordsProvider and verifyExternalRecordsProvider enforce the exact Teams external-records-v1 host contract.',
}, async () => {
  const defaults = externalRecordsManifestDefaults()
  checkpoint.deepEqual(defaults.capabilities, [EXTERNAL_RECORDS_CAPABILITY])
  checkpoint.deepEqual(defaults.dispatchActions, [...EXTERNAL_RECORDS_DISPATCH_ACTIONS])

  const provider = defineExternalRecordsProvider({
    descriptor: {
      displayName: 'Acme Tickets',
      itemLabel: 'Ticket',
      match: { keyPrefixes: ['ACME'], urlHosts: ['tickets.acme.internal'] },
      views: [{ key: 'mine', label: 'My Tickets', default: true }],
      sections: [{ key: 'comments', label: 'Comments' }],
    },
    listSources: () => [
      { key: 'acme-prod', name: 'Acme Prod', status: 'authenticated' },
      { key: 'acme-anon', name: 'Acme Anon', status: 'anonymous' },
    ],
    listItems: req => {
      if (req.sourceKey === 'acme-anon') return externalRecordsLoginRequired(req.sourceKey)
      return {
        items: [{
          key: 'ACME-42',
          title: 'Fix login redirect',
          url: 'https://tickets.acme.internal/browse/ACME-42',
          status: 'Open',
          badge: { text: 'High', tone: 'warning' },
          owner: 'Alice',
        }],
        hasMore: false,
        total: 1,
      }
    },
    getItem: req => {
      if (req.key !== 'ACME-42') throw externalRecordNotFound(req.key)
      return {
        key: 'ACME-42',
        title: 'Fix login redirect',
        url: 'https://tickets.acme.internal/browse/ACME-42',
        status: 'Open',
        attributes: [{ label: 'Severity', value: 'Major' }],
      }
    },
    listSection: req => {
      if (req.sectionKey !== 'comments') throw externalRecordNotFound(req.sectionKey)
      return {
        items: [{ id: 'c1', author: 'Bob', body: 'Reproduced locally', timestamp: '2026-11-28T10:00:00Z' }],
        total: 1,
      }
    },
  })

  const report = await verifyExternalRecordsProvider(provider, {
    sampleSourceKey: 'acme-prod',
    sampleKey: 'ACME-42',
    missingKey: 'ACME-99999',
    unauthenticatedSourceKey: 'acme-anon',
    sampleLink: {
      title: 'ACME-42 · Fix login redirect',
      url: 'https://tickets.acme.internal/browse/ACME-42',
      expectedKey: 'ACME-42',
    },
  })
  checkpoint.equal(report.descriptor.displayName, 'Acme Tickets')
  checkpoint.deepEqual(report.verifiedSections, ['comments'])
  checkpoint.equal(report.checkedNotFound, true)
  checkpoint.equal(report.checkedLoginRequired, true)
  checkpoint.equal(report.checkedLinkMatch, true)

  await checkpoint.rejects(
    () => provider({ action: 'datasource.unknown' }, undefined),
    (error: Error & { status?: number; code?: string }) => error.status === 400 && error.code === 'invalid-input',
  )

  const brokenProvider = defineExternalRecordsProvider({
    descriptor: {
      displayName: 'Broken',
      itemLabel: 'Item',
      match: { keyPrefixes: ['BRK'] },
    },
    listSources: () => [{ key: 's1', name: 'S1', status: 'authenticated' }],
    listItems: () => ({
      items: [{ key: 'BRK-1', title: 'Bad URL', url: 'https://user:pass@evil.example/BRK-1' }],
      hasMore: false,
    }),
    getItem: () => ({ key: 'BRK-1', title: 'Bad', url: '', attributes: [] }),
  })
  await checkpoint.rejects(
    () => verifyExternalRecordsProvider(brokenProvider),
    /不受支持的 URL 协议或凭据/,
  )
})

caseTest('terminal SDK helpers and third-party manifest/package validators enforce Teams admission rules', {
  category: 'unit',
  reason: 'Verifies terminal WebSocket URL encoding round-trip and Host API 6 / npm market admission validation.',
}, async () => {
  const ticket = 'B'.repeat(43)
  checkpoint.equal(isValidTerminalId('session_01'), true)
  checkpoint.equal(isValidTerminalId('../bad'), false)
  checkpoint.equal(isValidTerminalTicket(ticket), true)
  checkpoint.equal(isValidTerminalTicket('short'), false)

  const rawPath = buildTerminalWebSocketPath('sample-terminal', 'session_01', ticket, 'raw')
  checkpoint.deepEqual(terminalRoute(rawPath), {
    bundleId: 'sample-terminal',
    terminalId: 'session_01',
    ticket,
    transport: 'raw',
  })
  const eioPath = buildTerminalWebSocketPath('sample-terminal', 'session_01', ticket, 'engineio-websocket')
  checkpoint.deepEqual(terminalRoute(eioPath), {
    bundleId: 'sample-terminal',
    terminalId: 'session_01',
    ticket,
    transport: 'engineio-websocket',
  })

  const terminalManifest = JSON.parse(await readFile(resolve(repoRoot, 'business/third-party/fixtures/terminal.json'), 'utf8'))
  const terminalPkg = {
    name: '@teams-user-00000000-0000-0000-0000-000000000001/sample-terminal',
    version: '0.1.0',
    icodeTeams: { manifest: 'dist/manifest.json' },
  }
  checkpoint.equal(validateThirdPartyManifest(terminalManifest).id, 'sample-terminal')
  checkpoint.equal(validateThirdPartyPackageJson(terminalPkg, terminalManifest).manifestPath, 'dist/manifest.json')

  checkpoint.throws(() => validateThirdPartyManifest({
    ...terminalManifest,
    capabilities: [EXTERNAL_RECORDS_CAPABILITY],
    dispatchActions: ['datasource.describe'],
  }), /requires dispatchActions to include/)

  checkpoint.throws(() => validateThirdPartyPackageJson({
    name: 'unscoped-plugin',
    version: '1.0.0',
    icodeTeams: { manifest: 'dist/manifest.json' },
  }), /@teams-user-<uuid>/)

  checkpoint.throws(() => validateThirdPartyPackageJson({
    name: '@teams-user-00000000-0000-0000-0000-000000000001/demo',
    version: '2.0.0',
    icodeTeams: { manifest: 'dist/manifest.json' },
  }, { version: '1.0.0' }), /must match manifest\.version/)
})

caseTest('packed @icode-teams/plugin-sdk tarball installs cleanly in an isolated consumer for ESM and TypeScript', {
  category: 'unit',
  reason: 'Proves the built npm package resolves all five subpath exports (runtime JS + .d.ts) with zero external dependencies.',
}, async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'icode-plugin-sdk-pack-'))
  try {
    const stagedSdkDir = join(sandbox, 'sdk-pkg')
    await execFileAsync(process.execPath, [resolve(sdkDir, 'scripts/build.mjs'), '--quiet', '--package-dir', stagedSdkDir], { cwd: repoRoot })

    const npmCli = process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      : join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')
    const { stdout: packOut } = await execFileAsync(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', sandbox], {
      cwd: stagedSdkDir,
      maxBuffer: 10 * 1024 * 1024,
    })
    const packed = JSON.parse(packOut) as Array<{ filename: string }>
    const tarball = join(sandbox, packed[0]!.filename)

    const consumerDir = join(sandbox, 'consumer')
    const installedPkgDir = join(consumerDir, 'node_modules/@icode-teams/plugin-sdk')
    await mkdir(installedPkgDir, { recursive: true })
    await execFileAsync('tar', ['-xzf', tarball, '--strip-components=1', '-C', installedPkgDir])

    await writeFile(join(consumerDir, 'package.json'), JSON.stringify({
      name: 'external-consumer',
      version: '0.0.1',
      private: true,
      type: 'module',
    }, null, 2))

    await writeFile(join(consumerDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        types: [],
      },
      include: ['check.ts'],
    }, null, 2))

    await writeFile(join(consumerDir, 'check.ts'), `
import { defineClientPlugin, defineThirdPartyManifest } from '@icode-teams/plugin-sdk'
import { UI_TOKENS, uiVar, createTeamsAntdThemeConfig } from '@icode-teams/plugin-sdk/ui'
import { defineExternalRecordsProvider, externalRecordsManifestDefaults, externalRecordNotFound } from '@icode-teams/plugin-sdk/external-records'
import { buildTerminalWebSocketPath } from '@icode-teams/plugin-sdk/terminal'
import { createMockPluginHarness, validateThirdPartyManifest, verifyExternalRecordsProvider } from '@icode-teams/plugin-sdk/testing'

const manifest = defineThirdPartyManifest({
  id: 'ext-demo',
  version: '0.1.0',
  business: 'business.js',
  contract: 'contract.js',
  ...externalRecordsManifestDefaults(),
})
validateThirdPartyManifest(manifest)

const call = defineExternalRecordsProvider({
  descriptor: {
    displayName: 'Ext Demo',
    itemLabel: 'Item',
    match: { keyPrefixes: ['EXT'] },
  },
  listSources: () => [{ key: 'prod', name: 'Prod', status: 'authenticated' }],
  listItems: () => ({ items: [{ key: 'EXT-1', title: 'Hello', url: 'https://ext.example/EXT-1' }], hasMore: false }),
  getItem: req => {
    if (req.key !== 'EXT-1') throw externalRecordNotFound(req.key)
    return { key: 'EXT-1', title: 'Hello', url: 'https://ext.example/EXT-1', attributes: [] }
  },
})

export const entry = defineClientPlugin({ id: 'ext-demo', version: '0.1.0', setup: () => ({ call }) })
export const surfaceCss = uiVar(UI_TOKENS.color.surface)
export const lightTheme = createTeamsAntdThemeConfig('light')
export const wsPath = buildTerminalWebSocketPath('ext-demo', 't1', 'C'.repeat(43))

export async function runSmoke() {
  const harness = createMockPluginHarness()
  const svc = await harness.mount(entry, 'ext-demo', '0.1.0')
  const report = await verifyExternalRecordsProvider(svc.call, { sampleSourceKey: 'prod', sampleKey: 'EXT-1', missingKey: 'EXT-404' })
  await harness.dispose()
  return report.descriptor.displayName
}
`)

    const tscBin = resolve(repoRoot, 'node_modules/typescript/bin/tsc')
    await execFileAsync(process.execPath, [tscBin, '-p', join(consumerDir, 'tsconfig.json')], { cwd: consumerDir })

    const runtimeScript = join(consumerDir, 'runtime.mjs')
    await writeFile(runtimeScript, `
import assert from 'node:assert/strict'
import { defineClientPlugin, defineThirdPartyManifest } from '@icode-teams/plugin-sdk'
import { UI_TOKENS, uiVar, createTeamsAntdThemeConfig } from '@icode-teams/plugin-sdk/ui'
import { defineExternalRecordsProvider, externalRecordsManifestDefaults, externalRecordNotFound } from '@icode-teams/plugin-sdk/external-records'
import { defineIMChannelProvider, imChannelManifestDefaults, IMChannelError } from '@icode-teams/plugin-sdk/im-channel'
import { buildTerminalWebSocketPath, terminalRoute } from '@icode-teams/plugin-sdk/terminal'
import { createMockPluginHarness, validateThirdPartyManifest, verifyExternalRecordsProvider, verifyIMChannelProvider } from '@icode-teams/plugin-sdk/testing'

const manifest = defineThirdPartyManifest({
  id: 'ext-demo',
  version: '0.1.0',
  business: 'business.js',
  contract: 'contract.js',
  ...externalRecordsManifestDefaults(),
})
validateThirdPartyManifest(manifest)
assert.equal(uiVar(UI_TOKENS.color.primary), 'var(--ui-color-primary)')
assert.equal(createTeamsAntdThemeConfig('dark').token.colorPrimary, '#bd9ff2')
assert.equal(createTeamsAntdThemeConfig('dark', undefined, 'nightfall').token.colorPrimary, '#edbb64')
assert.equal(terminalRoute(buildTerminalWebSocketPath('ext-demo', 't1', 'C'.repeat(43)))?.bundleId, 'ext-demo')

const call = defineExternalRecordsProvider({
  descriptor: { displayName: 'Ext Demo', itemLabel: 'Item', match: { keyPrefixes: ['EXT'] } },
  listSources: () => [{ key: 'prod', name: 'Prod', status: 'authenticated' }],
  listItems: () => ({ items: [{ key: 'EXT-1', title: 'Hello', url: 'https://ext.example/EXT-1' }], hasMore: false }),
  getItem: req => {
    if (req.key !== 'EXT-1') throw externalRecordNotFound(req.key)
    return { key: 'EXT-1', title: 'Hello', url: 'https://ext.example/EXT-1', attributes: [] }
  },
})
const harness = createMockPluginHarness()
const svc = await harness.mount(defineClientPlugin({ id: 'ext-demo', version: '0.1.0', setup: () => ({ call }) }), 'ext-demo', '0.1.0')
const report = await verifyExternalRecordsProvider(svc.call, { sampleSourceKey: 'prod', sampleKey: 'EXT-1', missingKey: 'EXT-404' })
assert.equal(report.checkedNotFound, true)
await harness.dispose()

const imManifest = defineThirdPartyManifest({
  id: 'im-demo',
  version: '0.1.0',
  business: 'business.js',
  contract: 'contract.js',
  ...imChannelManifestDefaults(['im.message.send']),
})
validateThirdPartyManifest(imManifest)
const imCall = defineIMChannelProvider({
  descriptor: {
    channel: 'demo-im',
    pluginId: 'im-demo',
    execution: 'client',
    authModel: 'user-interactive',
    capabilities: ['connection.probe', 'message.send'],
  },
  probe: () => ({ state: 'ready', channel: 'demo-im', connectionId: 'local', identity: { kind: 'user', id: 'u1' }, checkedAtMs: Date.now() }),
  send: req => ({ channel: 'demo-im', connectionId: 'local', target: req.target, deliveryState: 'sent', messageIds: ['90071992547409931'] }),
})
const imHarness = createMockPluginHarness()
const imSvc = await imHarness.mount(defineClientPlugin({ id: 'im-demo', version: '0.1.0', setup: () => ({ call: imCall }) }), 'im-demo', '0.1.0')
const imReport = await verifyIMChannelProvider(imSvc.call, { sampleSend: { target: { type: 'group', id: 'g1' }, text: 'hi' } })
assert.equal(imReport.descriptor.channel, 'demo-im')
assert.equal(imReport.checkedUnsupportedAction, true)
assert.equal(imReport.checkedInvalidCommand, true)
assert.equal(new IMChannelError('rate-limited', 'slow down').code, 'im.rate-limited')
await imHarness.dispose()
console.log('PACKED_SDK_OK')
`)
    const { stdout } = await execFileAsync(process.execPath, [runtimeScript], { cwd: consumerDir })
    checkpoint.equal(stdout.trim(), 'PACKED_SDK_OK')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})

caseTest('DisposableScope and PluginContext preserve error ownership, rollback aggregation, and inactive-scope safety', {
  category: 'unit',
  reason: 'Verifies provide() does not mutate _services on disposed scope, unawaited async rejections route to onAsyncError, and rollbackWithCleanup preserves both errors.',
}, async () => {
  const asyncErrors: Array<{ label: string; message: string }> = []
  const runtime = createPluginContext({
    onAsyncError: (error, label) => {
      asyncErrors.push({ label, message: error instanceof Error ? error.message : String(error) })
    },
  })

  runtime.ctx.effect(async () => {
    await Promise.resolve()
    throw new Error('unawaited-setup-boom')
  }, 'unawaited-effect')
  await new Promise(resolve => setTimeout(resolve, 20))
  checkpoint.equal(asyncErrors.length, 1)
  checkpoint.deepEqual(asyncErrors[0], { label: 'unawaited-effect', message: 'unawaited-setup-boom' })
  checkpoint.equal(runtime.report().completed.length, 0)

  await runtime.dispose()

  checkpoint.throws(() => runtime.ctx.provide('late-service', { ok: true }), /inactive plugin scope/)
  checkpoint.equal(runtime.getService('late-service'), undefined)

  await checkpoint.rejects(
    () => rollbackWithCleanup(new Error('primary-boom'), [() => { throw new Error('rollback-boom') }], 'combined failed'),
    (error: Error) => error instanceof AggregateError && error.message.includes('primary-boom') && error.message.includes('rollback-boom'),
  )
})

caseTest('IM channel SDK enforces im-channel-v1 manifest rules, provider dispatch, cursor scoping and conformance kit', {
  category: 'unit',
  reason: 'Verifies @icode-teams/plugin-sdk/im-channel and verifyIMChannelProvider for intranet/third-party IM plugins without any channel-specific dependencies.',
}, async () => {
  const manifest = defineThirdPartyManifest({
    id: 'demo-im-channel',
    version: '1.0.0',
    business: 'business.js',
    contract: 'contract.js',
    ...imChannelManifestDefaults(['im.message.send', 'im.message.history']),
  })
  checkpoint.deepEqual(manifest.capabilities, [IM_CHANNEL_CAPABILITY])
  checkpoint.equal(validateThirdPartyManifest(manifest).id, 'demo-im-channel')

  checkpoint.throws(
    () => validateThirdPartyManifest({ ...manifest, dispatchActions: ['im.capabilities.get'] }),
    /requires dispatchActions to include: im\.connection\.probe/,
  )
  checkpoint.throws(
    () => validateThirdPartyManifest({ ...manifest, dispatchActions: ['im.capabilities.get', 'im.connection.probe', 'im.bogus'] }),
    /unknown IM dispatchActions/,
  )

  const bigId = '12345678901234567890122'
  checkpoint.notEqual(
    imMessageKey({ channel: 'welink', connectionId: 'local', conversationId: 'g1', messageId: bigId }),
    imMessageKey({ channel: 'feishu', connectionId: 'local', conversationId: 'g1', messageId: bigId }),
  )
  checkpoint.notEqual(
    imConversationKey({ channel: 'welink', connectionId: 'a:b', conversationId: 'c' }),
    imConversationKey({ channel: 'welink', connectionId: 'a', conversationId: 'b:c' }),
  )
  checkpoint.throws(
    () => encodeIMCursor({ channel: 'demo', connectionId: 'local', conversationId: 'g1', direction: 'older', token: '页'.repeat(256) }),
    (error: unknown) => readIMChannelErrorKind(error) === 'invalid-request',
  )
  const cursor = encodeIMCursor({ channel: 'demo', connectionId: 'local', conversationId: 'g1', direction: 'older', token: bigId })
  checkpoint.equal(decodeIMCursor(cursor, { channel: 'demo', connectionId: 'local', conversationId: 'g1', direction: 'older' }).token, bigId)
  checkpoint.throws(
    () => decodeIMCursor(cursor, { channel: 'demo', connectionId: 'local', conversationId: 'g1', direction: 'newer' }),
    (error: unknown) => readIMChannelErrorKind(error) === 'invalid-request',
  )

  const call = defineIMChannelProvider({
    descriptor: {
      channel: 'demo',
      pluginId: 'demo-im-channel',
      execution: 'client',
      authModel: 'user-interactive',
      capabilities: ['connection.probe', 'message.send'],
    },
    probe: () => ({ state: 'ready', channel: 'demo', connectionId: 'local', identity: { kind: 'user', id: 'alice' }, checkedAtMs: 1730000000000 }),
    send: req => ({ channel: 'demo', connectionId: 'local', target: req.target, deliveryState: 'sent', messageIds: [bigId] }),
    managementCall: input => ({ managed: true, input }),
  })
  checkpoint.equal(hasIMCapability({ capabilities: ['connection.probe', 'message.send'] }, 'message.send'), true)
  checkpoint.equal(hasIMCapability({ capabilities: ['connection.probe', 'message.send'] }, 'history.window'), false)

  const report = await verifyIMChannelProvider(call, {
    sampleSend: { target: { type: 'group', id: 'g1' }, text: 'hello' },
  })
  checkpoint.equal(report.descriptor.channel, 'demo')
  checkpoint.equal(report.connectionStatus.state, 'ready')
  checkpoint.deepEqual(report.sendResult?.messageIds, [bigId])

  await checkpoint.rejects(
    () => call({ action: 'im.message.history', target: { type: 'group', id: 'g1' }, direction: 'older', limit: 10 }, undefined),
    (error: unknown) => readIMChannelErrorKind(error) === 'unsupported',
  )
  checkpoint.deepEqual(await call({ action: 'demo.cli.status' }, undefined), { managed: true, input: { action: 'demo.cli.status' } })
  const err = new IMChannelError('rate-limited', '429 throttled', { channel: 'demo', providerCode: '429' })
  checkpoint.equal(readIMChannelErrorKind({ code: err.code, message: err.message }), 'rate-limited')
})
