// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { NpmArtifactRef } from '../contracts/artifacts.js'
import type { ProductionConfirmation } from '../contracts/production-confirmation.js'

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0
export function productionConfirmationId(value: Omit<ProductionConfirmation, 'id'>): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function checkedProductionArchive(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    || url.username || url.password || url.search || url.hash || !/\/[a-f0-9]{64}\/confirmation\.json$/.test(url.pathname)) throw new Error('an immutable production confirmation HTTPS URL is required')
  return url.href
}

export function checkedProductionConfirmation(value: unknown): ProductionConfirmation {
  const c = value as ProductionConfirmation
  if (!c || Object.keys(c).sort().join() !== 'catalog,confirmedAt,confirmedBy,id,main,schemaVersion' || c.schemaVersion !== 1 || !digest(c.id)
    || !c.main || Object.keys(c.main).sort().join() !== 'attempt,deploymentId,runId,selectionId' || !positive(c.main.runId) || !positive(c.main.attempt)
    || !digest(c.main.selectionId) || !digest(c.main.deploymentId) || !/^[1-9]\d*$/.test(c.confirmedBy)
    || !Number.isFinite(Date.parse(c.confirmedAt)) || !c.catalog || c.catalog.schemaVersion !== 2 || !digest(c.catalog.revision)
    || c.catalog.selectedRelease || c.catalog.productionConfirmation || c.catalog.environmentReleases
    || !c.catalog.releases || !c.catalog.platform || !c.catalog.bootstrap || !c.catalog.combinations) throw new Error('invalid production confirmation')
  const { id, ...body } = c
  if (productionConfirmationId(body) !== id) throw new Error('production confirmation digest differs')
  for (const [componentId, versions] of Object.entries(c.catalog.releases)) {
    const entries = Object.entries(versions)
    if (entries.length !== 1) throw new Error('production confirmation must fix one version per component')
    const [version, raw] = entries[0], release = raw as { componentId?: string; version?: string }
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || release.componentId !== componentId || release.version !== version) throw new Error('production confirmation requires exact stable component identities')
  }
  if (!Object.keys(c.catalog.releases).length || Object.keys(c.catalog.bootstrap).length !== 1) throw new Error('production confirmation requires a complete installation baseline')
  return c
}

export async function readProductionConfirmation(urlValue: string): Promise<ProductionConfirmation> {
  const url = checkedProductionArchive(urlValue)
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`production confirmation download failed (${response.status})`)
  const maximum = 4 * 1024 * 1024
  if (Number(response.headers.get('content-length') ?? 0) > maximum) throw new Error('production confirmation exceeds size limit')
  let size = 0; const chunks: Uint8Array[] = []
  for await (const bytes of response.body! as unknown as AsyncIterable<Uint8Array>) {
    size += bytes.byteLength
    if (size > maximum) throw new Error('production confirmation exceeds size limit')
    chunks.push(bytes)
  }
  const result = checkedProductionConfirmation(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  if (!new URL(url).pathname.endsWith(`/${result.id}/confirmation.json`)) throw new Error('production confirmation URL identity differs')
  return result
}

export function productionPackageKey(reference: NpmArtifactRef): string {
  return createHash('sha256').update(JSON.stringify([reference.registry, reference.name, reference.version, reference.integrity,
    reference.tarball, reference.releaseFormat, reference.description?.sha256, reference.description?.size])).digest('hex')
}
export function productionPackageUrl(archive: string, reference: NpmArtifactRef): string {
  return new URL(`../../packages/${productionPackageKey(reference)}.tgz`, checkedProductionArchive(archive)).href
}
