// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { NpmArtifactRegistry, NpmArtifactRef } from '../release/src/npm-artifacts.js'
import type { CatalogSelection, NpmCatalogRevision } from '../release/src/npm-release-catalog.js'
import { pinnedCommit } from '../tests/support/release/release-input.js'

export async function candidateReleaseApi() {
  const directory = process.env.ICODE_ACCEPTANCE_PRODUCT_SOURCE
  if (!directory) throw new Error('acceptance requires an explicit immutable product API checkout')
  const root = resolve(directory)
  const { stdout } = await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd: root })
  if (stdout.trim() !== pinnedCommit(process.env.TARGET_COMMIT!)) throw new Error('product API checkout differs from the acceptance target')
  const catalog = await import(pathToFileURL(join(root, 'engineering/release/src/npm-release-catalog.ts')).href)
  const artifacts = await import(pathToFileURL(join(root, 'engineering/release/src/npm-artifacts.ts')).href)
  return {
    fetchCatalog: catalog.fetchNpmReleaseCatalog as (config: NpmArtifactRegistry, version?: string, selection?: CatalogSelection) => Promise<NpmCatalogRevision | undefined>,
    fetchArtifact: artifacts.fetchNpmArtifact as (config: NpmArtifactRegistry, reference: NpmArtifactRef, cache: string) => ReturnType<typeof import('../release/src/npm-artifacts.js').fetchNpmArtifact>,
    registryPlugins: join(root, 'engineering/release/registry/plugins'),
  }
}
