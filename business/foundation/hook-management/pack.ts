// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ownerCliContributions } from './src/client/cli.js'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'

const root = dirname(fileURLToPath(import.meta.url))
export async function packHookManagement(version: string, artifactFile: string): Promise<BundleArtifact> {
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  manifest.cliCommands = ownerCliContributions
  const node = await build({
    ...clientPluginNodeBuildOptions,
    entryPoints: { business: `${root}/src/client/index.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
    define: { BUNDLE_VERSION: JSON.stringify(version) },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  })
  const browser = await build({
    ...clientPluginBrowserBuildOptions,
    entryPoints: { ui: `${root}/src/client/ui/index.ts`, contract: `${root}/src/contract.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser',
    define: { BUNDLE_VERSION: JSON.stringify(version) , 'process.env.NODE_ENV': '"production"' },
  })
  const artifact = { manifest, files: Object.fromEntries([...node.outputFiles, ...browser.outputFiles].map(file => [basename(file.path), file.text])) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
