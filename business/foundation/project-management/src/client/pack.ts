// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { projectCliContributions } from './cli.js'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'
export async function packProjectManagement(version: string, artifactFile: string, options?: { uiMode: 'preview' }): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  if (options?.uiMode === 'preview') { manifest.uiApi = '7'; delete manifest.uiExtensions; manifest.contributions = manifest.contributions?.map(item => { const copy = { ...item }; delete copy.routeLifecycle; return copy }) }
  manifest.cliCommands = projectCliContributions
  const result = await build({ ...clientPluginNodeBuildOptions, entryPoints: { business: `${directory}/index.ts`, contract: `${directory}/../contract.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify(version) } })
  const files = Object.fromEntries(result.outputFiles.map(output => [basename(output.path), output.text]))
  const uiOptions: import('esbuild').BuildOptions = { ...clientPluginBrowserBuildOptions, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: JSON.stringify(version), 'process.env.NODE_ENV': '"production"' } }
  const ui = options?.uiMode === 'preview'
    ? await build({ ...uiOptions, entryPoints: { ui: `${directory}/ui/preview.ts` } })
    : await build({ ...uiOptions, entryPoints: { ui: `${directory}/ui/index.tsx` } })
  for (const output of ui.outputFiles!) files[basename(output.path)] = output.text
  const artifact = { manifest, files }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
