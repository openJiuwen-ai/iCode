// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import type { ReleaseGuidance, ReleaseControlTool } from '../../shared/releases/contract.js'

export async function buildReleaseGuidance(version: string): Promise<ReleaseGuidance> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(version)) throw new Error('invalid release guidance artifact version')
  const reference = await builtinSkillGuidance('teams-collaboration')
  const controlTool = await buildReleaseControlTool(version)
  return { controlTool, ...reference, id: 'teams-collaboration',
    delivery: 'business-guidance', nativeSkill: { discovery: 'unverified', reading: 'unverified', adoption: 'unverified' } }
}
export async function releaseGuidancePackDefines(version: string): Promise<Record<string, string>> {
  return { RELEASE_TRACKING_GUIDANCE_BUNDLE: JSON.stringify(await buildReleaseGuidance(version)) }
}

export async function buildReleaseControlTool(version: string): Promise<ReleaseControlTool> {
  const preparerEntry = fileURLToPath(new URL('../../../../../../engineering/release/install-control-cli.mjs', import.meta.url))
  const preparer = await readFile(preparerEntry, 'utf8')
  const directory = dirname(fileURLToPath(import.meta.url))
  const prepared = await build({ entryPoints: [`${directory}/../../../../../../engineering/release/install-control-cli.mjs`], bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
  const result = await build({ entryPoints: [`${directory}/../../client/releases/control-tool-entry.ts`],
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
    define: { RELEASE_CONTROL_PREPARER_SOURCE: JSON.stringify(prepared.outputFiles[0].text) } })
  const source = result.outputFiles[0].text
  if (!source.trim() || Buffer.byteLength(source) > 128 * 1024) throw new Error('release Control tool is empty or exceeds 128 KiB')
  return { id: 'release-control-upgrades', version, format: 'node-esm', source, sha256: createHash('sha256').update(source).digest('hex'),
    preparer: { id: 'icode-teams-control', sha256: createHash('sha256').update(preparer).digest('hex') } }
}

export async function builtinSkillGuidance(name: string) {
  if (name !== 'teams-collaboration') throw new Error('unknown official Skill requirement')
  return { componentId: `skill-${name}`, id: name }
}
