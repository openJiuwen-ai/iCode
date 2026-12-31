// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { projectWorkCliContributions } from './project-work-cli.js'
import { syncWorkCliContributions } from './sync-work-cli.js'
import { taskKernelCliContributions } from './task-kernel-cli.js'
import { taskConfigurationCli } from './task-configuration-cli.js'
import { taskMaterialCli } from './task-materials.js'
import { taskExtensionCli } from './task-extension-cli.js'
import { taskSourceCli } from './task-sources.js'
import { taskAssistantCliResolver } from '../assistant-contributions.js'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { releaseCliContributions } from './releases/cli.js'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'

export async function packTeamCollaboration(version: string, artifactFile: string, options?: { uiMode: 'preview' }): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  if (options?.uiMode === 'preview') { manifest.uiApi = '7'; delete manifest.uiExtensions; manifest.contributions = manifest.contributions?.map(({ routeLifecycle: _retained, ...item }) => item) }
  manifest.cliCommands = [...taskKernelCliContributions, ...taskConfigurationCli, ...taskMaterialCli, ...taskSourceCli, ...taskExtensionCli, ...releaseCliContributions, ...projectWorkCliContributions, ...syncWorkCliContributions]
  manifest.cliScopeResolver = taskAssistantCliResolver
  const define = { BUNDLE_VERSION: JSON.stringify(version), 'process.env.NODE_ENV': '"production"' }
  const business = await build({
    ...clientPluginNodeBuildOptions,
    entryPoints: { business: `${directory}/index.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', define,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  })
  const browserOptions: import('esbuild').BuildOptions = { ...clientPluginBrowserBuildOptions, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser', define }
  const browser = options?.uiMode === 'preview'
    ? await build({ ...browserOptions, entryPoints: { ui: `${directory}/ui/preview.ts`, contract: `${directory}/../contract.ts` } })
    : await build({ ...browserOptions, entryPoints: { ui: `${directory}/ui/index.ts`, contract: `${directory}/../contract.ts` } })
  const files = Object.fromEntries([...business.outputFiles, ...browser.outputFiles!].map(output => [basename(output.path), output.text]))
  const artifact = { manifest, files }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
