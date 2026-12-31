// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { json } = require('express')
const { createHash } = require('node:crypto')
const { catalogTree, catalogTreeKey, catalogArchiveReader } = require('./catalog-tree.cjs')
const { getPublicUrl } = require('@verdaccio/url')
const { catalogFacts, catalogFactKey, checkedCatalogCommit, checkedCatalogCommitPointer, readCatalogProjection } = require('./catalog-batches.cjs')
const { readPublicationEvidence } = require('./publication-evidence.cjs')
const { transitionCatalog } = require('./catalog-transition.cjs')
const { catalogArchives, catalogHeadStore } = require('./catalog-storage.cjs')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const catalogName = '@icode-teams/installation-publication-catalog-v2'
const leaseKey = 'installation-publication-catalog-v2'

exports.registerBoundedCatalog = ({ app, auth, storage, config, active, readLegacy, hasLegacy, resolveLegacy, requireTrustedGithub, authorizeAdmission, protectedCatalogChange, tarFile, streamBytes }) => {
  const heads = catalogHeadStore(config), parse = json({ strict: true, limit: '16kb' })
  const failure = (response, error) => response.status([403, 409, 503].includes(error.status) ? error.status : 403).json({ error: error.message })
  const permission = (request, kind) => new Promise((resolve, reject) => auth[kind]({ packageName: catalogName }, request.remote_user,
    (error, allowed) => error ? reject(error) : allowed ? resolve() : reject(Object.assign(new Error('catalog access is not authorized'), { status: 403 }))))
  app.get('/-/teams-publication-head', (request, response) => {
    void permission(request, 'allow_access').then(() => heads.read()).then(async head => response.json({ schemaVersion: 1, storage: !head && await hasLegacy() ? 'legacy' : 'batches-v1', head })).catch(
      error => response.status(error.status === 403 ? 403 : 503).json({ error: error.message }))
  })
  app.post('/-/teams-publication-head', (request, response, next) => {
    request.pause()
    void permission(request, 'allow_publish').then(() => {
      request.resume()
      if (active.has(leaseKey)) return response.status(409).json({ error: 'another publication owns the catalog transaction' })
      const lease = Symbol(leaseKey); active.set(leaseKey, lease)
      const release = () => { if (active.get(leaseKey) === lease) active.delete(leaseKey) }
      const incomplete = () => { if (!request.complete) release() }
      request.once('aborted', incomplete)
      response.once('finish', () => { release(); request.removeListener('aborted', incomplete) })
      parse(request, response, parseError => {
        if (parseError) { release(); return next(parseError) }
        void (async () => {
          const body = request.body
          if (!body || Object.keys(body).sort().join() !== 'commit,expectedHead') throw new Error('invalid catalog transaction request')
          const pointer = checkedCatalogCommitPointer(body.commit)
          if (body.expectedHead !== null) checkedCatalogCommitPointer(body.expectedHead)
          const head = await heads.baseline(pointer)
          if (same(head, pointer)) return response.json({ schemaVersion: 1, head })
          const registry = new URL(getPublicUrl(config.url_prefix, request)).href
          const archives = catalogArchives(storage, registry, { tarFile, streamBytes })
          archives.readRecord = catalogArchiveReader(archives.readRecord)
          if (!same(head, body.expectedHead)) {
            if (head && pointer.generation < head.generation) {
              const current = checkedCatalogCommit(head, await archives.readCommit(head))
              const retained = await catalogTree(archives.readRecord).get(current.root, catalogTreeKey(['$commits', pointer.id]))
              if (same(retained?.pointer, pointer)) return response.json({ schemaVersion: 1, head: pointer })
            }
            throw Object.assign(new Error('catalog base changed'), { status: 409 })
          }
          const commit = checkedCatalogCommit(pointer, await archives.readCommit(pointer))
          if (!same(commit.previous, head)) throw new Error('catalog predecessor differs from its transaction baseline')
          let previous, changes = []
          if (head && commit.migration) throw new Error('catalog migration is already complete')
          if (head) previous = checkedCatalogCommit(head, await archives.readCommit(head))
          if (commit.migration) {
            await requireTrustedGithub(request, 'catalog-migration')
            const legacy = await readLegacy()
            if (legacy.version !== commit.migration.version || legacy.payload.catalog.revision !== commit.migration.revision) throw Object.assign(new Error('legacy catalog migration baseline changed'), { status: 409 })
            changes = catalogFacts(await resolveLegacy(legacy.payload, registry))
          } else {
            if (!head && await hasLegacy()) throw new Error('legacy catalog requires explicit one-time migration to batches-v1')
            const proposed = catalogTree(archives.readRecord)
            for (const change of commit.changes) {
              const value = await proposed.get(commit.root, catalogFactKey(change.path))
              if (value === undefined || createHash('sha256').update(JSON.stringify(value)).digest('hex') !== change.valueSha256) throw new Error('catalog changed fact is missing or differs')
              changes.push({ path: change.path, value })
            }
          }
          const transition = await transitionCatalog({ previous, pointer: head ?? undefined, changes, load: archives.readRecord, save: archives.existingRecord })
          if (!same(transition.root, commit.root) || !same(transition.current, commit.current) || transition.combinationCount !== commit.combinationCount
            || !commit.migration && !same(transition.changes, changes)) throw new Error('catalog commit differs from the verified immutable transition')
          if (!commit.migration) {
            if (head && !changes.length) throw new Error('unchanged catalog transactions must retain the existing commit')
            const paths = [...Object.values(previous?.current ?? {}), ...Object.values(commit.current), ...changes.map(fact => fact.path)]
            for (const fact of changes) {
              if (fact.path[0] === 'environmentReleases' && fact.path[1] === 'main') paths.push(['combinations', fact.value.combination.id])
              if (fact.path[0] === 'environmentReleases' && fact.path[1] === 'prod') paths.push(['environmentReleases', 'main', fact.path[2]])
            }
            const before = previous ? await readCatalogProjection(previous, head.id, archives.readRecord, paths)
              : { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
            const after = await readCatalogProjection(commit, pointer.id, archives.readRecord, paths)
            const admitted = await authorizeAdmission(request, before, after)
            if (!admitted && protectedCatalogChange(before, after)) await requireTrustedGithub(request)
            for (const fact of changes) if (fact.path[0] === 'environmentReleases' && fact.path[1] === 'main') {
              await readPublicationEvidence(fact.value, archives.readRecord)
            }
          }
          await heads.write(head, pointer)
          response.json({ schemaVersion: 1, head: pointer })
        })().catch(error => failure(response, error)).finally(release)
      })
    }).catch(error => { request.resume(); failure(response, error) })
  })
  app.use((request, response, next) => {
    let path
    try { path = decodeURIComponent(request.path) } catch { return next() }
    if (path !== `/${catalogName}`) return next()
    request.pause()
    void heads.read().then(() => {
      request.resume()
      if (!['GET', 'HEAD'].includes(request.method) || request.get('x-teams-catalog-reader') !== 'legacy-audit-v1') {
        return response.status(409).json({ error: 'legacy catalog is read-only for explicit migration or audit; use the batches-v1 writer' })
      }
      next()
    }, error => { request.resume(); response.status(503).json({ error: error.message }) })
  })
}
