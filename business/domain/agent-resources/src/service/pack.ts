// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const directory = dirname(fileURLToPath(import.meta.url))
const files = (outputs: Array<{ path: string; text: string }>) => Object.fromEntries(outputs.map(item => [basename(item.path), item.text]))

export async function packAgentResourcesService(version: string, artifactFile: string): Promise<void> {
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).service
  manifest.version = version
  const output = await build({
    entryPoints: {
      server: `${directory}/index.ts`,
      contract: `${directory}/../contract.ts`,
    },
    outdir: 'bundle',
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    mainFields: ['module', 'main'],
    target: 'node22',
    define: { BUNDLE_VERSION: JSON.stringify(version) },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  })
  await writeFile(artifactFile, JSON.stringify({ ...manifest, files: files(output.outputFiles) }))
}
