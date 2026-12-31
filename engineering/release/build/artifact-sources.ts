// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseComponentIds } from '../src/release-request.js'

export async function builtArtifactSources(root = 'dist'): Promise<Record<string, string>> {
  const sources: Record<string, string> = {}
  const directories = await readdir(root, { withFileTypes: true })
  for (const directory of directories.filter(entry => entry.isDirectory() && ['components', 'plugins', 'server-plugins', 'skills'].includes(entry.name))) {
    const parent = join(root, directory.name)
    for (const component of await readdir(parent, { withFileTypes: true })) {
      if (!component.isDirectory()) continue
      const path = join(parent, component.name)
      for (const file of (await readdir(path)).filter(name => ['artifact.json', 'server-artifact.json'].includes(name))) {
        const source = join(path, file)
        const artifact = JSON.parse(await readFile(source, 'utf8'))
        const componentId = artifact.manifest ? artifact.manifest.id : artifact.componentId
        if (typeof componentId !== 'string' || !releaseComponentIds.includes(componentId)) throw new Error(`unregistered built release component: ${source}`)
        if (sources[componentId]) throw new Error(`duplicate built release component: ${componentId}`)
        sources[componentId] = componentId === 'control-cli' ? join(root, 'control-cli/index.js') : source
      }
    }
  }
  return sources
}
