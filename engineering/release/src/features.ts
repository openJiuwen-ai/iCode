// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureReleaseManifest } from '../contracts/releases.js'
import { sha256 } from './releases.js'

const id = /^[a-z0-9][a-z0-9-]{0,127}$/
const version = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

export function featurePayload(manifest: Omit<FeatureReleaseManifest, 'sha256' | 'signature'>): Buffer {
  return Buffer.from(JSON.stringify(manifest))
}

export function checkedFeatureRelease(value: unknown, _publicKey?: string): FeatureReleaseManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid feature release')
  const manifest = value as FeatureReleaseManifest
  const refs = [manifest.client, manifest.server]
  if (!id.test(manifest.featureId) || !version.test(manifest.version) || !version.test(manifest.contractVersion)
    || !manifest.publisher || !/^[a-f0-9]{64}$/.test(manifest.sha256)
    || !manifest.contract || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(manifest.contract.artifact) || !/^[a-f0-9]{64}$/.test(manifest.contract.sha256)
    || refs.some(ref => !ref || !id.test(ref.componentId) || !version.test(ref.version))
    || manifest.client.version !== manifest.version || manifest.server.version !== manifest.version
    || manifest.dependencies && (manifest.dependencies.length > 20 || manifest.dependencies.some(item => !id.test(item.featureId) || !version.test(item.version)))) {
    throw new Error('invalid feature release')
  }
  const { sha256: digest, signature: _signature, ...payload } = manifest
  if (sha256(featurePayload(payload)) !== digest) throw new Error('feature release sha256 mismatch')
  return manifest
}

export async function featureClosure(root: FeatureReleaseManifest, load: (featureId: string, version: string) => Promise<FeatureReleaseManifest>): Promise<FeatureReleaseManifest[]> {
  const result: FeatureReleaseManifest[] = []
  const visiting = new Set<string>()
  const versions = new Map<string, string>()
  const visit = async (manifest: FeatureReleaseManifest) => {
    const selected = versions.get(manifest.featureId)
    if (selected && selected !== manifest.version) throw new Error(`feature dependency conflict for ${manifest.featureId}`)
    if (selected) return
    const key = `${manifest.featureId}@${manifest.version}`
    if (visiting.has(key)) throw new Error(`feature dependency cycle at ${key}`)
    visiting.add(key)
    for (const dependency of manifest.dependencies ?? []) await visit(await load(dependency.featureId, dependency.version))
    visiting.delete(key)
    versions.set(manifest.featureId, manifest.version)
    result.push(manifest)
  }
  await visit(root)
  return result
}
