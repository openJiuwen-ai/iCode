// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { IsolatedPlugin } from '../../../../framework/shared/plugin-isolation/isolated-plugin.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { ChrysRuntime, chrysPlatform } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { assertIcodeMayStart } from '../../../domain/agent-adapter-icode/src/client/process-ownership.js'
import type { ChrysUpgradeOperation } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { buildSync } from 'esbuild'

import { waitFor } from '../../../../engineering/testing/async.js'

const execute = promisify(execFile)
const running = async (pid: number) => {
  try { return !(await execute('ps', ['-o', 'stat=', '-p', String(pid)])).stdout.trim().startsWith('Z') }
  catch (error) { if ((error as { code?: number }).code === 1) return false; throw error }
}

for (const phase of ['installing', 'restoring-previous'] as const) flowTest(`iCode Worker shutdown terminates the ${phase} process group and preserves uncertainty`, { category: 'business',  skip: process.platform === 'win32' }, async flow => {
  const root = await mkdtemp('/tmp/icode-chrys-worker-owned-')
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'chrys-worker-close-test', emit(record) { records.push(record) } })
  telemetry.provide(context)
  let plugin: IsolatedPlugin | undefined
  let pid: number | undefined
  const pidFile = join(root, 'installer-pid')
  const childFile = join(root, 'child-pid')
  const events = join(root, 'events')
  try {
    const runtimeModule = join(root, 'runtime.mjs')
    buildSync({ entryPoints: [resolve('business/domain/agent-adapter-icode/src/client/runtime.ts')], outfile: runtimeModule, bundle: true, platform: 'node', format: 'esm' })
    const packageDir = join(root, 'package')
    await mkdir(packageDir)
    const held = `echo $$ > '${pidFile}'; sleep 30 >/dev/null 2>&1 & echo $! > '${childFile}'; wait`
    const binary = join(root, 'chrys')
    const installer = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 2.0.0; exit 0; fi
if [ "$1" != "--help" ]; then exit 2; fi
if [ "$0" = '${binary}' ]; then echo published-startup >> '${events}'; exit 1; fi
echo installing >> '${events}'
${phase === 'installing' ? held : 'mkdir -p "$PYAPP_INSTALL_DIR_CHRYS"'}
`
    await writeFile(join(packageDir, 'chrys'), installer)
    await chmod(join(packageDir, 'chrys'), 0o755)
    const previous = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\nif [ "$1" = "--help" ]; then echo restoring-previous >> '${events}'; ${phase === 'restoring-previous' ? held : 'exit 0'}; fi\n`
    await writeFile(binary, previous)
    await chmod(binary, 0o755)
    const archive = join(root, 'package.tar.gz')
    await execute('tar', ['-czf', archive, '-C', packageDir, 'chrys'])
    const bytes = await readFile(archive)
    const metadata = { fileName: 'package.tar.gz', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
    const releases = [{ version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${chrysPlatform()}`, platform: chrysPlatform(), ...metadata, url: 'https://archive.example/artifact' }] }]
    const moduleFile = join(root, 'plugin.mjs')
    await writeFile(moduleFile, `import {copyFile} from 'node:fs/promises';import {ChrysRuntime} from ${JSON.stringify(pathToFileURL(runtimeModule).href)};
export const version='1.0.0';export default async ctx=>{const runtime=new ChrysRuntime({dataDir:${JSON.stringify(join(root, 'runtime'))},binaryPath:${JSON.stringify(binary)},activeProcesses:async()=>false,idlePollMs:1,trace:ctx.observe,gateway:{async download(_a,_b,destination){await copyFile(${JSON.stringify(archive)},destination);return ${JSON.stringify(metadata)}}}});await runtime.initialize();ctx.effect(()=>()=>runtime.stop());ctx.provide('probe',{version,health:()=>true,call:()=>runtime.start('2.0.0',${JSON.stringify({releases})})})}`)
    plugin = await IsolatedPlugin.start(context, { observation: createPluginIsolationObservation(context), journalDirectory: join(root, 'logs/worker-operations'), componentId: 'probe', version: '1.0.0', moduleUrl: pathToFileURL(moduleFile).href }, 5000, 30000)
    const activePlugin = plugin
    const upgrade = flow.operation({ name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', read: () => records,
      operationId: () => records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade')?.operationId,
      checkpoints: { interrupted: { event: 'operation.failed', attributes: { name: 'chrys.runtime.upgrade' } } } })
    await upgrade.checkpoint('interrupted', async (assert: Assertions) => {
    const operation = await activePlugin.invoke('call', [{}]) as ChrysUpgradeOperation
    await waitFor(async () => {
      try { return Number(await readFile(childFile, 'utf8')) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
    }, value => value > 0, 'installer and redirected descendant started')
    pid = Number(await readFile(pidFile, 'utf8'))
    const child = Number(await readFile(childFile, 'utf8'))
    const started = performance.now()
    await activePlugin.dispose()
    assert.ok(performance.now() - started < 5000, 'owned processes must finish before the Worker disposal deadline')
    await waitFor(() => running(pid!), value => !value, 'installer terminated')
    await waitFor(() => running(child), value => !value, 'redirected descendant terminated')
    const history = JSON.parse(await readFile(join(root, 'runtime/operations/upgrade.json'), 'utf8')).records as ChrysUpgradeOperation[]
    assert.equal(history[0].state, 'installing')
    assert.equal(history[0].failedStep, phase === 'installing' ? 'install' : 'restore')
    assert.ok(history[0].recoveryPath)
    assert.equal(await readFile(history[0].recoveryPath!, 'utf8'), previous)
    assert.equal(await readFile(binary, 'utf8'), phase === 'installing' ? previous : installer)
    const before = await readFile(events, 'utf8')
    assert.deepEqual(before.trim().split('\n'), phase === 'installing' ? ['installing'] : ['installing', 'published-startup', 'restoring-previous'])
    const restored = new ChrysRuntime({ dataDir: join(root, 'runtime'), binaryPath: binary, gateway: { async download() { throw new Error('must not replay') } } })
    try {
      await restored.initialize()
      const snapshot = await waitFor(() => restored.operationSnapshot(), value => !value.active, 'startup inspection settled')
      assert.equal(snapshot.operation!.id, operation.id)
      assert.equal(snapshot.operation!.state, 'installing')
      assert.equal(snapshot.operation!.failedStep, history[0].failedStep)
      assert.equal(snapshot.active, false)
      assert.equal(snapshot.actions.reconcile, true)
      assert.equal(snapshot.actions.abandon, true)
      await assert.rejects(assertIcodeMayStart(binary), /待核对/, 'a repair choice does not certify the interrupted installation')
      await assert.rejects(restored.start('2.0.0', { releases }), /awaiting confirmation/)
      assert.equal(await readFile(events, 'utf8'), before)
    } finally { await restored.stop() }
    })
  } finally {
    try { await plugin?.dispose() } finally {
      if (!pid) { try { pid = Number(await readFile(pidFile, 'utf8')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error } }
      if (pid) { try { process.kill(-pid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error } }
      await context.fiber.dispose()
      await telemetry.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  }
})
