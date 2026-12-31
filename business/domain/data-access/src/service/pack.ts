// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

export async function packDataAccessServer(version: string, artifactFile: string): Promise<void> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).service
  manifest.version = version
  const result = await build({
    entryPoints: { server: `${directory}/index.ts`, contract: `${directory}/../contract.ts` }, outdir: 'bundle', bundle: true, write: false,
    format: 'esm', platform: 'node',
    define: { BUNDLE_VERSION: JSON.stringify(version) },
  })
  await writeFile(artifactFile, JSON.stringify({
    ...manifest,
    files: Object.fromEntries(result.outputFiles.map(output => [basename(output.path), output.text])),
  }))
}
