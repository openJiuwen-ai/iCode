// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { IsolatedPlugin } from '../../../../framework/shared/plugin-isolation/isolated-plugin.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { releaseGuidancePackDefines } from '../../../domain/team-collaboration/src/service/releases/pack.js'
import { checkedReleaseGuidance } from '../../../domain/team-collaboration/src/service/releases/guidance.js'
import type { ReleaseGuidance } from '../../../domain/team-collaboration/src/shared/releases/contract.js'

export async function loadPackedReleaseGuidance(version: string): Promise<ReleaseGuidance> {
  const root = await mkdtemp(join(tmpdir(), 'teams-release-guidance-'))
  const carrier = observedTestContext('release-guidance-artifact')
  let worker: IsolatedPlugin | undefined
  try {
    const module = fileURLToPath(new URL('../../../domain/team-collaboration/src/service/releases/guidance.ts', import.meta.url))
    const result = await build({ stdin: { contents: `import {packedReleaseGuidance} from ${JSON.stringify(module)};
export const version=${JSON.stringify(version)};
export default ctx=>ctx.provide('release-guidance-probe',{version,health:()=>true,call:()=>packedReleaseGuidance()});`,
      resolveDir: root }, bundle: true, write: false, platform: 'node', format: 'esm', define: await releaseGuidancePackDefines(version) })
    const entry = join(root, 'business.mjs')
    await writeFile(entry, result.outputFiles[0].text)
    worker = await IsolatedPlugin.start(carrier.context, { componentId: 'release-guidance-probe', version, moduleUrl: pathToFileURL(entry).href,
      hostApi: 'server-v2', journalDirectory: join(root, 'journal'), observation: createPluginIsolationObservation(carrier.context) }, 5_000, 10_000)
    return checkedReleaseGuidance(await worker.invoke('call', [{ action: 'guidance.get' }]))
  } finally {
    try { await worker?.dispose() }
    finally {
      try { await carrier.context.fiber.dispose() }
      finally { await rm(root, { recursive: true, force: true }) }
    }
  }
}
