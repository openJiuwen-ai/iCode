// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'

export type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'

export async function packSampleBundle(version: string, artifactFile: string, failHealth = false, endToEnd = false, handoff: 'none' | 'ok' | 'fail-export' | 'fail-import' = 'none'): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(endToEnd ? new URL('./end-to-end-manifest.json', import.meta.url) : new URL('./manifest.json', import.meta.url), 'utf8')) as BundleArtifact['manifest']
  manifest.version = version
  const result = await build({
    entryPoints: {
      business: `${directory}/business.ts`,
      ui: `${directory}/ui.ts`,
      contract: `${directory}/contract.ts`,
    },
    outdir: 'bundle',
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    define: { BUNDLE_VERSION: JSON.stringify(version), FAIL_HEALTH: String(failHealth), END_TO_END: String(endToEnd), HANDOFF: JSON.stringify(handoff) },
  })
  const files = Object.fromEntries(result.outputFiles.map(output => [basename(output.path), output.text]))
  const artifact = { manifest, files }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
