// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { catalogTree, catalogTreeKey } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import { readCatalogProjection } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import { readCatalogArchive } from '../../../release/src/npm-catalog-records.js'
import type { BoundedCatalogRevision } from '../../../release/src/npm-catalog-batches.js'
import type { NpmArtifactRegistry, NpmArtifactRef } from '../../../release/src/npm-artifacts.js'

export async function projectionArchives(config: NpmArtifactRegistry, captured: BoundedCatalogRevision, paths: string[][], includeCurrent = false, historyComponents: string[] = []) {
  const archives = new Map<string, NpmArtifactRef>()
  const load = async (id: string, reference: NpmArtifactRef) => { archives.set(id, reference); return readCatalogArchive(config, id, reference) }
  await readCatalogProjection(includeCurrent ? captured.commit : { ...captured.commit, current: {} }, captured.pointer.id, load, paths)
  const tree = catalogTree(load)
  for (const component of historyComponents) {
    const count = await tree.get(captured.commit.root, catalogTreeKey(['$historyCounts', 'releases', component])) as number
    for (let index = 1; index <= count; index++) await tree.get(captured.commit.root, catalogTreeKey(['$history', 'releases', component, String(index)]))
  }
  return archives
}
