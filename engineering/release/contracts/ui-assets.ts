// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ControlAssetManifestEntry {
  path: string
  file: string
  sha256: string
  contentType: string
}

export interface ControlAssetManifest {
  schemaVersion: 1
  revision: string
  assets: ControlAssetManifestEntry[]
}

export interface ControlAsset {
  body: Uint8Array
  contentType: string
}

export interface ControlAssets {
  revision: string
  get(pathname: string): ControlAsset | undefined
}

const digest = /^[a-f0-9]{64}$/
const filename = /^[a-z0-9][a-z0-9.-]*$/
const requiredAssets = ['app.js', 'style.css', 'theme.js', 'shell.js'] as const
const contentTypeFor = (file: string) => file.endsWith('.js') ? 'text/javascript; charset=utf-8'
  : file.endsWith('.css') ? 'text/css; charset=utf-8' : undefined

export function parseControlAssetManifest(value: unknown): ControlAssetManifest {
  if (!value || typeof value !== 'object') throw new Error('invalid Control UI asset manifest')
  const manifest = value as Record<string, unknown>
  if (manifest.schemaVersion !== 1 || typeof manifest.revision !== 'string' || !digest.test(manifest.revision)) {
    throw new Error('invalid Control UI asset manifest revision')
  }
  if (!Array.isArray(manifest.assets)) throw new Error('Control UI asset manifest must contain app.js, style.css, theme.js and shell.js')
  const seen = new Set<string>()
  const assets = manifest.assets.map(entry => {
    if (!entry || typeof entry !== 'object') throw new Error('invalid Control UI asset entry')
    const asset = entry as Record<string, unknown>
    if (typeof asset.file !== 'string' || !filename.test(asset.file) || asset.file.includes('..')) throw new Error('invalid Control UI asset file')
    if (typeof asset.path !== 'string' || asset.path !== `/ui/${manifest.revision}/${asset.file}`) throw new Error('invalid Control UI asset path')
    if (typeof asset.sha256 !== 'string' || !digest.test(asset.sha256)) throw new Error('invalid Control UI asset digest')
    if (typeof asset.contentType !== 'string' || asset.contentType !== contentTypeFor(asset.file)) throw new Error('invalid Control UI asset content type')
    if (seen.has(asset.file)) throw new Error('duplicate Control UI asset file')
    seen.add(asset.file)
    return { path: asset.path, file: asset.file, sha256: asset.sha256, contentType: asset.contentType }
  })
  for (const file of requiredAssets) if (!seen.has(file)) throw new Error(`Control UI asset manifest must contain ${file}`)
  if (assets.length !== requiredAssets.length) throw new Error('Control UI asset manifest must contain exactly app.js, style.css, theme.js and shell.js')
  return { schemaVersion: 1, revision: manifest.revision, assets }
}
