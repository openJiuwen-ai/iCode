// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '../../../../shared/plugin-contracts/declarations.js'

export async function packPlatformUpdateFixture(version: string, artifactFile: string): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8')) as BundleArtifact['manifest']
  const result = await build({ entryPoints: { business: `${directory}/business.ts`, ui: `${directory}/ui.ts`, contract: `${directory}/contract.ts` },
    outdir: 'platform-update-fixture', bundle: true, write: false, format: 'esm', platform: 'node',
    define: { FIXTURE_VERSION: JSON.stringify(version) } })
  const artifact = { manifest: { ...manifest, version }, files: Object.fromEntries(result.outputFiles.map(file => [basename(file.path), file.text])) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
