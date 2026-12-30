// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ownerCliContributions } from './cli.js'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'

const root = dirname(fileURLToPath(import.meta.url))
const packedFiles = (outputs: Array<{ path: string; text: string }>) => Object.fromEntries(outputs.map(output => [basename(output.path), output.text]))

export async function packWorkflowDesigner(version: string, artifactFile: string): Promise<BundleArtifact> {
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  manifest.cliCommands = ownerCliContributions
  const define = { BUNDLE_VERSION: JSON.stringify(version) , 'process.env.NODE_ENV': '"production"' }
  const [business, browser] = await Promise.all([
    build({
      ...clientPluginNodeBuildOptions,
      entryPoints: { business: `${root}/index.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', define,
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    }),
    build({ ...clientPluginBrowserBuildOptions, entryPoints: { ui: `${root}/ui/index.ts`, contract: `${root}/../contract.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser', define }),
  ])
  const artifact: BundleArtifact = { manifest, files: { ...packedFiles(business.outputFiles), ...packedFiles(browser.outputFiles) } }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
