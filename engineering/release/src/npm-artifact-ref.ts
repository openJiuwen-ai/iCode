// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { valid } from 'semver'
import type { NpmArtifactRef } from '../contracts/artifacts.js'

export function checkedNpmRegistry(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('invalid explicit npm registry')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function checkedNpmArtifactIdentity(name: string, version: string): void {
  if (typeof name !== 'string' || !/^@icode-teams\/(component|installation)-[a-z0-9][a-z0-9-]{0,127}$/.test(name)
    || typeof version !== 'string' || valid(version) !== version || version.includes('+')) throw new Error('invalid frozen npm artifact reference')
}

export function checkedNpmArtifactRef(reference: NpmArtifactRef, registry = checkedNpmRegistry(reference.registry)): void {
  if (!reference || checkedNpmRegistry(reference.registry) !== registry || typeof reference.integrity !== 'string'
    || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(reference.integrity) || typeof reference.tarball !== 'string') throw new Error('invalid frozen npm artifact reference')
  checkedNpmArtifactIdentity(reference.name, reference.version)
  const identity = `${reference.name}@${reference.version}`
  if (reference.releaseFormat !== undefined && reference.releaseFormat !== 2) throw new Error(`unsupported frozen release format: ${identity}`)
  const component = reference.name.startsWith('@icode-teams/component-')
  if (reference.releaseFormat === 2 && component && !reference.description) throw new Error(`frozen component reference requires release.json proof: ${identity}`)
  if (reference.description !== undefined && (reference.releaseFormat !== 2 || !component
    || !reference.description || !/^[a-f0-9]{64}$/.test(reference.description.sha256)
    || !Number.isSafeInteger(reference.description.size) || reference.description.size < 1)) {
    throw new Error(`invalid frozen release.json proof: ${identity}`)
  }
  const base = new URL(registry), tarball = new URL(reference.tarball)
  if (tarball.origin !== base.origin || !tarball.pathname.startsWith(base.pathname) || tarball.username || tarball.password || tarball.hash || tarball.search) throw new Error('npm tarball must belong to the explicit registry')
}
