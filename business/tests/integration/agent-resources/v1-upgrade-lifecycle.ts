// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Page } from 'playwright'
import { launchTestBrowser, assertLocatorText } from '../../../../engineering/testing/browser.js'
import type { Assertions, Flow } from '../../../../engineering/testing/flow-test.js'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { ClientPluginCall } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { applyUpgrade, type UpgradeInspection, type UpgradeResult } from '../../../../.agents/skills/teams-resource-upgrade/scripts/upgrade.mjs'
import { resourceUiStateFixture } from './application-ui-fixtures.js'
import { v1UpgradeFixture } from './v1-upgrade-fixture.js'
import type { LocalResourcePage } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'

const execute = promisify(execFile)
const skillDirectory = fileURLToPath(new URL('../../../../.agents/skills/teams-resource-upgrade/', import.meta.url))

export async function verifyV1UpgradeLifecycle(flow: Flow, interrupted: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-ui-'))
  const browser = await launchTestBrowser()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'resource-upgrade-test', nodeId: 'local-test', enabled: true, emit(record) { records.push(record) } })
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousHome = process.env[homeKey]
  let stop: (() => Promise<void>) | undefined
  try {
    const e = await v1UpgradeFixture(root, true)
    process.env[homeKey] = dirname(e.agentsRoot)
    const portableSkill = join(root, 'portable-skill')
    await cp(skillDirectory, portableSkill, { recursive: true })
    const cli = async <T>(...args: string[]): Promise<T> => {
      const result = await execute(process.execPath, [join(portableSkill, 'scripts', 'upgrade.mjs'), ...args], { cwd: portableSkill, windowsHide: true, timeout: 30_000 })
      return JSON.parse(result.stdout) as T
    }
    const preservedPaths = [join(e.directory, 'SKILL.md'), join(e.directory, 'references', 'help.txt'), join(e.external, 'SKILL.md'), join(e.external, 'attachment.txt'), join(e.agentsRoot, 'skills', 'shared-skill', 'SKILL.md'), join(e.agentsRoot, 'skills', 'shared-skill', '.teams-resource.json')]
    const preservedBytes = await Promise.all(preservedPaths.map(path => readFile(path)))
    const oldReceipts = await Promise.all(['acquired', 'published', 'applied'].map(name => readFile(join(e.data, name + '.json'))))
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: resourceProvider } = await import('../../../domain/agent-resources/src/client/index.js')
    const { default: managementProvider } = await import('../../../foundation/agent-management/src/client/index.js')
    const built = await build({ stdin: { contents: `
import { mount } from './business/domain/agent-resources/src/client/ui/index.ts';
${resourceUiStateFixture}
const lifetime = new AbortController();
const observation = {tracedJson: async (_name, _url, init) => {
  const reply = await window.upgradeProviderCall(JSON.parse(init.body));
  return {response: {ok: reply.ok, status: reply.ok ? 200 : 500}, value: reply.value};
}};
mount(document.getElementById('root'), {device:'local', preview:false, state:resourceState, contributionId:'agent-resource-local', signal:lifetime.signal, setDirty(){}, reportError(error){throw error}, observation});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"test"' } })
    const start = async () => {
      const release = await acquireFileLock(join(root, 'core-instance.lock'), { waitMs: 1_000 })
      const ctx = new Context()
      telemetry.provide(ctx)
      let page: Page | undefined
      stop = async () => {
        try { await page?.close() } finally { try { await ctx.fiber.dispose() } finally { await release() } }
      }
      const peers: CallClientPlugin = async (id, input) => {
        const request = input as { action: string; input?: { action: string } }
        if (id === 'agent-management' || id === 'agent-resources') return (ctx.get(id) as { call: ClientPluginCall }).call(input, peers)
        if (id === 'account-access') {
          if (request.action === 'request-identity') return { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
          if (request.action === 'status') return { account: { userId: 'user-a', username: 'Upgrade test' } }
          if (request.action === 'invoke-bound' && request.input?.action === 'catalog.list') return []
          if (request.action === 'invoke-bound' && request.input?.action === 'visible-groups') return { groups: [] }
        }
        if (id.startsWith('agent-adapter-')) {
          const adapterId = id === 'agent-adapter-icode' ? 'chrys' : id.slice('agent-adapter-'.length)
          if (request.action === 'adapter.describe') return { id: adapterId, name: adapterId === 'chrys' ? 'iCode' : adapterId, uiBundleId: id, actions: ['adapter.skill-discovery'] }
          if (request.action === 'adapter.skill-discovery') return { detected: adapterId === 'chrys' }
        }
        throw new Error(`Unexpected external request: ${id}/${request.action}`)
      }
      await ctx.plugin(resourceProvider, { dataDir: e.data })
      await ctx.plugin(managementProvider, { dataDir: e.manager, businessUrl: e.origin,
        components: { getSnapshot: () => ({ contractVersion: 1, revision: 0, ready: false, components: [] }), subscribe: () => () => {} },
        dependencies: { call: async () => { throw new Error('Unexpected background operation') } },
      })
      page = await browser.newPage()
      page.setDefaultTimeout(10_000)
      await page.exposeFunction('upgradeProviderCall', async (body: unknown) => {
        try { return { ok: true, value: { result: await peers('agent-resources', body) } } }
        catch (error) { return { ok: false, value: { error: error instanceof Error ? error.message : String(error) } } }
      })
      await page.setContent('<main id="root"></main>')
      await page.addScriptTag({ content: built.outputFiles![0].text })
      return { page, peers }
    }
    const observedRead = async (peers: CallClientPlugin, terminal: 'ok' | 'error') => {
      const offset = records.length
      const result = await peers('agent-management', { action: 'resource.list' }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
      await telemetry.flush()
      const span = records.slice(offset).find(record => record.kind === 'span' && record.name === 'agent.management.call' && record.attributes?.action === 'resource.list')
      const operation = flow.operation({ name: 'agent.management.call', componentId: 'agent-management', terminal,
        operationId: () => span?.operationId, read: () => records,
        checkpoints: { library: { event: terminal === 'ok' ? 'operation.completed' : 'operation.failed', attributes: { action: 'resource.list' } } },
      })
      return { operation, result }
    }
    let running = await start()
    const blocked = running.page.locator('[data-legacy-library]')
    await blocked.getByText('本机资源库需要升级', { exact: true }).waitFor()
    const legacy = await observedRead(running.peers, 'error')
    await legacy.operation.checkpoint('library', async (assert: Assertions) => {
      assert.match(String(legacy.result.error), /旧格式/)
      await assertLocatorText(blocked.locator('pre'), join(e.manager, 'configuration-resources.json'))
      assert.equal(await running.page.getByRole('button', { name: /清空|重置/ }).count(), 0)
      assert.equal(await running.page.locator('article:visible').count(), 0)
      await blocked.getByRole('button', { name: '重新检查', exact: true }).click()
      await running.page.locator('[data-legacy-library]').waitFor()
      assert.equal(await readFile(join(e.manager, 'configuration-resources.json'), 'utf8'), e.raw)
      assert.deepEqual(await Promise.all(['acquired', 'published', 'applied'].map(name => readFile(join(e.data, name + '.json')))), oldReceipts)
    })
    await stop!(); stop = undefined
    const plan = await cli<UpgradeInspection>('--inspect', '--data-dir', e.data)
    let upgraded: UpgradeResult
    if (interrupted) {
      let failure: unknown
      try { await applyUpgrade(e.data, plan.planKey, { stopped: true, afterWrite: path => { if (path === join(e.data, 'configuration-resources.json')) throw new Error('injected interruption after v2 catalog') } }) }
      catch (error) { failure = error }
      const pending = await cli<UpgradeInspection>('--inspect', '--data-dir', e.data)
      running = await start()
      await running.page.locator('[data-legacy-library]').waitFor()
      const interruptedRead = await observedRead(running.peers, 'error')
      await interruptedRead.operation.checkpoint('library', async (assert: Assertions) => {
        assert.match(String(failure), /升级未全部完成/)
        assert.equal(pending.state, 'pending')
        assert.ok(pending.backupDir)
        assert.equal(JSON.parse(await readFile(join(e.data, 'configuration-resources.json'), 'utf8')).version, 2)
        assert.match(String(interruptedRead.result.error), /resource-upgrade-pending\.json/)
        await assertLocatorText(running.page.locator('[data-legacy-library] pre'), [join(e.data, 'resource-upgrade-pending.json'), pending.backupDir].join('\n'))
        assert.equal(await running.page.getByText('上次资源库升级尚未完成，请使用 teams-resource-upgrade Skill 继续升级或恢复备份。', { exact: true }).count(), 1)
        assert.equal(await running.page.locator('article:visible').count(), 0)
        assert.equal(await running.page.getByRole('button', { name: /清空|重置/ }).count(), 0)
      })
      await stop!(); stop = undefined
      upgraded = await cli<UpgradeResult>('--resume', pending.backupDir!, '--stopped')
    } else upgraded = await cli<UpgradeResult>('--apply', '--data-dir', e.data, '--plan-key', plan.planKey!, '--stopped')
    const transition = await cli<UpgradeInspection>('--inspect', '--data-dir', e.data)
    const intermediate = JSON.parse(await readFile(join(e.data, 'configuration-resources.json'), 'utf8'))
    const appliedAtV2 = await readFile(join(e.data, 'applied.json'))
    const completed = await cli<UpgradeResult>('--apply', '--data-dir', e.data, '--plan-key', transition.planKey!, '--stopped')
    const inspected = await cli<UpgradeInspection>('--inspect', '--data-dir', e.data)
    const final = JSON.parse(await readFile(join(e.data, 'configuration-resources.json'), 'utf8'))
    running = await start()
    const firstRead = await observedRead(running.peers, 'ok')
    await firstRead.operation.checkpoint('library', async (assert: Assertions) => {
      assert.equal(plan.stage, 'v1-v2'); assert.equal(transition.stage, 'v2-v3')
      assert.equal(intermediate.version, 2)
      assert.deepEqual(transition.files, [join(e.data, 'configuration-resources.json')])
      assert.deepEqual(await readFile(join(e.data, 'applied.json')), appliedAtV2)
      assert.equal(completed.state, 'upgraded'); assert.ok(completed.backupDir && completed.backupDir !== upgraded.backupDir)
      assert.deepEqual(final, { ...intermediate, version: 3 })
      assert.equal(firstRead.result.error, undefined)
    })
    await stop!(); stop = undefined
    running = await start()
    const sharedCard = running.page.locator('article').filter({ has: running.page.getByRole('heading', { name: 'shared-skill', exact: true }) })
    await sharedCard.locator('.arc-status').getByText('最新', { exact: true }).waitFor()
    const ready = await observedRead(running.peers, 'ok')
    await ready.operation.checkpoint('library', async (assert: Assertions) => {
      assert.equal(plan.state, 'upgrade'); assert.equal(plan.cards, 3); assert.equal(plan.applications, 3)
      assert.equal(upgraded.state, 'upgraded'); assert.ok(upgraded.backupDir)
      assert.equal(inspected.state, 'ready'); assert.equal(ready.result.error, undefined)
      assert.deepEqual(JSON.parse(await readFile(join(e.data, 'configuration-resources.json'), 'utf8')), final)
      assert.equal(await running.page.locator('[data-legacy-library]').count(), 0)
      assert.equal(await running.page.locator('article').count(), 3)
      assert.equal(await sharedCard.getByText('广场获取', { exact: true }).count(), 1)
      const mcpCard = running.page.locator('article').filter({ has: running.page.getByRole('heading', { name: 'private-mcp', exact: true }) })
      await assertLocatorText(mcpCard.locator('.arc-status'), '待同步')
      const local = await running.peers('agent-resources', { action: 'local.list' }) as LocalResourcePage
      assert.deepEqual(local.catalog.resources.map(card => card.id).sort(), e.old.resources.map(card => card.id).sort())
      assert.deepEqual(local.catalog.applications.map(({ appliedRevision: _revision, ...link }) => link), e.old.applications.map(({ appliedRevision: _revision, ...link }) => link))
      assert.equal(local.catalog.applications.find(link => link.resourceId === e.mcpId)!.appliedRevision, 'earlier-mcp-revision')
      assert.deepEqual(local.acquired.map(({ localRevision: _revision, ...record }) => record), e.acquired.map(({ localRevision: _revision, ...record }) => record))
      assert.deepEqual(await Promise.all(preservedPaths.map(path => readFile(path))), preservedBytes)
    })
  } finally {
    try { await stop?.() } finally {
      if (previousHome === undefined) delete process.env[homeKey]; else process.env[homeKey] = previousHome
      await browser.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
    }
  }
}
