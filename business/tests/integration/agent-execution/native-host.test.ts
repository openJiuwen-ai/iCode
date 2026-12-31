// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import {
  flowTest,
  type Assertions
} from '../../../../engineering/testing/flow-test.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { packDataPlatform } from '../../../domain/data-platform/pack.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { managementBundles, writeAdapterArtifact } from '../agent-management/adapter-fixture.js'
import {
  mkdtemp,
  chmod,
  rm,
  mkdir,
  writeFile,
  realpath
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import type { SessionCommand, SessionSnapshot } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

flowTest(
  'native session API traverses Gateway Core management coordinator and adapter without a management session page',
  { category: 'business', timeout: 60000, skip: process.platform === 'win32' },
  async (flow) => {
    const root = await mkdtemp(join(tmpdir(), 'native-host-')),
      previous = Object.fromEntries([
        'CODEX_HOME', 'ICODE_LOCAL_CREDENTIAL', 'ICODE_PROFILE', 'ICODE_INSTALL_ROOT',
        'ICODE_CHRYS_BINARY', 'ICODE_CHRYS_HOME', 'ICODE_OPENCODE_COMMAND',
        'ICODE_PI_COMMAND', 'ICODE_PI_SCRIPT',
        'ICODE_DSH_COMMAND', 'ICODE_CLAUDE_COMMAND', 'ICODE_AGY_COMMAND',
        'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
        'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME'
      ].map(key => [key, process.env[key]]))
    await mkdir(join(root, 'config'))
    await mkdir(join(root, 'home'))
    process.env.CODEX_HOME = join(root, 'config')
    process.env.ICODE_LOCAL_CREDENTIAL = 'native-host-test'
    process.env.HOME = join(root, 'home')
    process.env.USERPROFILE = join(root, 'home')
    process.env.LOCALAPPDATA = join(root, 'home', 'AppData', 'Local')
    process.env.APPDATA = join(root, 'home', 'AppData', 'Roaming')
    delete process.env.XDG_DATA_HOME
    delete process.env.XDG_CONFIG_HOME
    delete process.env.XDG_CACHE_HOME
    process.env.ICODE_PROFILE = 'test'
    delete process.env.ICODE_INSTALL_ROOT
    process.env.ICODE_CHRYS_HOME = join(root, 'chrys')
    delete process.env.ICODE_CHRYS_BINARY
    process.env.ICODE_OPENCODE_COMMAND = join(root, 'missing-opencode')
    process.env.ICODE_PI_COMMAND = join(root, 'missing-pi')
    delete process.env.ICODE_PI_SCRIPT
    process.env.ICODE_DSH_COMMAND = join(root, 'missing-dsh')
    process.env.ICODE_CLAUDE_COMMAND = join(root, 'missing-claude')
    process.env.ICODE_AGY_COMMAND = join(root, 'missing-agy')
    await mkdir(join(root, 'state/plugins/account-access/data'), {
      recursive: true
    })
    await writeFile(
      join(root, 'state/plugins/account-access/data/session.json'),
      JSON.stringify({
        businessUrl: 'http://127.0.0.1:1',
        username: 'fixture-user',
        session: {
          userId: '11111111-1111-4111-8111-111111111111',
          accessToken: 'a'.repeat(43),
          refreshToken: 'b'.repeat(43)
        }
      })
    )
    const entry = join(root, 'codex'),
      fixture = pathToFileURL(
        resolve(import.meta.dirname, 'fixtures/native-rpc.mjs')
      ).href
    await writeFile(
      entry,
      `#!${process.execPath}\nif(process.argv.includes('--version')){process.stdout.write('codex-cli 0.160.1\\n')}else{process.argv.splice(2,0,'codex');await import(${JSON.stringify(fixture)})}\n`
    )
    await chmod(entry, 0o755)
    const records: TelemetryRecord[] = []
    let core: Awaited<ReturnType<typeof startCore>> | undefined,
      gateway: ReturnType<typeof startUiServer> | undefined,
      browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
    const daemon = createServer((req, res) => {
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': ready\n\n')
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url === '/api/node/heartbeat' ? { desired: [], operations: [] } : { platform: { currentVersion: '1.0.0' } }))
    }).listen(0, '127.0.0.1')
    await once(daemon, 'listening')
    try {
      const bundles = await managementBundles(join(root, 'bundles'))
      bundles.push(await writeAdapterArtifact(join(root, 'bundles', 'data-platform'), await packDataPlatform('1.0.0', join(root, 'data-platform.json'))))
      core = await startCore({
        credential: 'native-host-test',
        dataDir: join(root, 'state'),
        businessUrl: 'http://127.0.0.1:1',
        nodeId: 'personal-sharing-test-device',
        nodeCredential: 'isolated-device-credential',
        controlUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}`,
        sourceLauncher: await writeSourceClientLauncher(join(root, 'launcher'), 'http://127.0.0.1:51234'),
        sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })),
        daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}`,
        initialBundles: bundles,
        recordTelemetry: (r) => records.push(r)
      })
      const coreUrl = `http://127.0.0.1:${core.port}`
      const result = await fetch(
        coreUrl + '/api/bundles/agent-management/call',
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer native-host-test',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            action: 'adapter.call',
            adapterId: 'codex',
            command: {
              action: 'instance.adopt',
              kind: 'cli',
              entry,
              expectedTarget: await realpath(entry),
              expectedVersion: '0.160.1'
            }
          })
        }
      )
      if (!result.ok)
        throw new Error(
          'Isolated native adoption failed: ' + (await result.text())
        )
      gateway = startUiServer(0, coreUrl, {
        daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}`,
        recordTelemetry: (r) => records.push(r)
      })
      await once(gateway, 'listening')
      browser = await launchTestBrowser()
      const page = await browser.newPage({
        viewport: { width: 1440, height: 1000 }
      })
      page.setDefaultTimeout(10000)
      const call = <T>(input: unknown): Promise<T> => page.evaluate(async input => {
        const response = await fetch('/api/bundles/agent-management/call', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
        })
        const body = await response.json()
        if (!response.ok) throw new Error(body.error ?? `Management request failed (${response.status})`)
        return body.result
      }, input)
      const op = flow.operation({
        name: 'agent.session.call',
        componentId: 'agent-execution',
        terminal: 'ok',
        read: () => records,
        operationId: () =>
          records.find(
            (r) =>
              r.name === 'operation.started' &&
              r.componentId === 'agent-execution' &&
              r.attributes?.action === 'native.send'
          )?.operationId,
        checkpoints: {
          send: {
            event: 'agent.session.native-result',
            attributes: { action: 'native.send' }
          }
        }
      })
      await op.checkpoint('send', async (check: Assertions) => {
        const removedShare = await fetch(coreUrl + '/api/bundles/data-platform/call', {
          method: 'POST',
          headers: { authorization: 'Bearer native-host-test', 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'personal-session.cli.write', values: { kind: 'personal-session.directory.set' } }),
        })
        check.equal(removedShare.status, 400)
        check.match((await removedShare.json() as { error: string }).error, /unknown action personal-session\.cli\.write/)
        const inventory = await fetch(coreUrl + '/api/bundles/agent-management/call', {
          method: 'POST',
          headers: { authorization: 'Bearer native-host-test', 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'session.instances' })
        })
        const inventoryBody = await inventory.text()
        check.equal(inventory.status, 200, inventoryBody)
        const instances = JSON.parse(inventoryBody).result.instances
        check.equal(instances.length, 1)
        check.equal(instances[0].owner.adapterId, 'codex')
        check.equal(instances[0].installation.entry, entry)
        const execution = bundles.find((bundle) => bundle.manifest.id === 'agent-execution')!.manifest
        check.deepEqual(execution.contributions, [])
        check.equal(execution.dependencies?.some((dep) => dep.componentId === 'agent-management'), false)
        const management = bundles.find((bundle) => bundle.manifest.id === 'agent-management')!.manifest
        check.equal(management.contributions?.some((item) => item.hostPage === 'agent-sessions'), false)
        check.equal(management.contributions?.some((item) => item.hostPage === 'agent'), true)
        const ackConsent = await fetch(coreUrl + '/api/bundles/data-platform/call', {
          method: 'POST',
          headers: { authorization: 'Bearer native-host-test', 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'consent.acknowledgeNotice' }),
        })
        check.equal(ackConsent.status, 200)
        await page.goto(
          `http://127.0.0.1:${(gateway!.address() as { port: number }).port}/#agent-sessions`
        )
        await page
          .getByRole('link', { name: '会话管理', exact: true })
          .click()
        await page.getByRole('main', { name: '会话管理', exact: true }).waitFor()
        check.equal(await page.locator('.page-header').count(), 0)
        check.equal(
          await page
            .getByRole('link', { name: '会话管理', exact: true })
            .count(),
          1
        )
        const capability = page.getByRole('status', { name: '会话管理能力状态', exact: true })
        await capability.getByRole('heading', { name: '会话管理尚未接入', exact: true }).waitFor()
        await assertLocatorInnerText(capability, '会话管理尚未接入', { assertions: check })
        check.equal(await page.locator('#agent-sessions').count(), 0)
        const native = (command: SessionCommand) => call<SessionSnapshot>({
          action: 'native.call', owner: instances[0].owner, command,
        })
        const created = await native({ action: 'native.create', cwd: root })
        check.equal(created.session.cwd, root)
        await native({ action: 'native.send', sessionId: created.session.id, message: 'hello' })
        const state = await waitFor(
          () => native({ action: 'native.read', sessionId: created.session.id }),
          state => state.session.status === 'idle',
          'native turn completed',
        )
        check.equal(state.session.cwd, root)
        check.equal(state.items.find(item => item.kind === 'user')?.text, 'hello')
        check.equal(state.items.find(item => item.kind === 'assistant')?.text, 'Native reply')
        await page.reload()
        await capability.getByRole('heading', { name: '会话管理尚未接入', exact: true }).waitFor()
        await assertLocatorInnerText(capability, '会话管理尚未接入', { assertions: check })
        const resumed = await native({ action: 'native.resume', sessionId: created.session.id })
        check.equal(resumed.session.id, created.session.id)
        check.equal(resumed.session.cwd, root)
        const restored = await native({ action: 'native.read', sessionId: created.session.id })
        check.equal(restored.items.filter(item => item.kind === 'assistant').length, 1)
        check.equal(restored.items.find(item => item.kind === 'assistant')?.text, 'Native reply')
        await page.getByRole('link', { name: 'Agent 管理', exact: true }).click()
        await page.locator('[data-title]').filter({ hasText: 'Codex' }).waitFor()
        await page.locator('[data-instance-rail] button').filter({ hasText: 'iCode' }).click()
        await page.getByRole('button', { name: '安装 iCode', exact: true }).waitFor()
        check.equal(await page.locator('[data-startup]').isVisible(), false)
        await page.locator('[data-config-summary] summary').click()
        await page.locator('[data-config-entries]').waitFor()
        check.equal(new URL(page.url()).hash, '#agent')
      })
    } finally {
      await browser?.close()
      if (gateway) {
        await new Promise<void>((resolve) => {
          gateway!.close(() => resolve())
          gateway!.closeAllConnections()
        })
      }
      await core?.close()
      await new Promise<void>((resolve) => {
        daemon.close(() => resolve())
        daemon.closeAllConnections()
      })
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(root, { recursive: true, force: true })
    }
  }
)
