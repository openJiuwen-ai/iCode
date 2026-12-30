// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExtensionManifest } from '../../../shared/extension-contracts/extension-manifest.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { checkedExtensionManifest } from '../../../shared/extension-contracts/validation.js'

export async function packMiniApp(sourceDirectory: string, artifactPath: string): Promise<{ artifactPath: string, sha256: string }> {
  const manifest = checkedExtensionManifest(JSON.parse(await readFile(join(sourceDirectory, 'manifest.json'), 'utf8')), 'miniapp')
  const files: Record<string, string> = {}
  for (const entry of await readdir(sourceDirectory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name !== 'manifest.json') files[entry.name] = await readFile(join(sourceDirectory, entry.name), 'utf8')
  }
  const bytes = Buffer.from(JSON.stringify({ manifest: manifest satisfies ExtensionManifest, files }))
  const digest = sha256(bytes)
  await writeFile(artifactPath, bytes)
  return { artifactPath, sha256: digest }
}
