// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
export async function packEnterpriseConnectionsService(version: string, artifactFile: string) {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).service
  manifest.version = version
  const result = await build({ entryPoints: { server: `${directory}/index.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', define: { BUNDLE_VERSION: JSON.stringify(version) }, banner: { js: "import { createRequire } from 'node:module'; import { fileURLToPath } from 'node:url'; import { dirname } from 'node:path'; const require = createRequire(import.meta.url); const __filename = fileURLToPath(import.meta.url); const __dirname = dirname(__filename);" } })
  const contract = await build({ entryPoints: { contract: `${directory}/../contract.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser' })
  const artifact = { ...manifest, files: Object.fromEntries([...result.outputFiles, ...contract.outputFiles].map(f => [basename(f.path), f.text])) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
