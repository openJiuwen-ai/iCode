// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { createHash } = require('node:crypto')
const { catalogTree, catalogTreeKey } = require('./catalog-tree.cjs')
const { catalogFactKey } = require('./catalog-batches.cjs')
const { compareReleaseVersions } = require('./contracts/release-versions.cjs')
const { hasCurrentMainCandidateContract } = require('./current-main-candidate.cjs')
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const stable = version => typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
const slotId = value => createHash('sha256').update(value).digest('hex')
const scopeFamily = scope => ['all', 'catalog', 'client-full', 'server-full', 'client-product', 'server-product'].includes(scope) ? scope : 'components'
const complete = combination => combination.projectDefault && ['all', 'catalog'].includes(combination.scope)

exports.transitionCatalog = async ({ previous, pointer, changes, load, save }) => {
  const tree = catalogTree(load, save), root = previous?.root ?? null
  const added = []
  let combinationCount = previous?.combinationCount ?? 0
  const keys = changes.map(fact => catalogFactKey(fact.path))
  const pendingChecks = new Map()
  let nextCheck = 0
  const prefetchChecks = () => {
    while (nextCheck < changes.length && pendingChecks.size < 8) {
      const index = nextCheck++
      pendingChecks.set(index, Promise.resolve().then(() => tree.get(root, keys[index])).then(
        value => ({ value }), error => ({ error })))
    }
  }
  for (let index = 0; index < changes.length; index++) {
    prefetchChecks()
    const result = await pendingChecks.get(index)
    pendingChecks.delete(index)
    if ('error' in result) throw result.error
    const retained = result.value, fact = changes[index]
    if (retained !== undefined) {
      if (!equal(retained, fact.value)) throw new Error('published catalog fact is immutable')
    } else added.push(fact)
  }
  if (!added.length) return { root, current: previous?.current ?? {}, changes: [], combinationCount }
  const pending = new Map(added.map(fact => [catalogFactKey(fact.path), fact.value]))
  const read = async path => pending.has(catalogFactKey(path)) ? pending.get(catalogFactKey(path)) : tree.get(root, catalogFactKey(path))
  const current = { ...previous?.current }
  const select = async (slot, fact, rank) => {
    const before = current[slot]
    if (!before || rank(fact.value, await read(before)) > 0) current[slot] = fact.path
  }
  const versions = (a, b) => compareReleaseVersions(a.version, b.version)
  const combinations = (a, b) => a.version && b.version ? compareReleaseVersions(a.version, b.version)
    || a.createdAt.localeCompare(b.createdAt) || b.id.localeCompare(a.id)
    : a.createdAt.localeCompare(b.createdAt) || b.id.localeCompare(a.id)
  const admissions = (a, b) => combinations(a.combination, b.combination)
    || Number(hasCurrentMainCandidateContract(a)) - Number(hasCurrentMainCandidateContract(b))
  const entries = new Map(added.map(fact => [catalogFactKey(fact.path), fact.value])), replaceKeys = new Set()
  const index = (path, value, replace = false) => {
    const key = catalogTreeKey(path)
    if (!replace && entries.has(key) && !equal(entries.get(key), value)) throw new Error('conflicting immutable catalog indexes')
    if (replace) replaceKeys.add(key)
    entries.set(key, value)
  }
  const indexed = async path => entries.has(catalogTreeKey(path)) ? entries.get(catalogTreeKey(path)) : tree.get(root, catalogTreeKey(path))
  const artifact = async (digest, kind, path) => {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid archived artifact digest')
    const key = ['$artifactDigests', digest, kind]
    if (await indexed(key) === undefined) index(key, { path })
  }
  for (const fact of added) {
    const [section, id, version] = fact.path, value = fact.value
    if (section === 'releases') {
      await artifact(value.sha256, 'release', fact.path)
      if (value.publisher === 'icode-teams-official') {
        if (value.clientInstall) await artifact(value.sha256, 'official-install', fact.path)
        await artifact(value.sha256, `official-${id}`, fact.path)
      }
    } else if (section === 'bootstrap') {
      for (const platform of Object.values(value.platforms ?? {})) for (const file of Object.values(platform.files ?? {})) {
        await artifact(file.sha256, 'bootstrap', fact.path)
      }
    }
    if (section === 'releases' || section === 'features') {
      if (section === 'releases') {
        const countPath = ['$historyCounts', section, id], count = (await indexed(countPath) ?? 0) + 1
        if (!Number.isSafeInteger(count) || count < 1) throw new Error('catalog component history sequence exhausted')
        index(countPath, count, true)
        index(['$history', section, id, String(count)], { path: fact.path })
      }
      const rank = section === 'releases' ? versions : (_a, _b) => compareReleaseVersions(version, current[`${section}/${slotId(id)}/latest`][2])
      await select(`${section}/${slotId(id)}/latest`, fact, rank)
      if (stable(version)) {
        const stableRank = section === 'releases' ? versions : (_a, _b) => compareReleaseVersions(version, current[`${section}/${slotId(id)}/stable`][2])
        await select(`${section}/${slotId(id)}/stable`, fact, stableRank)
      }
    } else if (section === 'platform' || section === 'bootstrap') {
      for (const kind of ['latest', ...(stable(id) ? ['stable'] : [])]) {
        const slot = `${section}/${kind}`
        if (!current[slot] || compareReleaseVersions(id, current[slot][1]) > 0) current[slot] = fact.path
      }
    } else if (section === 'combinations') {
      if (value.product !== undefined) {
        if (!['client', 'server'].includes(value.product.role) || value.scope !== `${value.product.role}-product`
          || typeof value.version !== 'string') throw new Error('invalid product release identity')
        index(['$productVersions', value.product.role, value.version], { path: fact.path })
      }
      await select(value.projectDefault ? `combination/default/${value.channel ?? 'unscoped'}` : `combination/scoped/${scopeFamily(value.scope)}/${value.channel ?? 'unscoped'}`, fact, combinations)
      index(['$operations', value.operationKey], { path: fact.path })
      if (!value.product) {
        const sourcePath = ['$sourceCombination', value.channel ?? 'unscoped', value.source.ref]
        const prior = await indexed(sourcePath)
        if (!prior || combinations(value, await read(prior.path)) > 0) index(sourcePath, { path: fact.path }, true)
      }
      if (!Number.isSafeInteger(++combinationCount)) throw new Error('catalog batch sequence exhausted')
      index(['$combinations', String(combinationCount)], { path: fact.path })
    } else if (section === 'environmentReleases') {
      const candidate = id === 'main' ? value : await read(['environmentReleases', 'main', version])
      if (!candidate) throw new Error('promotion requires an existing main admission')
      const slot = complete(candidate.combination) ? `${id}/default` : `${id}/scoped/${scopeFamily(candidate.combination.scope)}`
      await select(slot, fact, (a, b) => {
        if (id === 'main') return admissions(a, b)
        return 0
      })
      if (id === 'prod' && current[slot] !== fact.path) {
        const old = await read(['environmentReleases', 'main', current[slot][2]])
        if (admissions(candidate, old) > 0) current[slot] = fact.path
      }
      if (id === 'main') {
        const first = ['$mainCombinations', candidate.combination.id], retained = await indexed(first)
        if (!retained || admissions(candidate, await read(retained.path)) > 0) index(first, { path: fact.path }, Boolean(retained))
        if (complete(candidate.combination) && stable(candidate.combination.version)) {
          index(['$mainVersions', candidate.combination.version], { combinationId: candidate.combination.id, retirements: candidate.retirements ?? [] })
        }
      }
    } else if (section === 'install') current.install = fact.path
  }
  if (pointer) {
    index(['$commits', pointer.id], { pointer })
    index(['$generations', String(pointer.generation)], { pointer })
  }
  return { root: await tree.putMany(root, [...entries].map(([key, value]) => ({ key, value })), { replaceKeys }), current: Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b))), changes: added, combinationCount }
}
