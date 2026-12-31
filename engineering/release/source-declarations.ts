// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface AuthoredRuntimeManifest {
  id?: string
  componentId?: string
  hostApi?: string
  dependencies?: unknown
}

export type PluginDeploymentMode = 'required' | 'optional'

export function pluginDeploymentMode(path: string, raw: unknown): PluginDeploymentMode {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`invalid source declaration: ${path}`)
  const source = raw as Record<string, unknown>
  if (!Object.hasOwn(source, 'deployment') || source.deployment === undefined) return 'required'
  if (source.deployment !== 'optional') throw new Error(`invalid plugin deployment mode: ${path}`)
  if (!/^business\/domain\/[^/]+\/manifest\.json$/.test(path)) throw new Error(`optional deployment is only supported for business domain plugins: ${path}`)
  return 'optional'
}

export function authoredRuntimeManifests(path: string, raw: unknown): AuthoredRuntimeManifest[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`invalid source declaration: ${path}`)
  const source = raw as Record<string, unknown>
  if (!/^business\/(?:domain|foundation)\/[^/]+\/manifest\.json$/.test(path)) return [source]
  if (source.id !== path.split('/')[2]) throw new Error(`plugin source identity does not match its directory: ${path}`)
  if (Object.keys(source).some(key => !['id', 'client', 'service', 'deployment'].includes(key))) throw new Error(`unknown plugin source field: ${path}`)
  pluginDeploymentMode(path, raw)
  const manifests: AuthoredRuntimeManifest[] = []
  for (const role of ['client', 'service'] as const) {
    if (!Object.hasOwn(source, role)) continue
    const descriptor = source[role]
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) throw new Error(`invalid ${role} source declaration: ${path}`)
    const manifest = descriptor as AuthoredRuntimeManifest
    if (typeof (role === 'client' ? manifest.id : manifest.componentId) !== 'string') throw new Error(`missing ${role} artifact identity: ${path}`)
    manifests.push(manifest)
  }
  if (!manifests.length) throw new Error(`plugin source must declare client or service: ${path}`)
  return manifests
}
