// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { SUPPORTED_UI_API_VERSIONS } from '../../../../../framework/client/ui/src/contracts/ui.js'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { checkPlatformUiApiMetadata } from '../../../../../engineering/release/contracts/ui-api.js'
import { CLIENT_HOST_CONTRACT_VERSION, WINDOWS_ENV_HELPER_PROTOCOL, checkPlatformClientHostContractMetadata, clientHostContractComponentIds, windowsEnvHelperConsumerPlatformIds } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { platformInstallPlan } from '../../../support/applications/deployment/platform-install-plan.js'
import { readInstallPlan, downloadInstallPlan } from '../../../../../framework/client/installation/src/client-install.js'
import { installPlanPlugins } from '../../../../../framework/client/installation/src/install-plan-plugins.js'
import { extractInstaller, initializeChrysEngine, probeChrysVersion } from '../../../../../business/domain/agent-adapter-icode/src/client/runtime.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

caseTest('platform installation fixture supplies fixed downloads, real pending plugins and an isolated native engine command contract', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-plan-'))
  const server = createServer()
  try {
    const supportedUiApis: Record<string, string[]> = { 'client-core': [...SUPPORTED_UI_API_VERSIONS], 'client-ui': [...SUPPORTED_UI_API_VERSIONS], 'client-installer': [...SUPPORTED_UI_API_VERSIONS] }
    for (const componentId of clientPlatformIds) {
      const directory = join(root, 'components', componentId)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), JSON.stringify({ componentId, version: '2.0.0',
        ...(supportedUiApis[componentId] ? { supportedUiApis: supportedUiApis[componentId] } : {}),
        ...(clientHostContractComponentIds.some(id => id === componentId) ? { clientHostContractVersion: CLIENT_HOST_CONTRACT_VERSION } : {}),
        ...(componentId === 'client-installer' ? { windowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL } : {}),
        ...(windowsEnvHelperConsumerPlatformIds.some(id => id === componentId) ? { requiresWindowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL } : {}),
        files: {} }))
    }
    await writeFile(join(root, 'app.zip'), 'transport fixture; base archive structure is checked by platform installation tests')
    await writeFile(join(root, process.platform === 'win32' ? 'runtime.zip' : 'runtime.tar.gz'), 'node transport fixture')
    const fixture = await platformInstallPlan(root, root, '2.0.0')
    server.on('request', (request, response) => {
      const digest = request.url?.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
      const bytes = digest ? fixture.blobs.get(digest) : undefined
      if (!bytes) return response.writeHead(404).end()
      response.end(bytes)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const file = join(root, 'plan.json')
    await writeFile(file, JSON.stringify(fixture.plan(origin, 'test')))
    const plan = await readInstallPlan(file, 'test')
    await assert.rejects(readInstallPlan(file, 'prod'), /environment mismatch/)
    const downloads = join(root, 'downloads')
    await downloadInstallPlan(plan, downloads)
    for (const artifact of plan.artifacts.filter(item => item.type !== 'runtime')) {
      const downloaded = JSON.parse(await readFile(join(downloads, artifact.sha256), 'utf8'))
      if (artifact.type === 'platform') {
        assert.deepEqual(artifact.supportedUiApis, supportedUiApis[artifact.componentId], 'native install plans preserve each actual platform artifact capability list')
        assert.doesNotThrow(() => checkPlatformUiApiMetadata(downloaded, artifact))
        assert.doesNotThrow(() => checkPlatformClientHostContractMetadata(downloaded, artifact))
        if (downloaded.supportedUiApis) assert.throws(() => checkPlatformUiApiMetadata(downloaded, { ...artifact, supportedUiApis: undefined }), /release supported UI APIs differ from platform artifact/)
        if (downloaded.clientHostContractVersion) assert.throws(() => checkPlatformClientHostContractMetadata(downloaded, { ...artifact, clientHostContractVersion: undefined }), /release client host contract version differs from platform artifact/)
        if (downloaded.windowsEnvHelperProtocol) {
          assert.equal(artifact.windowsEnvHelperProtocol, downloaded.windowsEnvHelperProtocol)
          assert.throws(() => checkPlatformClientHostContractMetadata(downloaded, { ...artifact, windowsEnvHelperProtocol: undefined }), /release Windows environment helper protocol differs from platform artifact/)
        }
        if (downloaded.requiresWindowsEnvHelperProtocol) {
          assert.equal(artifact.requiresWindowsEnvHelperProtocol, downloaded.requiresWindowsEnvHelperProtocol)
          assert.throws(() => checkPlatformClientHostContractMetadata(downloaded, { ...artifact, requiresWindowsEnvHelperProtocol: undefined }), /release required Windows environment helper protocol differs from platform artifact/)
        }
      } else assert.equal(artifact.uiApi, downloaded.manifest.uiApi, 'native install plans preserve the actual plugin UI requirement')
    }
    const observed = await installPlanPlugins({ plan, downloads, dataDir: join(root, 'state'), businessUrl: origin, nodeId: 'fixture-pending-device', pending: true })
    assert.deepEqual(observed.map(item => item.id).sort(), ['account-access', 'agent-adapter-agy', 'agent-adapter-claude-code', 'agent-adapter-codex', 'agent-adapter-dsh', 'agent-adapter-icode', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-execution', 'agent-management', 'hook-management', 'hook-writer-git', 'team-groups'])
    for (const item of observed) {
      assert.equal(item.health, 'pending', item.id)
      assert.equal(item.installation?.enabled, true, item.id)
      assert.equal(item.version, plan.artifacts.find(artifact => artifact.componentId === item.id)!.version, `${item.id} retains its exact planned version`)
    }
    assert.ok(plan.artifacts.filter(item => item.type === 'platform').every(item => item.version === '2.0.0'), 'platform and plugin versions are independent')
    const engine = plan.artifacts.find(item => item.componentId === 'chrys-engine')!
    const logFile = join(root, 'engine.log')
    const launcher = await extractInstaller(join(downloads, engine.sha256), join(root, 'engine-extracted'), process.platform, logFile)
    const runtime = join(root, 'isolated-engine')
    assert.equal((await initializeChrysEngine(launcher, runtime, { cwd: root, timeoutMs: 10_000, logFile })).code, 0)
    const version = await probeChrysVersion(launcher, runtime, { timeoutMs: 10_000 })
    assert.equal(version.code, 0)
    assert.equal(version.output.trim(), engine.version)
    assert.equal((await readFile(join(runtime, 'runtime', 'fixture-version'), 'utf8')).trim(), engine.version)
  } finally {
    if (server.listening) await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})
