// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowAssistantCliResolver } from '../assistant-contributions.js'
import { collaborationCommands } from './cli.js'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'
export async function packCollaborationWorkflow(version: string, artifactFile: string): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client
  manifest.version = version
  manifest.cliCommands = collaborationCommands
  manifest.cliScopeResolver = workflowAssistantCliResolver
  const guidance = await builtinSkillGuidance('teams-configuration')
  const result = await build({ ...clientPluginNodeBuildOptions, entryPoints: { business: `${directory}/index.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify(version), BUNDLE_ORCHESTRATION_GUIDANCE: JSON.stringify(guidance) }, banner: { js: "import { createRequire } from 'node:module'; import { fileURLToPath } from 'node:url'; import { dirname } from 'node:path'; const require = createRequire(import.meta.url); const __filename = fileURLToPath(import.meta.url); const __dirname = dirname(__filename);" } })
  const contract = await build({ ...clientPluginBrowserBuildOptions, entryPoints: { contract: `${directory}/../contract.ts`, ui: `${directory}/ui/index.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: JSON.stringify(version), 'process.env.NODE_ENV': '"production"' } })
  const assets = {}
  manifest.assets = Object.keys(assets)
  const artifact = { manifest, files: { ...Object.fromEntries([...result.outputFiles, ...contract.outputFiles].map(f => [basename(f.path), f.text])), ...assets } }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}

async function builtinSkillGuidance(name: string) {
  if (name !== 'teams-configuration') throw new Error('unknown official Skill requirement')
  return { componentId: `skill-${name}`, id: name }
}
