// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'
export async function packTeamsAssistant(version: string, artifactFile: string): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  const define = { BUNDLE_VERSION: JSON.stringify(version), 'process.env.NODE_ENV': '"production"' }
  const outputs = await Promise.all([
    build({ ...clientPluginNodeBuildOptions, entryPoints: { business: `${directory}/index.ts` }, bundle: true, write: false, outdir: 'bundle', platform: 'node', format: 'esm', define }),
    build({ ...clientPluginBrowserBuildOptions, entryPoints: { ui: `${directory}/ui/index.tsx`, contract: `${directory}/../contract.ts` }, bundle: true, write: false, outdir: 'bundle', platform: 'browser', format: 'esm', define }),
  ])
  const artifact = { manifest, files: Object.fromEntries(outputs.flatMap(result => result.outputFiles.map(file => [basename(file.path), file.text]))) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
