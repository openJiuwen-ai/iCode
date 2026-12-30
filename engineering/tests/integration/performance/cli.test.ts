// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { buildNodeArtifact } from '../../../release/build/node-artifact.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { clientProbe, jsonCall, sourceUiHostCapabilities } from '../../../testing/platform-performance/probes.js'
import { measure, timed, distribution } from '../../../testing/platform-performance/metrics.js'

caseTest('P14 P15 CLI cold start and Hook delivery idle busy offline baseline', {
  category: 'harness', reason: 'Actual CLI child and real Core/packed Hook receiver exercise transport without business implementation.', timeout: 180_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-performance-cli-'))
  const core = await startCore({ sourceUiHostCapabilities, port: 0, credential: 'performance-local', dataDir: join(root, 'core'),
    initialBundles: [await clientProbe(join(root, 'hook'), 'hook-management'), await clientProbe(join(root, 'probe'))] })
  const url = `http://127.0.0.1:${core.port}`
  const worker = (await build({ entryPoints: ['framework/shared/plugin-isolation/plugin-worker.ts'], bundle: true, platform: 'node', format: 'cjs', target: 'node22', write: false, minify: true, keepNames: true })).outputFiles[0]!.text
  await buildNodeArtifact({ 'cli/index': 'framework/client/cli/src/index.ts' }, root, '2.0.0', { __ICODE_PLUGIN_WORKER_SOURCE__: JSON.stringify(worker) })
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  const run = (args: string[]) => promisify(execFile)(process.execPath, [join(root, 'cli/index.js'), ...args], {
    env: { ...process.env, ICODE_CORE_URL: url, ICODE_LOCAL_CREDENTIAL: 'performance-local' }, timeout: 15_000, maxBuffer: 1024 * 1024,
  })
  const deliver = ['hooks', 'deliver', '--registration', 'teams.performance.probe', '--event', 'probe', '--auth', 'performance-hook', '--deadline-ms', '1000', '--json']
  try {
    await measure('P15-cold-cli', async () => {
      const times: number[] = []
      for (let index = 0; index < 12; index++) await timed(times, async () => { const r = await run(['--help']); assert.ok(r.stdout.length) })
      return { latencyMs: distribution(times), entry: 'production buildNodeArtifact CLI bundle; fresh Node process per sample' }
    })
    await measure('P15-plugin-command', async () => {
      const times: number[] = []
      for (let index = 0; index < 12; index++) await timed(times, async () => {
        const result = JSON.parse((await run(['business', 'performance', 'echo', '--sequence', String(index), '--json'])).stdout)
        assert.equal(result.status, 'ok'); assert.equal(result.value.sequence, index)
      })
      return { latencyMs: distribution(times), entry: 'bundled CLI→Core→packed Worker' }
    })
    for (const state of ['idle', 'busy', 'offline'] as const) {
      if (state === 'offline') await core.close()
      await measure(`P14-hook-${state}`, async () => {
        const times: number[] = []
        for (let index = 0; index < 10; index++) {
          const busy = state === 'busy' ? Promise.all(Array.from({ length: 8 }, () => jsonCall(url, '/api/bundles/performance-client/call', { action: 'sleep', ms: 1500 }, 'performance-local'))) : Promise.resolve()
          await timed(times, async () => {
            if (state === 'offline') await assert.rejects(run(deliver), (error: any) => error.code === 2 && /did not complete/.test(error.stderr))
            else assert.equal(JSON.parse((await run(deliver)).stdout).status, 'delivered')
          })
          await busy
        }
        return { state, latencyMs: distribution(times), busyCalls: state === 'busy' ? 8 : 0 }
      })
    }
  } finally { await core.close(); await rm(root, { recursive: true, force: true }) }
})
