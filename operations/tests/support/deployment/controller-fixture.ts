// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import { createDeploymentController } from '../../../applications/deployment/src/delivery/deployment-controller.js'

export const release = (componentId: string, version = '1.0.0', hostApi = 'server-v2'): ReleaseManifest => ({
  componentId, version, hostApi, dependencies: [], sha256: (version === '1.0.0' ? 'a' : 'b').repeat(64), artifact: 'artifact.json', publisher: 'owner',
})
export const installed = (item: ReleaseManifest, type: ComponentState['type'] = 'feature'): ComponentState => ({
  id: item.componentId, version: item.version, type, health: 'healthy', dependencies: item.dependencies,
  installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true },
})
export function controllerFixture(server: ComponentState[], clients: Array<{ id: string; lifecycle: 'active'; platform: 'linux'; components: ComponentState[] }> = [],
  releases: ReleaseManifest[], checkPluginUsage: () => Promise<void> = async () => {},
  serverComponents?: (query?: { componentIds: string[] }) => Promise<ComponentState[]>,
  overrides: Partial<Parameters<typeof createDeploymentController>[0]> = {}) {
  const state = { current: { nodes: clients, deployments: [], deploymentPreviews: [], deploymentReleaseSnapshots: [], deploymentAuditRecords: [], hostDeployments: [] },
    withStore: async (run: () => Promise<unknown>) => run(), save: async () => {} }
  const controller = createDeploymentController({ environmentPlugins: () => ({ defaults: [], disabled: [], config: {} }), state, dataDir: join(tmpdir(), 'icode-scope-regression'), prepareTimeoutMs: 0, offlineAfterMs: 60000,
    now: () => Date.now(), observe: { event() {} }, runAdvance: async () => {}, allowAutoConfirmCore: false,
    catalog: async () => ({ revision: 'f'.repeat(64), releases, baselineReleases: releases }), serverComponents: serverComponents ?? (async () => server),
    checkPluginUsage, business: {}, artifact: async () => { throw Error('unexpected artifact read') }, artifactUrl: () => '',
    prepareHosts: async () => 'ready', advanceHosts: async () => 'completed',
    ...overrides,
  } as unknown as Parameters<typeof createDeploymentController>[0])
  return { state, controller }
}
