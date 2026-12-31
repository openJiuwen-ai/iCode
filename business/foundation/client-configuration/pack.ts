// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientConfigCliContributions } from './src/client/cli.js'
import { clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'

export async function packClientConfiguration(version: string, artifactFile: string): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  manifest.cliCommands = clientConfigCliContributions
  const result = await build({
    ...clientPluginNodeBuildOptions,
    entryPoints: { business: `${directory}/src/client/index.ts`, ui: `${directory}/src/client/ui/index.ts`, contract: `${directory}/src/contract.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node',
    define: { BUNDLE_VERSION: JSON.stringify(version) },
  })
  const files = Object.fromEntries(result.outputFiles.map(output => [basename(output.path), output.text]))
  const artifact = { manifest, files }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
