// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createTeamsServer, type TeamsServer } from '../../../../console/src/server.js'
import { writeControlConfig } from '../../../../console/src/cli/config.js'
import { npmRegistryFixture } from '../../../../engineering/tests/support/release/npm-registry.js'
import { publishNpmArtifact } from '../../../../engineering/release/src/npm-artifacts.js'
import { commitNpmReleaseCatalog } from '../../../../engineering/release/src/npm-release-catalog.js'
import { releaseSnapshotBytes } from '../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../foundation/account-access/contracts/session.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'
import type { Assertions, Flow } from '../../../../engineering/testing/flow-test.js'

export async function releaseControlFixture(flow: Flow) {
  const registry = await npmRegistryFixture(flow, { githubOidc: true })
  let control: TeamsServer | undefined
  try {
    const source = join(registry.root, 'cli-source')
    await mkdir(source)
    const cli = await build({ entryPoints: ['console/src/cli/index.ts'], bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22' })
    const bytes = Buffer.from(cli.outputFiles[0].text)
    const release: ReleaseManifest = { componentId: 'control-cli', version: '1.1.7-test.1', hostApi: 'operator-cli-v1', publisher: 'icode-teams-official',
      artifact: 'icode-teams-control.js', size: bytes.length, sha256: sha256(bytes), dependencies: [], source: { ref: 'isolated-control-fixture', commit: 'a'.repeat(40) } }
    await writeFile(join(source, release.artifact), bytes)
    const description = releaseSnapshotBytes(release)
    await writeFile(join(source, 'release.json'), description)
    release.npmArtifact = await publishNpmArtifact(registry.config, { source, metadata: { kind: 'component', componentId: release.componentId,
      version: release.version, hostApi: release.hostApi!, dependencies: [], publication: { source: release.source!, metadataSha256: sha256(description) } } })
    const catalog = await commitNpmReleaseCatalog(registry.config, { catalog: { schemaVersion: 2, revision: '0'.repeat(64),
      releases: { 'control-cli': { [release.version]: release } }, platform: {}, bootstrap: {}, features: {}, combinations: {} } })
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, host: '127.0.0.1', port: 0, dataFile: join(registry.root, 'control-state.json'), offlineAfterMs: 180_000 })
    const app = control
    const request = controlFlow(flow, () => app)
    const post = (value: unknown, token?: string): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(value) })
    const session = await request.request('/api/admin/bootstrap', post({ username: 'release-owner', password: 'isolated-release-password' }), { status: 201 }, async (assert: Assertions, response) => {
      const value = await response.json() as Session; assert.ok(value.accessToken); return value
    })
    const node = await request.request('/api/nodes/register', post({ hostname: 'release-selected-client', platform: process.platform }, session.accessToken), { status: 201 }, async (assert: Assertions, response) => {
      const value = await response.json() as NodeRegistration; assert.ok(value.credential); return value
    })
    await request.request('/api/node/heartbeat', post({ nodeId: node.nodeId, hostname: 'release-selected-client', platform: process.platform,
      components: [{ id: 'client-feature', type: 'feature', version: '1.0.0', health: 'healthy', enabled: true }] }, node.credential),
    { status: 200, event: 'control.heartbeat.persisted' }, async (assert: Assertions, response) => { assert.deepEqual((await response.json()).desired, []) })
    const config = join(registry.root, 'private-control.json')
    await writeControlConfig({ contexts: { 'release-test': { server: app.url, environment: 'test', accessToken: session.accessToken, refreshToken: session.refreshToken } } }, config)
    const nodes = await request.request('/api/nodes', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (assert: Assertions, response) => {
      const value = await response.json() as Array<{ id: string; lastSeenAt: string; health: string }>
      assert.equal(value.length, 1); assert.equal(value[0].id, node.nodeId); assert.equal(value[0].health, 'healthy'); return value
    })
    const npmrc = join(registry.root, 'private.npmrc')
    await writeFile(npmrc, '')
    const temporary = join(registry.root, 'private-temp')
    await mkdir(temporary)
    let selectedTemporary = temporary
    if (process.platform !== 'win32') {
      selectedTemporary = join(registry.root, 'private-temp-alias')
      await symlink(temporary, selectedTemporary, 'dir')
    }
    const environment: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: join(registry.root, 'local-tool-cache'), NPM_CONFIG_USERCONFIG: npmrc,
      ICODE_TEAMS_CONTROL_CONFIG: config, NPM_CONFIG_OFFLINE: 'false', TMPDIR: selectedTemporary, TEMP: selectedTemporary, TMP: selectedTemporary }
    delete environment.ICODE_TEAMS_CONTROL_TOKEN; delete environment.ICODE_TEAMS_CONTROL_PASSWORD
    return { root: registry.root, registry: registry.config.registry, nodeId: node.nodeId, lastSeenAt: nodes[0].lastSeenAt,
      sourceDigest: sha256(Buffer.from(JSON.stringify(nodes))), cliVersion: release.version, catalogRevision: catalog.catalog.revision,
      environment,
      async close() { try { await app.close() } finally { await registry.close() } } }
  } catch (error) {
    try { await control?.close() } finally { await registry.close() }
    throw error
  }
}
