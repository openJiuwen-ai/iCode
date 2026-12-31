// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { checkedServerRelease } from '../../../../operations/applications/deployment/service/src/release-validation.js'
import { createDeploymentPlan, hostPreparationId } from '../../../../operations/applications/deployment/src/runtime/deployment-plan.js'
import type { ServerArtifact } from '../../../../operations/applications/deployment/contracts/server-artifact.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { checkedPluginSchema } from '../../../shared/plugin-validation/database-schema.js'
import { IsolatedPlugin } from '../../../shared/plugin-isolation/isolated-plugin.js'
import { checkedApiTokenRegistrySnapshot, checkedApiTokenScopeDeclarations, type ApiTokenRegistrySnapshot } from '../../../shared/plugin-contracts/api-tokens.js'

const packaged = (artifact: ServerArtifact) => {
  const bytes = Buffer.from(JSON.stringify(artifact))
  return { bytes, release: describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' }) }
}

const authorizerArtifact = (): ServerArtifact => ({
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

const optionalConsumerArtifact = (
  componentId = 'optional-consumer',
  version = '1.0.0',
  peerId = 'optional-peer',
  extra: Partial<ServerArtifact> = {},
): ServerArtifact => ({
  componentId,
  featureId: componentId,
  version,
  hostApi: 'server-v5',
  pluginScope: { layer: 'business', id: componentId },
  dependencies: [
    ...(extra.dependencies ?? []),
    { componentId: peerId, range: '>=1.0.0-0 <2.0.0-0', optional: true, actions: ['peer.ping'] },
  ],
  entry: 'server.js',
  contract: 'contract.js',
  files: {
    'contract.js': 'export {}',
    'server.js': `
      export const version = ${JSON.stringify(version)};
      export default (ctx, config) => {
        const startupCtxHasPeer = ctx.hasPeerPlugin(${JSON.stringify(peerId)});
        const startupConfigHasPeer = config.hasPeerPlugin(${JSON.stringify(peerId)});
        const leakedPeerDiscovery = Object.hasOwn(config, 'peerDiscovery');
        ctx.provide(${JSON.stringify(componentId)}, {
          version,
          health: () => true,
          ${extra.dependencies?.some(dep => dep.initializationActions?.length)
            ? `async initializeDependencies(call) { await call('init-directory', { action: 'catalogue.publish' }) },`
            : ''}
          call: async (input, _principal, callPlugin) => {
            if (input?.action === 'probe') {
              const target = input.target ?? ${JSON.stringify(peerId)};
              return {
                ctxHasPeer: ctx.hasPeerPlugin(target),
                configHasPeer: config.hasPeerPlugin(target),
                startupCtxHasPeer,
                startupConfigHasPeer,
                leakedPeerDiscovery,
              };
            }
            if (input?.action === 'probe-ctx') {
              return { value: ctx.hasPeerPlugin(input.target) };
            }
            if (input?.action === 'probe-config') {
              return { value: config.hasPeerPlugin(input.target) };
            }
            if (input?.action === 'call-peer') {
              return await callPlugin(${JSON.stringify(peerId)}, { action: 'peer.ping', note: input.note ?? 'hello' });
            }
            return { version };
          },
        });
      };
    `,
  },
})

const optionalPeerArtifact = (version = '1.0.0', componentId = 'optional-peer'): ServerArtifact => ({
  componentId,
  featureId: componentId,
  version,
  hostApi: 'server-v5',
  pluginScope: { layer: 'business', id: componentId },
  peerActions: ['peer.ping'],
  entry: 'server.js',
  contract: 'contract.js',
  files: {
    'contract.js': 'export {}',
    'server.js': `
      export const version = ${JSON.stringify(version)};
      export default (ctx) => {
        ctx.provide(${JSON.stringify(componentId)}, {
          version,
          health: () => true,
          call: async (input, principal, _callPlugin, caller) => ({
            pong: true,
            version,
            note: input?.note,
            subject: principal?.subject,
            caller: caller?.componentId,
          }),
        });
      };
    `,
  },
})

flowTest('optional server peer discovery flips live across apply, incompatible upgrade, rollback and disable while undeclared probes and absent calls fail explicitly', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-optional-peers-'))
  const { context, records } = observedTestContext('optional-peers-flow')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const observe = (name: string, componentId: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => records, { name, componentId, terminal }, body)
  try {
    await observe('service.plugins.restore', 'teams-business-host', 'ok', async (assert: Assertions) => {
      await host.restore()
      assert.deepEqual(host.components(), [])
    })
    const auth = packaged(authorizerArtifact())
    const consumer = packaged(optionalConsumerArtifact())
    const peerV1 = packaged(optionalPeerArtifact('1.0.0'))
    const peerV2 = packaged(optionalPeerArtifact('2.0.0'))
    await observe('service.plugin.apply', 'test-authorizer', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(auth.release, auth.bytes)).health, 'healthy')
    })
    await observe('service.plugin.apply', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const state = await host.apply(consumer.release, consumer.bytes)
      assert.equal(state.health, 'healthy')
    })
    await observe('service.business.call', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const probe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
      assert.deepEqual(probe, {
        ctxHasPeer: false,
        configHasPeer: false,
        startupCtxHasPeer: false,
        startupConfigHasPeer: false,
        leakedPeerDiscovery: false,
      })
    })
    await observe('service.business.call', 'optional-consumer', 'error', async (assert: Assertions) => {
      await assert.rejects(
        host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe-ctx', target: 'test-authorizer' }),
        (error: unknown) => (error as { code?: string }).code === 'UNDECLARED_DEPENDENCY',
      )
    })
    await observe('service.business.call', 'optional-consumer', 'error', async (assert: Assertions) => {
      await assert.rejects(
        host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe-config', target: 'undeclared-plugin' }),
        (error: unknown) => (error as { code?: string }).code === 'UNDECLARED_DEPENDENCY',
      )
    })
    await observe('service.business.call', 'optional-consumer', 'error', async (assert: Assertions) => {
      await assert.rejects(
        host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe-ctx', target: '../invalid' }),
        (error: unknown) => (error as { code?: string }).code === 'INVALID_DEPENDENCY',
      )
    })
    await observe('service.business.call', 'optional-consumer', 'error', async (assert: Assertions) => {
      await assert.rejects(
        host.callBusiness('test-authorizer', 'optional-consumer', { action: 'call-peer' }),
        (error: unknown) => (error as { code?: string }).code === 'INCOMPATIBLE_DEPENDENCY',
      )
      assert.equal(host.components().find(item => item.id === 'optional-consumer')?.health, 'healthy')
    })
    await observe('service.plugin.apply', 'optional-peer', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(peerV1.release, peerV1.bytes)).health, 'healthy')
    })
    await observe('service.business.call', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const probe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
      assert.equal(probe.ctxHasPeer, true)
      assert.equal(probe.configHasPeer, true)
    })
    await observe('service.business.call', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const response = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'call-peer', note: 'live' })
      assert.deepEqual(response, { pong: true, version: '1.0.0', note: 'live', subject: 'user-1', caller: 'optional-consumer' })
    })
    await observe('service.plugin.apply', 'optional-peer', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(peerV2.release, peerV2.bytes)).version, '2.0.0')
    })
    await observe('service.business.call', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const probe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
      assert.equal(probe.ctxHasPeer, false)
      assert.equal(probe.configHasPeer, false)
    })
    await observe('service.plugin.rollback', 'optional-peer', 'ok', async (assert: Assertions) => {
      assert.equal((await host.rollback('optional-peer')).version, '1.0.0')
    })
    await observe('service.business.call', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const probe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
      assert.equal(probe.ctxHasPeer, true)
      assert.equal(probe.configHasPeer, true)
    })
    await observe('service.plugin.disable', 'optional-peer', 'ok', async (assert: Assertions) => {
      await host.disable('optional-peer')
      assert.equal(host.components().some(item => item.id === 'optional-peer'), false)
    })
    await observe('service.business.call', 'optional-consumer', 'ok', async (assert: Assertions) => {
      const probe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
      assert.equal(probe.ctxHasPeer, false)
      assert.equal(probe.configHasPeer, false)
      assert.equal(host.components().find(item => item.id === 'optional-consumer')?.health, 'healthy')
    })
    await observe('service.business.call', 'optional-consumer', 'error', async (assert: Assertions) => {
      await assert.rejects(
        host.callBusiness('test-authorizer', 'optional-consumer', { action: 'call-peer' }),
        (error: unknown) => (error as { code?: string }).code === 'INCOMPATIBLE_DEPENDENCY',
      )
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('restore and cold activation tolerate missing optional server dependencies while rejecting missing required dependencies and duplicate scopes', {
  category: 'unit',
  reason: 'Exercises real Worker restore and cold activation paths against optional vs required dependencies and API token scope uniqueness.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-optional-restore-'))
  const { context } = observedTestContext('optional-restore-test')
  let host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const auth = packaged(authorizerArtifact())
  const consumer = packaged(optionalConsumerArtifact())
  const peer = packaged(optionalPeerArtifact('1.0.0'))
  try {
    await host.restore()
    await host.apply(auth.release, auth.bytes)
    await host.apply(consumer.release, consumer.bytes)
    await host.close()

    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await host.restore()
    checkpoint.equal(host.components().find(item => item.id === 'optional-consumer')?.health, 'healthy')
    const absentProbe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
    checkpoint.equal(absentProbe.ctxHasPeer, false)
    checkpoint.equal(absentProbe.startupCtxHasPeer, false)

    await host.apply(peer.release, peer.bytes)
    await host.close()

    host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
    await host.restore()
    const presentProbe = await host.callBusiness('test-authorizer', 'optional-consumer', { action: 'probe' }) as Record<string, unknown>
    checkpoint.equal(presentProbe.ctxHasPeer, true)
    checkpoint.equal(presentProbe.configHasPeer, true)
    checkpoint.equal(presentProbe.startupCtxHasPeer, true)
    checkpoint.equal(presentProbe.startupConfigHasPeer, true)
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }

  const coldRoot = await mkdtemp(join(tmpdir(), 'icode-optional-cold-'))
  const coldCtx = observedTestContext('optional-cold-test')
  const coldHost = new ServerBundleHost(coldCtx.context, createServerInstallationServices(coldRoot), createPluginIsolationObservation)
  const directory = packaged({
    componentId: 'init-directory',
    featureId: 'init-directory',
    version: '1.0.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'platform', id: 'directory' },
    initializationActions: ['catalogue.publish'],
    apiTokenScopes: [{ id: 'dir:read', label: 'Dir Read', description: 'Read directory entries', actions: ['read'] }],
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': `
        export const version = '1.0.0';
        export default (ctx) => {
          let callers = [];
          ctx.provide('init-directory', {
            version,
            health: () => true,
            expectInitializers() {},
            initializeFromDependency(_input, caller) { callers.push(caller.componentId); return { ok: true } },
            call: async () => ({ callers }),
          });
        };
      `,
    },
  })
  const coldConsumer = packaged(optionalConsumerArtifact('cold-consumer', '1.0.0', 'absent-optional-peer', {
    dependencies: [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0', actions: ['catalogue.publish'], initializationActions: ['catalogue.publish'] }],
  }))
  const coldMissingRequired = packaged(optionalConsumerArtifact('cold-consumer', '1.0.1', 'absent-optional-peer', {
    dependencies: [
      { componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0', actions: ['catalogue.publish'], initializationActions: ['catalogue.publish'] },
      { componentId: 'missing-required-peer', range: '>=1.0.0-0 <2.0.0-0', actions: ['required.call'] },
    ],
  }))
  const coldDuplicateScope = packaged({
    ...optionalConsumerArtifact('cold-consumer', '1.0.2', 'absent-optional-peer', {
      dependencies: [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0', actions: ['catalogue.publish'], initializationActions: ['catalogue.publish'] }],
    }),
    apiTokenScopes: [{ id: 'dir:read', label: 'Dup', description: 'Duplicate scope id', actions: ['probe'] }],
  })
  try {
    await coldHost.restore()
    const validTargets = [directory, coldConsumer]
    const validPlan = createDeploymentPlan({
      releases: validTargets.map(item => item.release),
      baselines: [{ nodeId: 'server', role: 'server', components: [] }],
      targets: validTargets.map(item => item.release),
      nodeIds: [],
      catalogRevision: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      createdBy: 'owner',
      prepareTimeoutMs: 60_000,
    })
    const validRequest = {
      planId: validPlan.id,
      preparationId: hostPreparationId(validPlan, 'server'),
      host: validPlan.hosts[0]!,
      holdUntilReleased: false,
      artifacts: Object.fromEntries(validTargets.map(item => [item.release.sha256, item.bytes.toString('base64')])),
    }
    const missingReqTargets = [directory, coldMissingRequired]
    checkpoint.throws(
      () => createDeploymentPlan({
        releases: missingReqTargets.map(item => item.release),
        baselines: [{ nodeId: 'server', role: 'server', components: [] }],
        targets: missingReqTargets.map(item => item.release),
        nodeIds: [],
        catalogRevision: 'b'.repeat(64),
        createdAt: new Date().toISOString(),
        createdBy: 'owner',
        prepareTimeoutMs: 60_000,
      }),
      /missing-required-peer/,
    )
    const absentRequired = packaged(optionalPeerArtifact('1.0.0', 'missing-required-peer'))
    const missingReqPlan = createDeploymentPlan({
      releases: [...missingReqTargets, absentRequired].map(item => item.release),
      baselines: [{
        nodeId: 'server',
        role: 'server',
        components: [{
          release: absentRequired.release,
          installation: {
            version: absentRequired.release.version,
            digest: absentRequired.release.sha256,
            artifactSha256: absentRequired.release.sha256,
            enabled: true,
          },
        }],
      }],
      targets: missingReqTargets.map(item => item.release),
      nodeIds: [],
      catalogRevision: 'b'.repeat(64),
      createdAt: new Date().toISOString(),
      createdBy: 'owner',
      prepareTimeoutMs: 60_000,
    })
    const missingReqHost = {
      ...missingReqPlan.hosts[0]!,
      components: missingReqPlan.hosts[0]!.components.filter(item => item.release.componentId !== 'missing-required-peer'),
    }
    await checkpoint.rejects(
      coldHost.prepareDeployment({
        planId: missingReqPlan.id,
        preparationId: hostPreparationId({ ...missingReqPlan, hosts: [missingReqHost] }, 'server'),
        host: missingReqHost,
        holdUntilReleased: false,
        artifacts: Object.fromEntries(missingReqTargets.map(item => [item.release.sha256, item.bytes.toString('base64')])),
      }),
      /Service deployment final dependency is incompatible/,
    )
    const dupTargets = [directory, coldDuplicateScope]
    const dupPlan = createDeploymentPlan({
      releases: dupTargets.map(item => item.release),
      baselines: [{ nodeId: 'server', role: 'server', components: [] }],
      targets: dupTargets.map(item => item.release),
      nodeIds: [],
      catalogRevision: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
      createdBy: 'owner',
      prepareTimeoutMs: 60_000,
    })
    await checkpoint.rejects(
      coldHost.prepareDeployment({
        planId: dupPlan.id,
        preparationId: hostPreparationId(dupPlan, 'server'),
        host: dupPlan.hosts[0]!,
        holdUntilReleased: false,
        artifacts: Object.fromEntries(dupTargets.map(item => [item.release.sha256, item.bytes.toString('base64')])),
      }),
      /duplicate api token scope id across plugins: dir:read/,
    )
    const prepared = await coldHost.prepareDeployment(validRequest)
    checkpoint.equal(prepared.activation, 'cold')
    const executed = await coldHost.executeDeployment(validRequest.preparationId)
    checkpoint.equal(executed.phase, 'completed')
    const probe = await coldHost.call('cold-consumer', { action: 'probe' }) as Record<string, unknown>
    checkpoint.equal(probe.ctxHasPeer, false)
    checkpoint.equal(probe.configHasPeer, false)
    const dirProbe = await coldHost.call('cold-consumer', { action: 'probe', target: 'init-directory' }) as Record<string, unknown>
    checkpoint.equal(dirProbe.ctxHasPeer, true)
    checkpoint.equal(dirProbe.configHasPeer, true)
  } finally {
    await coldHost.close()
    await coldCtx.context.fiber.dispose()
    await rm(coldRoot, { recursive: true, force: true })
  }
})

flowTest('apiTokenRegistry aggregates sorted scopes and delegations, pushes live updates on apply, upgrade and disable, and rejects duplicate scope IDs', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-api-token-registry-'))
  const { context, records } = observedTestContext('api-token-registry-flow')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation)
  const observe = (name: string, componentId: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) =>
    observedOperation(flow, () => records, { name, componentId, terminal }, body)
  const observer = packaged({
    componentId: 'registry-observer',
    featureId: 'registry-observer',
    version: '1.0.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'platform', id: 'observer' },
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': `
        export const version = '1.0.0';
        export default (ctx, config) => {
          const registry = config.apiTokenRegistry;
          const copy = registry.getSnapshot();
          copy.scopes.push({ id: 'mutated:scope' });
          let notifications = 0;
          let invalidListener = false;
          try { registry.subscribe(null) } catch { invalidListener = true }
          const unsubscribe = registry.subscribe(() => { notifications++ });
          ctx.provide('registry-observer', {
            version,
            health: () => true,
            call: async (input) => {
              if (input?.unsubscribe) unsubscribe();
              return { notifications, invalidListener, snapshot: registry.getSnapshot() };
            },
          });
        };
      `,
    },
  })
  const zeta = packaged({
    componentId: 'zeta-plugin',
    featureId: 'zeta-plugin',
    version: '1.0.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'business', id: 'zeta' },
    apiTokenScopes: [
      {
        id: 'zeta:write',
        label: 'Zeta Write',
        description: 'Write zeta items',
        requireCredentialIdentity: true,
        actions: [{ action: 'item.create', projectIdPath: 'projectId', when: [{ path: 'mode', equals: 'standard' }] }],
        delegated: [{ targetComponentId: 'alpha-plugin', actions: ['alpha.read'], requireProjectIdMatch: true }],
      },
    ],
    apiTokenDelegations: [{ targetComponentId: 'alpha-plugin', actions: ['alpha.lookup'], requireProjectIdMatch: true }],
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': "export const version = '1.0.0'; export default (ctx, config) => ctx.provide('zeta-plugin', { version, health: () => true, call: async () => config.apiTokenRegistry.getSnapshot() });",
    },
  })
  const alphaV1 = packaged({
    componentId: 'alpha-plugin',
    featureId: 'alpha-plugin',
    version: '1.0.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'business', id: 'alpha' },
    apiTokenScopes: [
      { id: 'beta:admin', label: 'Beta Admin', description: 'Administer beta', actions: ['beta.manage'] },
      { id: 'alpha:read', label: 'Alpha Read', description: 'Read alpha records', actions: ['alpha.read'] },
    ],
    apiTokenDelegations: [{ targetComponentId: 'beta-plugin', actions: ['beta.fetch'] }],
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': "export const version = '1.0.0'; export default (ctx, config) => ctx.provide('alpha-plugin', { version, health: () => true, call: async () => config.apiTokenRegistry.getSnapshot() });",
    },
  })
  const alphaV2 = packaged({
    componentId: 'alpha-plugin',
    featureId: 'alpha-plugin',
    version: '1.1.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'business', id: 'alpha' },
    apiTokenScopes: [
      { id: 'alpha:read', label: 'Alpha Read v2', description: 'Read alpha records v2', actions: ['alpha.read'] },
    ],
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': "export const version = '1.1.0'; export default (ctx, config) => ctx.provide('alpha-plugin', { version, health: () => true, call: async () => config.apiTokenRegistry.getSnapshot() });",
    },
  })
  const conflict = packaged({
    componentId: 'conflict-plugin',
    featureId: 'conflict-plugin',
    version: '1.0.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'business', id: 'conflict' },
    apiTokenScopes: [
      { id: 'alpha:read', label: 'Conflict', description: 'Collides with alpha', actions: ['conflict.read'] },
    ],
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': "export const version = '1.0.0'; export default (ctx) => ctx.provide('conflict-plugin', { version, health: () => true, call: async () => true });",
    },
  })
  try {
    await observe('service.plugins.restore', 'teams-business-host', 'ok', async (assert: Assertions) => {
      await host.restore()
      assert.deepEqual(host.components(), [])
    })
    await observe('service.plugin.apply', 'registry-observer', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(observer.release, observer.bytes)).health, 'healthy')
    })
    let lastRevision = 0
    await observe('service.plugin.call', 'registry-observer', 'ok', async (assert: Assertions) => {
      const state = await host.call('registry-observer', {}) as { notifications: number; invalidListener: boolean; snapshot: ApiTokenRegistrySnapshot }
      assert.equal(state.invalidListener, true)
      assert.equal(state.snapshot.contractVersion, 1)
      assert.equal(state.snapshot.revision, 1)
      assert.deepEqual(state.snapshot.scopes, [])
      assert.deepEqual(state.snapshot.delegations, [])
      lastRevision = state.snapshot.revision
    })
    await observe('service.plugin.apply', 'zeta-plugin', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(zeta.release, zeta.bytes)).health, 'healthy')
    })
    await observe('service.plugin.call', 'registry-observer', 'ok', async (assert: Assertions) => {
      const state = await host.call('registry-observer', {}) as { notifications: number; snapshot: ApiTokenRegistrySnapshot }
      assert.equal(state.notifications, 2)
      assert.ok(state.snapshot.revision > lastRevision)
      lastRevision = state.snapshot.revision
      assert.deepEqual(state.snapshot.scopes.map(scope => `${scope.id}@${scope.componentId}`), ['zeta:write@zeta-plugin'])
      assert.deepEqual(state.snapshot.delegations, [{ callerComponentId: 'zeta-plugin', targetComponentId: 'alpha-plugin', actions: ['alpha.lookup'], requireProjectIdMatch: true }])
    })
    await observe('service.plugin.apply', 'alpha-plugin', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(alphaV1.release, alphaV1.bytes)).health, 'healthy')
    })
    await observe('service.plugin.call', 'registry-observer', 'ok', async (assert: Assertions) => {
      const state = await host.call('registry-observer', {}) as { notifications: number; snapshot: ApiTokenRegistrySnapshot }
      assert.equal(state.notifications, 3)
      assert.ok(state.snapshot.revision > lastRevision)
      lastRevision = state.snapshot.revision
      assert.deepEqual(state.snapshot.scopes.map(scope => `${scope.id}@${scope.componentId}`), [
        'alpha:read@alpha-plugin',
        'beta:admin@alpha-plugin',
        'zeta:write@zeta-plugin',
      ])
      assert.deepEqual(state.snapshot.delegations.map(item => `${item.callerComponentId}->${item.targetComponentId}`), [
        'alpha-plugin->beta-plugin',
        'zeta-plugin->alpha-plugin',
      ])
    })
    await observe('service.plugin.call', 'alpha-plugin', 'ok', async (assert: Assertions) => {
      const selfSnapshot = await host.call('alpha-plugin', {}) as ApiTokenRegistrySnapshot
      assert.equal(selfSnapshot.revision, lastRevision)
      assert.deepEqual(selfSnapshot.scopes.map(scope => scope.id), ['alpha:read', 'beta:admin', 'zeta:write'])
    })
    await observe('service.plugin.apply', 'conflict-plugin', 'error', async (assert: Assertions) => {
      await assert.rejects(host.apply(conflict.release, conflict.bytes), /duplicate api token scope id across plugins: alpha:read/)
      assert.equal(host.components().some(component => component.id === 'conflict-plugin'), false)
    })
    await observe('service.plugin.call', 'registry-observer', 'ok', async (assert: Assertions) => {
      const state = await host.call('registry-observer', {}) as { notifications: number; snapshot: ApiTokenRegistrySnapshot }
      assert.equal(state.notifications, 3)
      assert.equal(state.snapshot.revision, lastRevision)
    })
    await observe('service.plugin.apply', 'alpha-plugin', 'ok', async (assert: Assertions) => {
      assert.equal((await host.apply(alphaV2.release, alphaV2.bytes)).version, '1.1.0')
    })
    await observe('service.plugin.call', 'registry-observer', 'ok', async (assert: Assertions) => {
      const state = await host.call('registry-observer', {}) as { notifications: number; snapshot: ApiTokenRegistrySnapshot }
      assert.equal(state.notifications, 4)
      assert.ok(state.snapshot.revision > lastRevision)
      lastRevision = state.snapshot.revision
      assert.deepEqual(state.snapshot.scopes.map(scope => `${scope.id}:${scope.label}`), [
        'alpha:read:Alpha Read v2',
        'zeta:write:Zeta Write',
      ])
      assert.deepEqual(state.snapshot.delegations.map(item => `${item.callerComponentId}->${item.targetComponentId}`), [
        'zeta-plugin->alpha-plugin',
      ])
    })
    await observe('service.plugin.disable', 'zeta-plugin', 'ok', async (assert: Assertions) => {
      await host.disable('zeta-plugin')
      assert.equal(host.components().some(item => item.id === 'zeta-plugin'), false)
    })
    await observe('service.plugin.call', 'registry-observer', 'ok', async (assert: Assertions) => {
      const state = await host.call('registry-observer', {}) as { notifications: number; snapshot: ApiTokenRegistrySnapshot }
      assert.equal(state.notifications, 5)
      assert.ok(state.snapshot.revision > lastRevision)
      assert.deepEqual(state.snapshot.scopes.map(scope => scope.id), ['alpha:read'])
      assert.deepEqual(state.snapshot.delegations, [])
    })
  } finally {
    await host.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('apiTokenRegistry worker bridge isolates listener failures, ignores stale revisions and revokes access on disposal', {
  category: 'trace-contract',
  reason: 'Verifies isolated Worker snapshot cloning, monotonic revision filtering, listener error telemetry and disposal revocation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'api-token-worker-'))
  const file = join(root, 'plugin.mjs')
  const { context, records } = observedTestContext('api-token-worker')
  const initial: ApiTokenRegistrySnapshot = { contractVersion: 1, revision: 0, scopes: [], delegations: [] }
  let worker: IsolatedPlugin | undefined
  try {
    await writeFile(file, `
      import { writeFile } from 'node:fs/promises';
      export const version = '1.0.0';
      export default (ctx, config) => {
        const registry = config.apiTokenRegistry;
        let notifications = 0;
        registry.subscribe(() => { throw new Error('sync listener failed') });
        registry.subscribe(async () => { throw new Error('async listener failed') });
        const unsubscribe = registry.subscribe(() => { notifications++ });
        ctx.effect(() => async () => {
          let unavailable = 0;
          for (const read of [() => registry.getSnapshot(), () => registry.subscribe(() => {})]) {
            try { read() } catch { unavailable++ }
          }
          await writeFile(config.dataDir + '/disposed.json', JSON.stringify({ notifications, unavailable }));
        });
        ctx.provide('api-token-observer', {
          version,
          health: () => true,
          call: async (input) => {
            if (input?.unsubscribe) unsubscribe();
            return { notifications, snapshot: registry.getSnapshot() };
          },
        });
      };
    `)
    worker = await IsolatedPlugin.start(context, {
      observation: createPluginIsolationObservation(context),
      journalDirectory: join(root, 'startup'),
      componentId: 'api-token-observer',
      version: '1.0.0',
      hostApi: 'server-v5',
      moduleUrl: pathToFileURL(file).href,
      config: { dataDir: root, peerDiscovery: { declared: [], active: [] }, apiTokenRegistry: initial },
    }, 2_000, 2_000)
    const read = () => worker!.invoke('server-call', [{}]) as Promise<{ notifications: number; snapshot: ApiTokenRegistrySnapshot }>
    checkpoint.deepEqual(await read(), { notifications: 0, snapshot: initial })
    const next: ApiTokenRegistrySnapshot = {
      contractVersion: 1,
      revision: 1,
      scopes: [{ componentId: 'sample-server', id: 'sample:read', label: 'Sample', description: 'Read sample', actions: ['sample.read'] }],
      delegations: [],
    }
    worker.publishApiTokenRegistry(next)
    checkpoint.deepEqual(await read(), { notifications: 1, snapshot: next })
    await waitFor(
      async () => records.filter(record => record.name === 'plugin.api-token-registry.listener.failed'),
      value => value.length >= 2,
      'listener failures observed',
      3_000,
    )
    worker.publishApiTokenRegistry(initial)
    worker.publishApiTokenRegistry(next)
    checkpoint.equal((await read()).notifications, 1)
    checkpoint.throws(() => worker!.publishApiTokenRegistry({ ...next, revision: -1 }), /invalid api token registry snapshot/)
    await worker.invoke('server-call', [{ unsubscribe: true }])
    worker.publishApiTokenRegistry({ ...next, revision: 2 })
    checkpoint.equal((await read()).notifications, 1)
    checkpoint.equal((await read()).snapshot.revision, 2)
    await worker.dispose()
    worker.publishApiTokenRegistry({ ...next, revision: 3 })
    checkpoint.deepEqual(JSON.parse(await readFile(join(root, 'disposed.json'), 'utf8')), { notifications: 1, unavailable: 2 })
  } finally {
    await worker?.dispose()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('checkedServerRelease validates apiTokenScopes and apiTokenDelegations declarations', {
  category: 'unit',
  reason: 'Validates server artifact schema checks for apiTokenScopes and apiTokenDelegations without starting Workers.',
}, () => {
  const validate = (overrides: Record<string, unknown>) => {
    const artifact = {
      componentId: 'sample-server',
      featureId: 'sample-server',
      version: '1.0.0',
      hostApi: 'server-v5',
      entry: 'server.js',
      contract: 'contract.js',
      files: { 'server.js': 'export const version = "1.0.0"', 'contract.js': 'export {}' },
      ...overrides,
    }
    const bytes = Buffer.from(JSON.stringify(artifact))
    const release = describePlugin(bytes, { artifact: 'artifact.json', publisher: 'test' })
    return checkedServerRelease(release, bytes, checkedPluginSchema)
  }

  const valid = validate({
    apiTokenScopes: [
      {
        id: 'sample:read',
        label: 'Sample Read',
        description: 'Read sample records',
        requireCredentialIdentity: true,
        actions: ['sample.list', { action: 'sample.get', projectIdPath: 'project.id', when: [{ path: 'archived', notEquals: true }] }],
        delegated: [{ targetComponentId: 'peer-server', actions: ['peer.read'], requireProjectIdMatch: true }],
      },
    ],
    apiTokenDelegations: [{ targetComponentId: 'peer-server', actions: ['peer.write'], requireProjectIdMatch: false }],
  })
  checkpoint.equal(valid.apiTokenScopes?.length, 1)
  checkpoint.equal(valid.apiTokenDelegations?.length, 1)

  checkpoint.throws(() => validate({ hostApi: 'server-v1', apiTokenScopes: [{ id: 'sample:read', label: 'Read', description: 'Read', actions: ['sample.read'] }] }), /invalid server bundle artifact apiTokenScopes declaration/)
  checkpoint.throws(() => validate({ hostApi: 'server-v1', apiTokenDelegations: [{ targetComponentId: 'peer-server', actions: ['peer.read'] }] }), /invalid server bundle artifact apiTokenDelegations declaration/)
  checkpoint.throws(() => validate({ apiTokenScopes: [{ id: 'INVALID_SCOPE', label: 'Bad', description: 'Bad', actions: ['sample.read'] }] }), /invalid or duplicate api token scope id/)
  checkpoint.throws(() => validate({
    apiTokenScopes: [
      { id: 'sample:read', label: 'A', description: 'A', actions: ['sample.read'] },
      { id: 'sample:read', label: 'B', description: 'B', actions: ['sample.list'] },
    ],
  }), /invalid or duplicate api token scope id/)
  checkpoint.throws(() => validate({ apiTokenScopes: [{ id: 'sample:read', label: 'A', description: 'A', actions: [] }] }), /invalid api token scope actions/)
  checkpoint.throws(() => validate({ apiTokenDelegations: [{ targetComponentId: 'INVALID', actions: ['peer.read'] }] }), /invalid api token delegated targetComponentId/)
  checkpoint.throws(() => validate({ apiTokenDelegations: [{ targetComponentId: 'peer-server', actions: ['peer.read', 'peer.read'] }] }), /invalid api token delegated action/)

  const validateThirdParty = (overrides: Record<string, unknown>) => {
    const artifact = {
      componentId: 'acme-connector-server',
      featureId: 'acme-connector',
      version: '1.0.0',
      hostApi: 'server-v5',
      sourceKind: 'third-party' as const,
      pluginScope: { layer: 'business' as const, id: 'acme-connector' },
      entry: 'server.js',
      contract: 'contract.js',
      files: { 'server.js': 'export const version = "1.0.0"', 'contract.js': 'export {}' },
      ...overrides,
    }
    const bytes = Buffer.from(JSON.stringify(artifact))
    const release = {
      componentId: artifact.componentId,
      version: artifact.version,
      type: 'feature' as const,
      hostApi: artifact.hostApi,
      sourceKind: artifact.sourceKind,
      ...(overrides.startup !== undefined ? { startup: overrides.startup as 'required' | 'optional' } : {}),
      dependencies: [],
      publisher: 'test',
      artifact: 'artifact.json',
      sha256: sha256(bytes),
      size: bytes.length,
    }
    return checkedServerRelease(release, bytes, checkedPluginSchema)
  }

  checkpoint.ok(validateThirdParty({
    database: { schema: 'acme_connector' },
    apiTokenScopes: [
      { id: 'acme:read', label: 'Acme Read', description: 'Read acme records', actions: ['acme.list'] },
      { id: 'acme-connector:write', label: 'Acme Write', description: 'Write acme records', actions: ['acme.write'] },
    ],
    extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'acme-forge' }] },
  }))

  for (const [field, value] of [
    ['hostOnlyActions', ['secret.op']],
    ['hostIdentity', { contractVersion: 1, statusAction: 's', contentCredentialAction: 'c', marketCredentialAction: 'm', identityMutationActions: ['l'] }],
    ['remoteDelegation', { contractVersion: 1, channel: 'account' }],
    ['remoteDelegatedActions', ['plan']],
    ['tools', []],
    ['apiTokenDelegations', [{ targetComponentId: 'team-groups-server', actions: ['membership.resolve'] }]],
    ['github', { webhook: false, patEncryption: true }],
    ['scm', { providers: { github: { webhook: false, patEncryption: true } } }],
    ['hostDispatch', true],
    ['credentialIdentity', true],
    ['backgroundJobs', { startAction: 'a.start', statusAction: 'a.status', cancelAction: 'a.cancel', retryAction: 'a.retry' }],
    ['initializationActions', ['init.run']],
    ['cliScopeResolver', { action: 'resolve', contractVersion: 1, commands: [] }],
    ['objectStorage', { bucket: 'default', maxObjectBytes: 1024, maxAccessTtlSeconds: 60, permissions: ['download'] }],
    ['contentStream', { resolveAction: 'content.resolve' }],
    ['clientInstall', { default: true, capabilities: ['agents'] }],
  ] as Array<[string, unknown]>) {
    checkpoint.throws(
      () => validateThirdParty({ [field]: value }),
      /third-party server plugin must not declare privileged field/,
    )
  }
  checkpoint.throws(() => validateThirdParty({ startup: 'required' }), /startup: required/)
  checkpoint.throws(() => validateThirdParty({ database: { schema: 'project_blueprint' } }), /vendor prefix/)
  checkpoint.throws(
    () => validateThirdParty({ apiTokenScopes: [{ id: 'tasks:read', label: 'Tasks', description: 'Spoof', actions: ['acme.list'] }] }),
    /vendor prefix or componentId/,
  )
  checkpoint.throws(
    () => validateThirdParty({ apiTokenScopes: [{ id: 'quality:read', label: 'Quality', description: 'Spoof', actions: ['acme.list'] }] }),
    /vendor prefix or componentId/,
  )
  checkpoint.throws(
    () => validateThirdParty({ extensions: { defines: [{ point: 'agent.adapter', version: 1 }] } }),
    /must not define platform or foundation extension point/,
  )
  checkpoint.throws(
    () => validateThirdParty({ extensions: { implements: [{ point: 'workspace.role-capabilities', version: 1, id: 'acme-role' }] } }),
    /must not implement extension point/,
  )
  checkpoint.throws(
    () => validateThirdParty({ extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'github' }] } }),
    /must start with its vendor prefix/,
  )

  checkpoint.throws(
    () => checkedApiTokenScopeDeclarations(
      [{ id: 'tasks:read', label: 'Tasks', description: 'Spoof', actions: ['acme.list'] }],
      { sourceKind: 'third-party', prefix: 'acme-' },
    ),
    /vendor prefix or componentId/,
  )
  checkpoint.throws(
    () => checkedApiTokenRegistrySnapshot({
      contractVersion: 1,
      revision: 1,
      scopes: [{ componentId: 'acme-connector-server', sourceKind: 'third-party', id: 'tasks:read', label: 'Tasks', description: 'Spoof', actions: ['acme.list'] }],
      delegations: [],
    }),
    /vendor prefix or componentId/,
  )
  checkpoint.throws(
    () => checkedApiTokenRegistrySnapshot({
      contractVersion: 1,
      revision: 1,
      scopes: [],
      delegations: [{ callerComponentId: 'acme-connector-server', sourceKind: 'third-party', targetComponentId: 'team-groups-server', actions: ['membership.resolve'] }],
    }),
    /third-party plugin must not declare apiTokenDelegations/,
  )
})

caseTest('cold deployment activation never persists sideloaded server bundles into active.json', {
  category: 'unit',
  reason: 'Verifies P1-1 cold deployment exclusion of sideloaded bundles so subsequent host restarts restore cleanly.',
  timeout: 30_000,
}, async () => {
  const coldRoot = await mkdtemp(join(tmpdir(), 'icode-cold-sideload-'))
  const coldCtx = observedTestContext('cold-sideload-test')
  let host = new ServerBundleHost(coldCtx.context, createServerInstallationServices(coldRoot), createPluginIsolationObservation)
  const directory = packaged({
    componentId: 'init-directory',
    featureId: 'init-directory',
    version: '1.0.0',
    hostApi: 'server-v5',
    pluginScope: { layer: 'platform', id: 'directory' },
    initializationActions: ['catalogue.publish'],
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': `
        export const version = '1.0.0';
        export default (ctx) => {
          ctx.provide('init-directory', {
            version,
            health: () => true,
            expectInitializers() {},
            initializeFromDependency() { return { ok: true } },
            call: async () => ({ ok: true }),
          });
        };
      `,
    },
  })
  const consumer = packaged(optionalConsumerArtifact('cold-consumer', '1.0.0', 'absent-optional-peer', {
    dependencies: [{ componentId: 'init-directory', range: '>=1.0.0-0 <2.0.0-0', actions: ['catalogue.publish'], initializationActions: ['catalogue.publish'] }],
  }))
  const pureSideload = packaged({
    componentId: 'acme-ephemeral-server',
    featureId: 'acme-ephemeral',
    version: '0.1.0',
    hostApi: 'server-v5',
    sourceKind: 'third-party',
    pluginScope: { layer: 'business', id: 'acme-ephemeral' },
    entry: 'server.js',
    contract: 'contract.js',
    files: {
      'contract.js': 'export {}',
      'server.js': "export const version = '0.1.0'; export default (ctx) => ctx.provide('acme-ephemeral-server', { version, health: () => true, call: async () => ({ ephemeral: true }) });",
    },
  })
  try {
    await host.restore()
    await host.applySideload(pureSideload.release, pureSideload.bytes)
    const targets = [directory, consumer]
    const plan = createDeploymentPlan({
      releases: targets.map(item => item.release),
      baselines: [{ nodeId: 'server', role: 'server', components: [] }],
      targets: targets.map(item => item.release),
      nodeIds: [],
      catalogRevision: 'd'.repeat(64),
      createdAt: new Date().toISOString(),
      createdBy: 'owner',
      prepareTimeoutMs: 60_000,
    })
    const req = {
      planId: plan.id,
      preparationId: hostPreparationId(plan, 'server'),
      host: plan.hosts[0]!,
      holdUntilReleased: false,
      artifacts: Object.fromEntries(targets.map(item => [item.release.sha256, item.bytes.toString('base64')])),
    }
    const prepared = await host.prepareDeployment(req)
    checkpoint.equal(prepared.activation, 'cold')
    const executed = await host.executeDeployment(req.preparationId)
    checkpoint.equal(executed.phase, 'completed')

    const activeEntries = JSON.parse(await readFile(join(coldRoot, 'server-components', 'active.json'), 'utf8')) as Array<{ componentId: string }>
    checkpoint.deepEqual(activeEntries.map(item => item.componentId).sort(), ['cold-consumer', 'init-directory'])
    await host.close()

    host = new ServerBundleHost(coldCtx.context, createServerInstallationServices(coldRoot), createPluginIsolationObservation)
    await host.restore()
    checkpoint.deepEqual(host.components().map(item => item.id).sort(), ['cold-consumer', 'init-directory'])
  } finally {
    await host.close()
    await coldCtx.context.fiber.dispose()
    await rm(coldRoot, { recursive: true, force: true })
  }
})
