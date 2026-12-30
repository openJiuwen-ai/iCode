// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { ServerArtifact } from '../../../../../operations/applications/deployment/contracts/server-artifact.js'

export async function packPlatformServiceFixture(version: string, artifactFile: string): Promise<ServerArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'))
  const result = await build({ entryPoints: { server: `${directory}/server.ts`, contract: `${directory}/contract.ts` },
    outdir: 'platform-service-fixture', bundle: true, write: false, format: 'esm', platform: 'node',
    define: { FIXTURE_VERSION: JSON.stringify(version) } })
  const artifact = { ...manifest, version, files: Object.fromEntries(result.outputFiles.map(file => [basename(file.path), file.text])) }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
