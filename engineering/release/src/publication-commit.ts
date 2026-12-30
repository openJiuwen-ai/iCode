// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, readFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { publicationEvidence } from './publication-evidence.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import { batchBytes, batchRevision, batchComponentVersion, preparePublicationBatch, verifyPublicationBatch, type PublicationBatch } from './publication-batch.js'

export async function commitPublicationBatch(root: string, batch: PublicationBatch) {
  return publicationEvidence(root, 'publication.commit', async operation => {
    await verifyPublicationBatch(root, batch)
    const rebuilt = await preparePublicationBatch(root, batch)
    if (batchRevision(rebuilt) !== batchRevision(batch)) throw new Error('publication batch omits or changes release content')
    if (batch.combination) {
      const { buildReleaseCatalog } = await import('./release-catalog.js')
      const catalog = await buildReleaseCatalog(join(root, 'releases'))
      const existing = Object.values(catalog.combinations)
      if (existing.some(item => item.operationKey === batch.combination!.operationKey)) throw new Error('publication operation was already committed; refresh the plan')
      const deliveryVersion = batch.combination.version
      if (deliveryVersion && existing.some(item => item.version === deliveryVersion)) throw new Error(`delivery version is already committed: ${deliveryVersion}; refresh the plan`)
      if (deliveryVersion && batch.combination.channel === 'prod' && existing.some(item => item.channel === 'prod' && item.version && compareReleaseVersions(deliveryVersion, item.version) <= 0)) {
        throw new Error(`prod delivery version is not newer than committed history: ${deliveryVersion}; refresh the plan`)
      }
      if (deliveryVersion && batch.combination.channel === 'test') {
        const target = /^(.+)-test\.\d+$/.exec(deliveryVersion)?.[1]
        if (!target || existing.some(item => item.channel === 'prod' && item.version && compareReleaseVersions(target, item.version) <= 0)
          || existing.some(item => item.channel === 'test' && item.version?.startsWith(`${target}-test.`) && compareReleaseVersions(deliveryVersion, item.version) <= 0)) {
          throw new Error(`test delivery version is not newer than committed series: ${deliveryVersion}; refresh the plan`)
        }
      }
      for (const id of batch.components.filter(id => !['platform', 'bootstrap', 'server-install'].includes(id))) {
        const selected = batchComponentVersion(batch, id)
        const published = Object.keys(catalog.releases[id] ?? {})
        const history = batch.combination.channel === 'prod'
          ? existing.filter(item => item.channel === 'prod').flatMap(item => item.members.filter(member => member.componentId === id).map(member => member.version))
          : published
        if (published.includes(selected) || history.some(version => compareReleaseVersions(selected, version) <= 0)) throw new Error(`component version is not newer than committed history: ${id}@${selected}; refresh the plan`)
      }
      if (deliveryVersion) {
        const latest = (items: typeof existing) => items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0]
        const previous = batch.combination.channel === 'prod'
          ? latest(existing.filter(item => item.channel === 'prod' && item.projectDefault))
          : latest(existing.filter(item => (item.schemaVersion === 2 || item.channel === 'test') && item.source.ref === batch.combination!.source.ref))
            ?? latest(existing.filter(item => item.channel === 'prod' && item.projectDefault))
        if (previous?.id !== batch.combination.baselineId) throw new Error('publication baseline changed; refresh the plan')
        const { latestComponentReleases } = await import('../contracts/release-dependencies.js')
        const { validateReleaseSet } = await import('../validation/release-set.js')
        const eligible = existing.filter(item => batch.combination!.schemaVersion === 2 || batch.combination!.channel === 'test' || item.channel === 'prod')
        const latestSet = latestComponentReleases([...eligible.flatMap(item => item.members), ...batch.combination.members], compareReleaseVersions)
        for (const member of batch.combination.members) {
          const current = latestSet.find(item => item.componentId === member.componentId)!
          if (current.version !== member.version) throw new Error(`publication no longer selects latest ${member.componentId}@${current.version}; refresh the plan`)
        }
        validateReleaseSet(latestSet)
      }
    }
    const parents = new Set<string>()
    for (const file of batch.files) {
      const handle = await open(join(root, file.path), 'r')
      try { await handle.sync() } finally { await handle.close() }
      let parent = dirname(join(root, file.path))
      while (parent !== root && parent !== dirname(parent)) { parents.add(parent); parent = dirname(parent) }
    }
    for (const parent of [...parents].sort((a, b) => b.length - a.length)) {
      const handle = await open(parent, 'r')
      try { await handle.sync() } finally { await handle.close() }
    }
    const directory = join(root, 'batches')
    await mkdir(directory, { recursive: true })
    const rootHandle = await open(root, 'r')
    try { await rootHandle.sync() } finally { await rootHandle.close() }
    const target = join(directory, `${batchRevision(batch)}.json`)
    try {
      const existing = await readFile(target)
      if (existing.equals(batchBytes(batch))) return batchRevision(batch)
      throw new Error('publication batch identity already exists with different bytes')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const temporary = `${target}.pending`
    const handle = await open(temporary, 'wx', 0o644)
    try {
      await handle.writeFile(batchBytes(batch)); await handle.sync()
    } finally { await handle.close() }
    try {
      await rename(temporary, target)
      const directoryHandle = await open(dirname(target), 'r')
      try { await directoryHandle.sync() } finally { await directoryHandle.close() }
    } finally { await rm(temporary, { force: true }) }
    const revision = batchRevision(batch)
    operation.event('publication.committed', { revision, scope: batch.scope, releaseVersion: batch.version, components: batch.components.length })
    return revision
  })
}
