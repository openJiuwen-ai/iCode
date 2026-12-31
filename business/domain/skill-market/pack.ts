// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'

const root = dirname(fileURLToPath(import.meta.url))
const files = (outputs: Array<{ path: string; text: string }>) => Object.fromEntries(outputs.map(item => [basename(item.path), item.text]))
export async function packSkillMarket(version: string, artifactFile: string): Promise<BundleArtifact> {
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  const define = { BUNDLE_VERSION: JSON.stringify(version) , 'process.env.NODE_ENV': '"production"' }
  const business = await build({ ...clientPluginNodeBuildOptions, entryPoints: { business: `${root}/src/client/index.ts` }, outdir: 'bundle', bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22', define, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
  const contract = await build({ ...clientPluginBrowserBuildOptions, entryPoints: { contract: `${root}/src/contract.ts` }, outdir: 'bundle', bundle: true, write: false, platform: 'browser', format: 'esm', define })
  const artifact = { manifest, files: files([...business.outputFiles, ...contract.outputFiles]) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
