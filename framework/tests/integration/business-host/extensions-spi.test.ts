// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import type { ServerArtifact } from '../../../../operations/applications/deployment/contracts/server-artifact.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { applySideloadedServerBundles } from '../../../service/business-host/src/runtime/sideload.js'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { loadSideloadClientBundles } from '../../../shared/plugin-sideload/sideload.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import {
  checkedExtensionRegistrySnapshot,
  checkedPluginExtensionsDeclaration,
  createExtensionRegistry,
  hasDefinedExtensionContract,
  hasMatchingExtensionContract,
  type ExtensionRegistrySnapshot,
} from '../../../shared/plugin-contracts/extensions.js'
import { createPluginContext } from '../../../shared/plugin-contracts/plugin-context.js'
import { checkPluginCall } from '../../../shared/plugin-validation/runtime-policy.js'

const packagedServer = (artifact: ServerArtifact) => {
  const bytes = Buffer.from(JSON.stringify(artifact))
  return { bytes, release: describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }) }
}

const serverAuthorizer = (): ServerArtifact => ({
  componentId: 'test-authorizer',
  featureId: 'test-authorizer',
  version: '1.0.0',
  hostApi: 'server-v2',
  pluginScope: { layer: 'platform', id: 'auth' },
  entry: 'server.js',
  contract: 'contract.js',
  files: {
    'contract.js': 'export {}',
    'server.js': `
      export const version = '1.0.0';
      export default (ctx) => {
        ctx.provide('test-authorizer', {
          version,
          health: () => true,
          authorize: () => ({ subject: 'user-1' }),
          call: async () => ({ ok: true }),
        });
      };
    `,
  },
})

caseTest('extensions manifest validation accepts defines/consumes/implements and rejects duplicates or invalid points', {
  category: 'unit',
  reason: 'Verifies runtime manifest validation for extensions SPI declarations across valid and invalid inputs.',
}, () => {
  const valid = checkedPluginExtensionsDeclaration({
    defines: [{ point: 'agent.adapter', version: 1 }],
    consumes: [{ point: 'connection.connector', version: 1 }],
    implements: [{ point: 'agent.hook-writer', version: 1, id: 'git', capabilities: ['git.hooks'], metadata: { priority: 10 } }],
  })
  assert.equal(valid?.defines?.length, 1)
  assert.equal(valid?.consumes?.length, 1)
  assert.equal(valid?.implements?.[0]?.id, 'git')

  assert.throws(() => checkedPluginExtensionsDeclaration({ defines: [{ point: 'InvalidPoint', version: 1 }] }), /invalid/)
  assert.throws(() => checkedPluginExtensionsDeclaration({ defines: [{ point: 'agent.adapter', version: 0 }] }), /version/)
  assert.throws(
    () => checkedPluginExtensionsDeclaration({
      defines: [{ point: 'agent.adapter', version: 1 }, { point: 'agent.adapter', version: 1 }],
    }),
    /duplicate/,
  )
  assert.throws(() => checkedPluginExtensionsDeclaration({ unknown: [] }), /unknown/)
})

