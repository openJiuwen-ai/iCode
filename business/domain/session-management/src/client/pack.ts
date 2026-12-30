// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'
import { sessionManagementCliContributions } from './cli.js'

export type { BundleArtifact } from '@icode-teams/plugin-sdk/host'

export async function packSessionManagement(version: string, artifactFile: string): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  manifest.cliCommands = sessionManagementCliContributions
  const define = {
    BUNDLE_VERSION: JSON.stringify(version),
    'process.env.NODE_ENV': '"production"',
  }
  const [node, browser] = await Promise.all([
    build({
      ...clientPluginNodeBuildOptions,
      entryPoints: { business: `${directory}/index.ts`, contract: `${directory}/../contract.ts` },
      outdir: 'bundle',
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      mainFields: ['module', 'main'],
      define,
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    }),
    build({
      ...clientPluginBrowserBuildOptions,
      entryPoints: { ui: `${directory}/ui/index.ts` },
      outdir: 'bundle',
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      define,
    }),
  ])
  const files = Object.fromEntries([...node.outputFiles, ...browser.outputFiles].map(output => [basename(output.path), output.text]))
  const artifact = { manifest, files }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
