// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseControlAssetManifest, type ControlAsset, type ControlAssets } from '../../engineering/release/contracts/ui-assets.js'
import { controlAssetDigest } from '../../engineering/release/src/ui-assets.js'

export function createControlAssets(manifestValue: unknown, files: ReadonlyMap<string, Uint8Array>): ControlAssets {
  const manifest = parseControlAssetManifest(manifestValue)
  const entries = new Map<string, ControlAsset>()
  for (const asset of manifest.assets) {
    const body = files.get(asset.file)
    if (!body) throw new Error(`missing Control UI asset: ${asset.file}`)
    if (controlAssetDigest(body) !== asset.sha256) throw new Error(`Control UI asset digest mismatch: ${asset.file}`)
    entries.set(asset.path, { body: Uint8Array.from(body), contentType: asset.contentType })
  }
  return { revision: manifest.revision, get: pathname => entries.get(pathname) }
}

export async function loadControlAssets(root: string): Promise<ControlAssets> {
  let manifestText: string
  try {
    manifestText = await readFile(join(root, 'manifest.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Control UI assets are missing at ${root}`)
    throw error
  }
  const parsed = parseControlAssetManifest(JSON.parse(manifestText) as unknown)
  const files = new Map<string, Uint8Array>()
  for (const asset of parsed.assets) files.set(asset.file, await readFile(join(root, asset.file)))
  return createControlAssets(parsed, files)
}
