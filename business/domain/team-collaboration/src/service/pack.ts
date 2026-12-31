// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { builtinSkillGuidance, releaseGuidancePackDefines } from './releases/pack.js'

export async function packTeamCollaborationService(version: string, artifactFile: string) {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).service
  manifest.version = version
  const result = await build({
    entryPoints: { server: `${directory}/index.ts`, contract: `${directory}/../contract.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node',
    external: ['pg-native'],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    define: { ...await releaseGuidancePackDefines(version), BUNDLE_VERSION: JSON.stringify(version), TASK_DELIVERY_GUIDANCE: JSON.stringify(await builtinSkillGuidance('teams-collaboration')) },
  })
  const artifact = { ...manifest, files: Object.fromEntries(result.outputFiles.map(output => [basename(output.path), output.text])) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
