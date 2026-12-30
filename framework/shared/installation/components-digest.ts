// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { ProductInstallation } from '../../../engineering/release/contracts/product-release.js'
import type { ComponentInstallation, ComponentState } from '../component-contracts/component-state.js'

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) sorted[key] = canonicalize(entry)
    }
    return sorted
  }
  return value
}

function canonicalComponent(item: ComponentState): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    id: item.id,
    type: item.type,
    version: item.version,
    health: item.health,
  }
  if (item.dependencies !== undefined) {
    projected.dependencies = item.dependencies.map(({ componentId, range, host, actions, initializationActions, optional }) => ({
      componentId,
      range,
      ...(host === undefined ? {} : { host }),
      ...(actions === undefined ? {} : { actions }),
      ...(initializationActions === undefined ? {} : { initializationActions }),
      ...(optional === undefined ? {} : { optional }),
    }))
  }
  if (item.desiredVersion !== undefined) projected.desiredVersion = item.desiredVersion
  if (item.lastError !== undefined) projected.lastError = item.lastError
  if (item.extensionType !== undefined) projected.extensionType = item.extensionType
  if (item.publisher !== undefined) projected.publisher = item.publisher
  if (item.source !== undefined) projected.source = item.source
  if (item.permissions !== undefined) projected.permissions = item.permissions
  if (item.enabled !== undefined) projected.enabled = item.enabled
  if (item.installation !== undefined) projected.installation = item.installation
  return projected
}

export function componentsDigest(items: readonly ComponentState[]): string {
  const ordered = [...items]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(canonicalComponent)
  return createHash('sha256').update(JSON.stringify(canonicalize(ordered))).digest('hex')
}

export function productInstallationDigest(installation: ProductInstallation): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(installation))).digest('hex')
}

export function serviceInstallationsDigest(
  installations: Readonly<Record<string, ComponentInstallation | null>>,
): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(installations))).digest('hex')
}
