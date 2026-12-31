// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = dirname(fileURLToPath(import.meta.url))
const packedFiles = (outputs: Array<{ path: string; text: string }>) => Object.fromEntries(outputs.map(output => [basename(output.path), output.text]))

export async function packChrysReleaseCatalog(version: string, artifactFile: string): Promise<void> {
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).service
  manifest.version = version
  const result = await build({
    entryPoints: { server: `${root}/chrys-release-catalog/server.ts`, contract: `${root}/../shared/chrys.ts` }, outdir: 'bundle', bundle: true, write: false,
    format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify(version) },
  })
  await writeFile(artifactFile, JSON.stringify({
    ...manifest, files: packedFiles(result.outputFiles),
  }))
}
