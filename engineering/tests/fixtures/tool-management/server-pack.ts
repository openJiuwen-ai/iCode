// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

export type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'

export async function packSampleServerBundle(version: string, artifactFile: string, failHealth = false): Promise<void> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('./server-manifest.json', import.meta.url), 'utf8'))
  manifest.version = version
  const result = await build({
    entryPoints: { server: `${directory}/server.ts`, contract: `${directory}/contract.ts` }, outdir: 'bundle', bundle: true, write: false,
    format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify(version), FAIL_HEALTH: String(failHealth) },
  })
  await writeFile(artifactFile, JSON.stringify({
    ...manifest,
    files: Object.fromEntries(result.outputFiles.map(output => [basename(output.path), output.text])),
  }))
}