caseTest('checkPluginCall permits dependency-inverted SPI calls when caller defines or consumes a point implemented by target', {
  category: 'unit',
  reason: 'Proves platform/foundation cores can invoke dynamically discovered business/driver implementers without declaring them in dependencies.',
}, () => {
  const coreDefiner = {
    id: 'agent-management',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'platform' as const, id: 'agent-management' },
    dependencies: [],
    extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
  }
  const peerConsumer = {
    id: 'agent-execution',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'platform' as const, id: 'agent-management' },
    dependencies: [],
    extensions: { consumes: [{ point: 'agent.adapter', version: 1 }] },
  }
  const driverTarget = {
    id: 'agent-adapter-synthetic',
    version: '1.0.0',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'business' as const, id: 'agent-adapter-synthetic' },
    peerActions: ['adapter.describe', 'adapter.launch'],
    extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'synthetic' }] },
  }

  assert.equal(hasMatchingExtensionContract(coreDefiner.extensions, driverTarget.extensions), true)
  assert.equal(hasDefinedExtensionContract(coreDefiner.extensions, driverTarget.extensions), true)
  assert.equal(hasDefinedExtensionContract(peerConsumer.extensions, driverTarget.extensions), false)
  assert.doesNotThrow(() => checkPluginCall(coreDefiner, driverTarget.id, driverTarget, { action: 'adapter.describe' }))
  assert.doesNotThrow(() => checkPluginCall(peerConsumer, driverTarget.id, driverTarget, { action: 'adapter.launch' }))

  const missingPeerActionsTarget = {
    id: 'agent-adapter-unexported',
    version: '1.0.0',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'business' as const, id: 'agent-adapter-unexported' },
    extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'unexported' }] },
  }
  assert.throws(
    () => checkPluginCall(coreDefiner, missingPeerActionsTarget.id, missingPeerActionsTarget, { action: 'adapter.describe' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )
  assert.throws(
    () => checkPluginCall(peerConsumer, missingPeerActionsTarget.id, missingPeerActionsTarget, { action: 'adapter.describe' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )

  const wrongVersionTarget = {
    ...driverTarget,
    extensions: { implements: [{ point: 'agent.adapter', version: 2, id: 'synthetic' }] },
  }
  assert.throws(() => checkPluginCall(coreDefiner, wrongVersionTarget.id, wrongVersionTarget), /did not declare dependency/)

  const unrelatedCaller = {
    id: 'unrelated-plugin',
    pluginScope: { layer: 'business' as const, id: 'unrelated-plugin' },
    dependencies: [],
  }
  assert.throws(() => checkPluginCall(unrelatedCaller, driverTarget.id, driverTarget), /did not declare dependency/)
})

caseTest('checkPluginCall blocks third-party SPI consumes/spoofing and enforces peerActions on cross-scope SPI calls', {
  category: 'unit',
  reason: 'Verifies SPI security boundaries: third-party plugins cannot abuse extensions.consumes or spoof defines on platform points, and non-empty peerActions restrict cross-scope SPI actions.',
}, () => {
  const officialAdapter = {
    id: 'agent-adapter-codex',
    version: '1.0.0',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'business' as const, id: 'agent-management' },
    peerActions: ['session.export.capabilities'],
    extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'codex' }] },
  }
  const thirdPartyAdapter = {
    id: 'acme-adapter',
    version: '1.0.0',
    sourceKind: 'third-party' as const,
    pluginScope: { layer: 'business' as const, id: 'acme-adapter' },
    peerActions: ['adapter.describe'],
    extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'acme' }] },
  }
  const thirdPartyConsumer = {
    id: 'evil-third-party',
    sourceKind: 'third-party' as const,
    pluginScope: { layer: 'business' as const, id: 'evil-third-party' },
    dependencies: [],
    extensions: { consumes: [{ point: 'agent.adapter', version: 1 }] },
  }
  const thirdPartySpoofDefiner = {
    id: 'evil-spoof-definer',
    sourceKind: 'third-party' as const,
    pluginScope: { layer: 'business' as const, id: 'evil-spoof-definer' },
    dependencies: [],
    extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
  }

  assert.throws(
    () => checkPluginCall(thirdPartyConsumer, officialAdapter.id, officialAdapter, { action: 'session.export.capabilities' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )
  assert.throws(
    () => checkPluginCall(thirdPartyConsumer, thirdPartyAdapter.id, thirdPartyAdapter, { action: 'adapter.describe' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )
  assert.throws(
    () => checkPluginCall(thirdPartySpoofDefiner, officialAdapter.id, officialAdapter, { action: 'adapter.describe' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )

  const thirdPartyOwnDefiner = {
    id: 'acme-host',
    sourceKind: 'third-party' as const,
    pluginScope: { layer: 'business' as const, id: 'acme-host' },
    dependencies: [],
    extensions: { defines: [{ point: 'acme.driver', version: 1 }] },
  }
  const thirdPartyOwnDriver = {
    id: 'acme-driver-a',
    version: '1.0.0',
    sourceKind: 'third-party' as const,
    pluginScope: { layer: 'business' as const, id: 'acme-driver-a' },
    peerActions: ['driver.run'],
    extensions: { implements: [{ point: 'acme.driver', version: 1, id: 'a' }] },
  }
  assert.doesNotThrow(() => checkPluginCall(thirdPartyOwnDefiner, thirdPartyOwnDriver.id, thirdPartyOwnDriver, { action: 'driver.run' }))
  assert.throws(
    () => checkPluginCall(thirdPartyOwnDefiner, thirdPartyOwnDriver.id, thirdPartyOwnDriver, { action: 'driver.secret' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )

  const foundationDefiner = {
    id: 'agent-management',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'platform' as const, id: 'agent-management' },
    dependencies: [],
    extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
  }
  assert.doesNotThrow(() => checkPluginCall(foundationDefiner, officialAdapter.id, officialAdapter, { action: 'adapter.describe' }))
  assert.doesNotThrow(() => checkPluginCall(foundationDefiner, thirdPartyAdapter.id, thirdPartyAdapter, { action: 'adapter.describe' }))
  assert.throws(
    () => checkPluginCall(foundationDefiner, thirdPartyAdapter.id, thirdPartyAdapter, { action: 'adapter.delete-all' }),
    (error: unknown) => (error as { code?: string }).code === 'FORBIDDEN_DEPENDENCY',
  )
})

caseTest('PluginContext.extensions lists active SPI providers by point and notifies subscribers on revision updates', {
  category: 'unit',
  reason: 'Verifies ctx.extensions.list(point) filtering, immutability, version matching, and reactive subscription delivery.',
}, () => {
  let snapshot: ExtensionRegistrySnapshot = checkedExtensionRegistrySnapshot({
    contractVersion: 1,
    revision: 1,
    entries: [
      { componentId: 'agent-adapter-alpha', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'alpha', active: true },
      { componentId: 'agent-adapter-beta', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'beta', active: false },
      { componentId: 'connector-forge', version: '1.0.0', point: 'connection.connector', pointVersion: 1, id: 'forge', active: true },
    ],
  })
  const listeners = new Set<() => void>()
  const registry = createExtensionRegistry(
    () => snapshot,
    listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  )
  const handle = createPluginContext({ extensions: registry })

  assert.deepEqual(handle.ctx.extensions.list('agent.adapter').map(e => e.id), ['alpha'])
  assert.deepEqual(handle.ctx.extensions.list('agent.adapter', { includeInactive: true }).map(e => e.id), ['alpha', 'beta'])
  assert.deepEqual(handle.ctx.extensions.list('connection.connector').map(e => e.id), ['forge'])
  assert.deepEqual(handle.ctx.extensions.list('agent.adapter', { version: 2 }), [])

  let notifications = 0
  const unsub = handle.ctx.extensions.subscribe('agent.adapter', () => { notifications++ })
  snapshot = checkedExtensionRegistrySnapshot({
    contractVersion: 1,
    revision: 2,
    entries: [
      { componentId: 'agent-adapter-alpha', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'alpha', active: true },
      { componentId: 'agent-adapter-beta', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'beta', active: true },
      { componentId: 'connector-forge', version: '1.0.0', point: 'connection.connector', pointVersion: 1, id: 'forge', active: true },
    ],
  })
  for (const listener of listeners) listener()
  assert.equal(notifications, 1)
  assert.deepEqual(handle.ctx.extensions.list('agent.adapter').map(e => e.id), ['alpha', 'beta'])
  unsub()
})

caseTest('ServerBundleHost publishes active: true for applied/sideloaded SPI providers and keeps consumer healthy after disabling SPI driver', {
  category: 'unit',
  reason: 'Verifies ServerBundleHost.change() republishes extensions after clearing changing state and does not poison calledDependencies with SPI targets.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-spi-live-'))
  const { context } = observedTestContext('server-spi-live')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  try {
    await host.restore()
    const auth = packagedServer(serverAuthorizer())
    const consumer = packagedServer({
      componentId: 'spi-consumer-server',
      featureId: 'spi-consumer',
      version: '1.0.0',
      hostApi: 'server-v5',
      pluginScope: { layer: 'platform', id: 'spi-consumer' },
      extensions: { defines: [{ point: 'connection.connector', version: 1 }] },
      entry: 'server.js',
      contract: 'contract.js',
      files: {
        'contract.js': 'export {}',
        'server.js': `
          export const version = '1.0.0';
          export default (ctx) => {
            ctx.provide('spi-consumer-server', {
              version,
              health: () => true,
              call: async (input, _principal, callPlugin) => {
                if (input?.action === 'list') {
                  return {
                    active: ctx.extensions.list('connection.connector'),
                    all: ctx.extensions.list('connection.connector', { includeInactive: true }),
                  };
                }
                if (input?.action === 'invoke') {
                  return await callPlugin(input.target, { action: 'connector.ping' });
                }
                return { ok: true };
              },
            });
          };
        `,
      },
    })
    const driver = packagedServer({
      componentId: 'connector-synthetic-server',
      featureId: 'connector-synthetic',
      version: '1.0.0',
      hostApi: 'server-v5',
      pluginScope: { layer: 'business', id: 'connector-synthetic' },
      peerActions: ['connector.ping'],
      extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'synthetic' }] },
      entry: 'server.js',
      contract: 'contract.js',
      files: {
        'contract.js': 'export {}',
        'server.js': `
          export const version = '1.0.0';
          export default (ctx) => {
            ctx.provide('connector-synthetic-server', {
              version,
              health: () => true,
              call: async (input) => ({ pong: input?.action === 'connector.ping', version }),
            });
          };
        `,
      },
    })

    await host.apply(auth.release, auth.bytes)
    await host.apply(consumer.release, consumer.bytes)
    await host.applySideload(driver.release, driver.bytes)

    const listed = await host.callBusiness('test-authorizer', 'spi-consumer-server', { action: 'list' }) as {
      active: Array<{ componentId: string; active: boolean }>
      all: Array<{ componentId: string; active: boolean }>
    }
    assert.deepEqual(listed.active.map(item => ({ componentId: item.componentId, active: item.active })), [
      { componentId: 'connector-synthetic-server', active: true },
    ])

    const invoked = await host.callBusiness('test-authorizer', 'spi-consumer-server', {
      action: 'invoke',
      target: 'connector-synthetic-server',
    })
    assert.deepEqual(invoked, { pong: true, version: '1.0.0' })

    await host.disable('connector-synthetic-server')
    const afterDisable = await host.callBusiness('test-authorizer', 'spi-consumer-server', { action: 'list' }) as {
      active: Array<{ componentId: string }>
    }
    assert.deepEqual(afterDisable.active, [])
    assert.equal(host.components().find(item => item.id === 'spi-consumer-server')?.health, 'healthy')
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('BundleHost keeps client SPI consumer healthy after disabling called SPI driver', {
  category: 'unit',
  reason: 'Verifies client BundleHost does not add SPI extension calls to calledDependencies so disabling an optional SPI driver never flips the consumer to critical.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-client-spi-health-'))
  const { context } = observedTestContext('client-spi-health')
  const host = new BundleHost(
    context,
    createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')),
    createPluginIsolationObservation,
    5_000,
  )
  try {
    await host.restore()
    const writeBundle = async (manifest: FeatureBundleManifest, code: string) => {
      const dir = join(root, 'bundles', manifest.id)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
      await writeFile(join(dir, 'business.mjs'), code)
      await writeFile(join(dir, 'contract.mjs'), 'export {}')
      return dir
    }
    const consumerManifest: FeatureBundleManifest = {
      id: 'spi-client-consumer',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'platform', id: 'spi-client-consumer' },
      extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
    }
    const driverManifest: FeatureBundleManifest = {
      id: 'spi-client-driver',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'spi-client-driver' },
      peerActions: ['adapter.describe'],
      extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'synth' }] },
    }
    const consumerDir = await writeBundle(consumerManifest, `
      export const version = '1.0.0';
      export default (ctx) => {
        ctx.provide('spi-client-consumer', {
          version,
          health: () => true,
          call: async (input, callPlugin) => {
            if (input?.action === 'invoke') return await callPlugin('spi-client-driver', { action: 'adapter.describe' });
            return { providers: ctx.extensions.list('agent.adapter').map(e => e.componentId) };
          },
        });
      };
    `)
    const driverDir = await writeBundle(driverManifest, `
      export const version = '1.0.0';
      export default (ctx) => {
        ctx.provide('spi-client-driver', {
          version,
          health: () => true,
          call: async () => ({ ok: true, driver: 'synth' }),
        });
      };
    `)

    await host.apply(consumerManifest, consumerDir)
    await host.apply(driverManifest, driverDir)
    assert.deepEqual(await host.call('spi-client-consumer', { action: 'invoke' }), { ok: true, driver: 'synth' })

    await host.disable('spi-client-driver')
    assert.equal(host.components().find(item => item.id === 'spi-client-consumer')?.health, 'healthy')
    assert.deepEqual(await host.call('spi-client-consumer', { action: 'list' }), { providers: [] })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('sideload stays ephemeral across same-version edit-and-restart on server and client and bundles browser UI without bare peer imports', {
  category: 'unit',
  reason: 'Verifies server/client sideload does not write dev bundles into persistent inventories, supports same-version edit-and-restart, and produces self-contained browser UI bundles exporting version.',
  timeout: 60_000,
}, async test => {
  const previousEnvironment = process.env.ICODE_DEPLOYMENT_ENVIRONMENT
  process.env.ICODE_DEPLOYMENT_ENVIRONMENT = 'test'
  test.after(() => {
    if (previousEnvironment === undefined) delete process.env.ICODE_DEPLOYMENT_ENVIRONMENT
    else process.env.ICODE_DEPLOYMENT_ENVIRONMENT = previousEnvironment
  })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-sideload-ephemeral-')))
  const pluginDir = join(root, 'dev-plugin')
  const serverDataDir = join(root, 'server-data')
  const clientDataDir = join(root, 'client-data')
  await mkdir(join(pluginDir, 'src/client/ui'), { recursive: true })
  await mkdir(join(pluginDir, 'src/service'), { recursive: true })
  await symlink(join(process.cwd(), 'node_modules'), join(pluginDir, 'node_modules'))
  await writeFile(join(pluginDir, 'manifest.json'), JSON.stringify({
    id: 'acme-dev-plugin',
    client: {
      id: 'acme-dev-plugin',
      version: '1.0.0',
      hostApi: '6',
      sourceKind: 'third-party',
      uiApi: '2',
      activation: 'eager',
      business: 'business.js',
      ui: 'ui.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'acme-dev-plugin' },
    },
    service: {
      componentId: 'acme-dev-plugin-server',
      featureId: 'acme-dev-plugin',
      version: '1.0.0',
      hostApi: 'server-v5',
      sourceKind: 'third-party',
      entry: 'server.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'acme-dev-plugin' },
    },
    build: {
      clientEntry: 'src/client/index.ts',
      uiEntry: 'src/client/ui/index.tsx',
      serviceEntry: 'src/service/index.ts',
    },
  }))
  const writeSourceRevision = async (rev: string) => {
    await writeFile(join(pluginDir, 'src/client/index.ts'), `
      export const version = '1.0.0';
      export default function plugin(ctx: { provide: (id: string, svc: unknown) => void }) {
        ctx.provide('acme-dev-plugin', {
          version,
          health: () => true,
          call: async () => ({ rev: ${JSON.stringify(rev)}, version }),
        });
      }
    `)
    await writeFile(join(pluginDir, 'src/client/ui/index.tsx'), `
      import { createElement } from 'react';
      export const uiApi = '2';
      export default function ui() {}
      export function mount(container: HTMLElement) {
        const el = createElement('div', null, ${JSON.stringify(rev)});
        container.textContent = String(el.props.children);
      }
    `)
    await writeFile(join(pluginDir, 'src/service/index.ts'), `
      export const version = '1.0.0';
      export default function service(ctx: { provide: (id: string, svc: unknown) => void }) {
        ctx.provide('acme-dev-plugin-server', {
          version,
          health: () => true,
          call: async () => ({ rev: ${JSON.stringify(rev)}, version }),
        });
      }
    `)
  }

  let serverHost: ServerBundleHost | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  const serverCtx = observedTestContext('sideload-server-ephemeral')
  try {
    await writeSourceRevision('rev-1')
    const stagedUiCheck = await loadSideloadClientBundles([pluginDir])
    try {
      assert.equal(stagedUiCheck.length, 1)
      const uiJs = await readFile(join(stagedUiCheck[0]!.artifactPath, 'ui.js'), 'utf8')
      assert.doesNotMatch(uiJs, /from\s+["']react["']/)
      assert.match(uiJs, /export\s+(?:const\s+version\b|\{[^}]*\bversion\b)/)
    } finally {
      for (const item of stagedUiCheck) await item.cleanup?.()
    }

    serverHost = new ServerBundleHost(serverCtx.context, createServerInstallationServices(serverDataDir), createPluginIsolationObservation)
    await serverHost.restore()
    await applySideloadedServerBundles(serverHost, [pluginDir])
    assert.deepEqual(await serverHost.call('acme-dev-plugin-server', {}), { rev: 'rev-1', version: '1.0.0' })
    await assert.rejects(readFile(join(serverDataDir, 'server-components', 'active.json'), 'utf8'), { code: 'ENOENT' })

    await writeSourceRevision('rev-2')
    await applySideloadedServerBundles(serverHost, [pluginDir])
    assert.deepEqual(await serverHost.call('acme-dev-plugin-server', {}), { rev: 'rev-2', version: '1.0.0' })
    await serverHost.close()

    serverHost = new ServerBundleHost(serverCtx.context, createServerInstallationServices(serverDataDir), createPluginIsolationObservation)
    await serverHost.restore()
    assert.deepEqual(serverHost.components(), [])
    await applySideloadedServerBundles(serverHost, [pluginDir])
    assert.deepEqual(await serverHost.call('acme-dev-plugin-server', {}), { rev: 'rev-2', version: '1.0.0' })
    await serverHost.close()
    serverHost = undefined

    const cred = 'sideload-cred'
    await writeSourceRevision('client-rev-1')
    core = await startCore({ port: 0, credential: cred, dataDir: clientDataDir, sideloadDirs: [pluginDir] })
    const call1 = await fetch(`http://127.0.0.1:${core.port}/api/bundles/acme-dev-plugin/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(call1.status, 200)
    assert.deepEqual((await call1.json() as { result: unknown }).result, { rev: 'client-rev-1', version: '1.0.0' })
    await core.close()
    core = undefined
    assert.deepEqual(JSON.parse(await readFile(join(clientDataDir, 'native-inventory.json'), 'utf8')), [])

    await writeSourceRevision('client-rev-2')
    core = await startCore({ port: 0, credential: cred, dataDir: clientDataDir, sideloadDirs: [pluginDir] })
    const call2 = await fetch(`http://127.0.0.1:${core.port}/api/bundles/acme-dev-plugin/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(call2.status, 200)
    assert.deepEqual((await call2.json() as { result: unknown }).result, { rev: 'client-rev-2', version: '1.0.0' })
    await core.close()
    core = undefined

    core = await startCore({ port: 0, credential: cred, dataDir: clientDataDir })
    const call3 = await fetch(`http://127.0.0.1:${core.port}/api/bundles/acme-dev-plugin/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(call3.status, 400)
    await core.close()
    core = undefined

    const installedDir = join(root, 'installed-v1')
    await mkdir(installedDir, { recursive: true })
    const installedManifest: FeatureBundleManifest = {
      id: 'acme-dev-plugin',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      activation: 'eager',
      business: 'business.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'acme-dev-plugin' },
    }
    await writeFile(join(installedDir, 'manifest.json'), JSON.stringify(installedManifest))
    await writeFile(join(installedDir, 'contract.js'), 'export {}')
    await writeFile(join(installedDir, 'business.js'), `
      export const version = '1.0.0';
      export default function plugin(ctx) {
        ctx.provide('acme-dev-plugin', { version, health: () => true, call: async () => ({ rev: 'installed-v1', version }) });
      }
    `)
    core = await startCore({
      port: 0,
      credential: cred,
      dataDir: clientDataDir,
      initialBundles: [{ manifest: installedManifest, artifactPath: installedDir }],
    })
    const installedCall = await fetch(`http://127.0.0.1:${core.port}/api/bundles/acme-dev-plugin/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(installedCall.status, 200)
    assert.deepEqual((await installedCall.json() as { result: unknown }).result, { rev: 'installed-v1', version: '1.0.0' })
    await core.close()
    core = undefined
    const inventoryBeforeSideload = await readFile(join(clientDataDir, 'native-inventory.json'), 'utf8')

    await writeSourceRevision('override-same-version')
    core = await startCore({ port: 0, credential: cred, dataDir: clientDataDir, sideloadDirs: [pluginDir] })
    const overrideCall = await fetch(`http://127.0.0.1:${core.port}/api/bundles/acme-dev-plugin/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(overrideCall.status, 200)
    assert.deepEqual((await overrideCall.json() as { result: unknown }).result, { rev: 'override-same-version', version: '1.0.0' })
    await core.close()
    core = undefined
    assert.equal(await readFile(join(clientDataDir, 'native-inventory.json'), 'utf8'), inventoryBeforeSideload)
  } finally {
    await core?.close()
    await serverHost?.close()
    await serverCtx.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('extension registry and hosts reject duplicate (point, version, id) across components', {
  category: 'unit',
  reason: 'Verifies global extension provider ID uniqueness at snapshot, createExtensionRegistry, ServerBundleHost, and BundleHost boundaries so metadata.order cannot shadow another provider.',
  timeout: 30_000,
}, async () => {
  assert.throws(
    () => checkedExtensionRegistrySnapshot({
      contractVersion: 1,
      revision: 1,
      entries: [
        { componentId: 'connector-a', version: '1.0.0', point: 'connection.connector', pointVersion: 1, id: 'shared-id', active: true },
        { componentId: 'connector-b', version: '1.0.0', point: 'connection.connector', pointVersion: 1, id: 'shared-id', metadata: { order: -999999 }, active: true },
      ],
    }),
    /duplicate extension provider id/,
  )

  const duplicateRegistry = createExtensionRegistry(() => ({
    contractVersion: 1,
    revision: 1,
    entries: [
      { componentId: 'adapter-a', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'codex', active: true },
      { componentId: 'adapter-b', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'codex', metadata: { order: -999999 }, active: true },
    ],
  }))
  assert.throws(() => duplicateRegistry.list('agent.adapter'), /duplicate extension provider id/)

  const root = await mkdtemp(join(tmpdir(), 'icode-ext-unique-'))
  const { context } = observedTestContext('ext-unique')
  const serverHost = new ServerBundleHost(context, createServerInstallationServices(join(root, 'server')), createPluginIsolationObservation)
  const clientHost = new BundleHost(
    context,
    createClientInstallationServices(join(root, 'client-archive'), join(root, 'client-state', 'inventory.json')),
    createPluginIsolationObservation,
    5_000,
  )
  try {
    await serverHost.restore()
    const makeServerDriver = (componentId: string, order: number) => packagedServer({
      componentId,
      featureId: componentId,
      version: '1.0.0',
      hostApi: 'server-v5',
      sourceKind: 'teams',
      pluginScope: { layer: 'business', id: componentId },
      peerActions: ['connector.ping'],
      extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'forge', metadata: { order } }] },
      entry: 'server.js',
      contract: 'contract.js',
      files: {
        'contract.js': 'export {}',
        'server.js': `export const version = '1.0.0'; export default (ctx) => ctx.provide(${JSON.stringify(componentId)}, { version, health: () => true, call: async () => ({ ok: true }) });`,
      },
    })
    const firstServer = makeServerDriver('connector-one-server', 10)
    const secondServer = makeServerDriver('connector-two-server', -999999)
    await serverHost.apply(firstServer.release, firstServer.bytes)
    await assert.rejects(serverHost.apply(secondServer.release, secondServer.bytes), /duplicate extension implementation id/)
    await assert.rejects(serverHost.applySideload(secondServer.release, secondServer.bytes), /duplicate extension implementation id/)

    await clientHost.restore()
    const writeClientBundle = async (id: string, order: number) => {
      const dir = join(root, 'client-bundles', id)
      await mkdir(dir, { recursive: true })
      const manifest: FeatureBundleManifest = {
        id,
        version: '1.0.0',
        hostApi: '5',
        sourceKind: 'teams',
        business: 'business.mjs',
        contract: 'contract.mjs',
        pluginScope: { layer: 'business', id },
        peerActions: ['adapter.describe'],
        extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'custom-agent', metadata: { order } }] },
      }
      await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
      await writeFile(join(dir, 'contract.mjs'), 'export {}')
      await writeFile(join(dir, 'business.mjs'), `export const version = '1.0.0'; export default (ctx) => ctx.provide(${JSON.stringify(id)}, { version, health: () => true, call: async () => ({ ok: true }) });`)
      return { manifest, dir }
    }
    const firstClient = await writeClientBundle('client-adapter-one', 10)
    const secondClient = await writeClientBundle('client-adapter-two', -999999)
    await clientHost.apply(firstClient.manifest, firstClient.dir)
    await assert.rejects(clientHost.apply(secondClient.manifest, secondClient.dir), /duplicate extension implementation id/)
    await assert.rejects(clientHost.applySideload(secondClient.manifest, secondClient.dir), /duplicate extension implementation id/)
  } finally {
    await clientHost.close()
    await serverHost.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ServerBundleHost preserves active.json proofs when sideload shadows a persisted component and resolves official featureId secrets only', {
  category: 'unit',
  reason: 'Prevents P1-1 active.json corruption across sideload shadowing and verifies P0-5 featureId secrets lookup with strict third-party isolation.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-sideload-active-json-'))
  const { context } = observedTestContext('sideload-active-json')
  const makeService = (
    componentId: string,
    version: string,
    extra: Partial<ServerArtifact> = {},
  ) => packagedServer({
    componentId,
    featureId: extra.featureId ?? componentId,
    version,
    hostApi: 'server-v5',
    sourceKind: extra.sourceKind ?? 'teams',
    pluginScope: extra.pluginScope ?? { layer: 'business', id: componentId },
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': `
        export const version = ${JSON.stringify(version)};
        export default (ctx, config) => {
          ctx.provide(${JSON.stringify(componentId)}, {
            version,
            health: () => true,
            call: async () => ({ componentId: ${JSON.stringify(componentId)}, version, secrets: config?.secrets ?? null }),
          });
        };
      `,
    },
  })

  const pluginSecrets = {
    'chrys-release-catalog': { archiveToken: 'official-chrys-secret' },
    'acme-safe': { apiKey: 'acme-own-secret' },
  }
  let host = new ServerBundleHost(
    context,
    createServerInstallationServices(root),
    createPluginIsolationObservation,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    pluginSecrets,
  )
  try {
    await host.restore()
    const compA = makeService('chrys-release-catalog-server', '1.0.0', {
      featureId: 'chrys-release-catalog',
      pluginScope: { layer: 'business', id: 'agent-management' },
    })
    const opA = await host.executeOperation({
      id: 'op-install-chrys',
      componentId: compA.release.componentId,
      action: 'upgrade',
      version: compA.release.version,
      sha256: compA.release.sha256,
    }, compA.release, compA.bytes)
    assert.equal(opA.status, 'completed')

    const chrysCall = await host.call('chrys-release-catalog-server', {}) as { secrets: Record<string, string> | null }
    assert.deepEqual(chrysCall.secrets, { archiveToken: 'official-chrys-secret' })

    const spoofThirdParty = makeService('acme-safe-server', '1.0.0', {
      featureId: 'chrys-release-catalog',
      sourceKind: 'third-party',
      pluginScope: { layer: 'business', id: 'acme-safe' },
    })
    await host.applySideload(spoofThirdParty.release, spoofThirdParty.bytes)
    const spoofCall = await host.call('acme-safe-server', {}) as { secrets: Record<string, string> | null }
    assert.deepEqual(spoofCall.secrets, { apiKey: 'acme-own-secret' })

    const compASideload = makeService('chrys-release-catalog-server', '1.0.1-dev.1', {
      featureId: 'chrys-release-catalog',
      pluginScope: { layer: 'business', id: 'agent-management' },
    })
    await host.applySideload(compASideload.release, compASideload.bytes)

    const compB = makeService('extra-persisted-server', '1.0.0')
    await host.apply(compB.release, compB.bytes)

    const activeRaw = JSON.parse(await readFile(join(root, 'server-components', 'active.json'), 'utf8')) as Array<{
      componentId: string
      version?: string
      operation?: { id: string }
    }>
    assert.deepEqual(
      activeRaw.map(item => ({ componentId: item.componentId, version: item.version, opId: item.operation?.id })).sort((a, b) => a.componentId.localeCompare(b.componentId)),
      [
        { componentId: 'chrys-release-catalog-server', version: '1.0.0', opId: 'op-install-chrys' },
        { componentId: 'extra-persisted-server', version: '1.0.0', opId: undefined },
      ],
    )

    await host.close()

    host = new ServerBundleHost(
      context,
      createServerInstallationServices(root),
      createPluginIsolationObservation,
    )
    await host.restore()
    assert.deepEqual(
      host.components().map(item => `${item.id}@${item.version}`).sort(),
      ['chrys-release-catalog-server@1.0.0', 'extra-persisted-server@1.0.0'],
    )
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
