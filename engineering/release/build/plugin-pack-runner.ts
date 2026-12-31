// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import type { PackageBuildContext } from './context.js'
import { pluginSourceKind } from './plugin-source.js'

export async function packBuiltinPluginArtifact(
  context: PackageBuildContext,
  id: string,
  source: string,
  directory: string,
  action: () => Promise<unknown>,
): Promise<void> {
  if (!context.has(id)) return
  await mkdir(directory, { recursive: true })
  await action()
  const kind = await pluginSourceKind(`business/${source}/pack.ts`)
  let found = false
  for (const name of await readdir(directory)) {
    if (!name.endsWith('artifact.json')) continue
    const file = `${directory}/${name}`
    const artifact = JSON.parse(await readFile(file, 'utf8'))
    const manifest = artifact.manifest ?? artifact
    if ((artifact.manifest ? manifest.id : manifest.componentId) !== id) continue
    if (manifest.sourceKind !== undefined) throw new Error(`plugin ${id} must not set sourceKind`)
    manifest.sourceKind = kind
    await writeFile(file, JSON.stringify(artifact))
    found = true
  }
  if (!found) throw new Error(`plugin ${id} did not produce its artifact`)
}
