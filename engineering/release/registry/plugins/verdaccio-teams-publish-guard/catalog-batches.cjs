// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { createHash } = require('node:crypto')
const { catalogTree, catalogTreeKey, catalogArchiveReader } = require('./catalog-tree.cjs')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const grouped = new Set(['releases', 'features', 'environmentReleases'])
const single = new Set(['platform', 'bootstrap', 'combinations'])
const pathKey = path => {
  catalogTreeKey(path)
  if (path.some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) throw new Error('invalid catalog fact path')
  const [section] = path
  if (!(grouped.has(section) && path.length === 3 || single.has(section) && path.length === 2
    || section === 'withdrawn' && path.length === 4 && ['test', 'prod'].includes(path[1])
    || section === 'install' && path.length === 2 && digest(path[1]))) throw new Error('unsupported catalog fact path')
  if (section === 'environmentReleases' && !['main', 'prod'].includes(path[1])) throw new Error('invalid catalog admission path')
  return catalogTreeKey(path)
}
exports.catalogFactKey = pathKey
exports.catalogFacts = catalog => {
  if (!record(catalog) || catalog.schemaVersion !== 2 || !digest(catalog.revision)
    || Object.keys(catalog).some(key => !['schemaVersion', 'revision', ...grouped, ...single, 'withdrawn', 'install'].includes(key))) throw new Error('invalid catalog projection')
  const facts = []
  const add = (path, value) => { pathKey(path); facts.push({ path, value }) }
  for (const section of grouped) for (const [id, versions] of Object.entries(catalog[section] ?? {})) {
    if (!record(versions)) throw new Error('invalid catalog fact group')
    for (const [version, value] of Object.entries(versions)) add([section, id, version], value)
  }
  for (const section of single) for (const [id, value] of Object.entries(catalog[section] ?? {})) add([section, id], value)
  if (catalog.withdrawn !== undefined && !Array.isArray(catalog.withdrawn)) throw new Error('invalid withdrawal facts')
  for (const withdrawal of catalog.withdrawn ?? []) add(['withdrawn', withdrawal.channel, withdrawal.componentId, withdrawal.version], withdrawal)
  if (catalog.install !== undefined) add(['install', hash(JSON.stringify(catalog.install))], catalog.install)
  if (new Set(facts.map(fact => pathKey(fact.path))).size !== facts.length) throw new Error('duplicate catalog fact')
  return facts
}

exports.checkedCatalogCommitPointer = pointer => {
  if (!record(pointer) || Object.keys(pointer).sort().join() !== 'generation,id,reference' || !digest(pointer.id)
    || !Number.isSafeInteger(pointer.generation) || pointer.generation < 1 || !record(pointer.reference)
    || pointer.reference.name !== `@icode-teams/installation-catalog-commit-${pointer.id}`
    || pointer.reference.version !== `0.0.0-c${pointer.id}` || pointer.reference.releaseFormat !== 2) throw new Error('invalid catalog commit pointer')
  return pointer
}
exports.checkedCatalogCommit = (pointer, bytes) => {
  exports.checkedCatalogCommitPointer(pointer)
  if (!Buffer.isBuffer(bytes) || bytes.length > 8 * 1024 * 1024 || hash(bytes) !== pointer.id) throw new Error('catalog commit digest mismatch')
  const commit = JSON.parse(bytes.toString('utf8'))
  if (!record(commit) || Object.keys(commit).filter(key => key !== 'migration').sort().join() !== 'changes,combinationCount,current,generation,previous,root,schemaVersion'
    || commit.schemaVersion !== 4 || commit.generation !== pointer.generation || commit.root !== null && !record(commit.root)
    || !record(commit.current) || !Array.isArray(commit.changes) || !Number.isSafeInteger(commit.combinationCount) || commit.combinationCount < 0) throw new Error('invalid bounded catalog commit')
  if (commit.previous !== null) {
    exports.checkedCatalogCommitPointer(commit.previous)
    if (commit.previous.generation !== commit.generation - 1) throw new Error('catalog commit generation is not contiguous')
  } else if (commit.generation !== 1) throw new Error('catalog commit predecessor is missing')
  if (commit.migration !== undefined && (commit.generation !== 1 || commit.changes.length !== 0 || !record(commit.migration)
    || Object.keys(commit.migration).sort().join() !== 'revision,version' || !/^0\.0\.[1-9]\d*$/.test(commit.migration.version)
    || !digest(commit.migration.revision))) throw new Error('invalid legacy catalog migration identity')
  for (const [slot, path] of Object.entries(commit.current)) {
    if (!/^[a-z][a-z0-9:/_-]{0,511}$/.test(slot)) throw new Error('invalid current catalog slot')
    pathKey(path)
  }
  for (const change of commit.changes) {
    if (!record(change) || Object.keys(change).sort().join() !== 'path,valueSha256' || !digest(change.valueSha256)) throw new Error('invalid catalog fact change')
    pathKey(change.path)
  }
  if (new Set(commit.changes.map(change => pathKey(change.path))).size !== commit.changes.length) throw new Error('duplicate catalog fact change')
  return commit
}

exports.readCatalogProjection = async (commit, revision, load, requested = [], options = {}) => {
  const tree = catalogTree(load, undefined, options)
  return exports.readCatalogSelection(revision, path => tree.get(commit.root, pathKey(path)), Object.values(commit.current), requested)
}

exports.readCatalogSelection = async (revision, read, current = [], requested = []) => {
  if (!digest(revision)) throw new Error('invalid catalog revision')
  const snapshot = { schemaVersion: 2, revision, releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
  const queue = [], queued = new Map(), values = new Map()
  const include = (path, required) => {
    const key = pathKey(path)
    if (queued.has(key)) {
      if (required) {
        queued.get(key).required = true
        if (values.has(key) && values.get(key) === undefined) throw new Error('required catalog fact is missing')
      }
      return
    }
    const item = { key, path, required }
    if (queued.size >= 100_000) throw new Error('catalog selected fact count exceeds budget')
    queued.set(key, item); queue.push(item)
  }
  for (const path of current) include(path, true)
  for (const path of requested) include(path, false)
  const pending = new Map()
  let nextToRead = 0
  const prefetch = () => {
    while (nextToRead < queue.length && pending.size < 32) {
      const item = queue[nextToRead++]
      pending.set(item.key, Promise.resolve().then(() => read(item.path)).then(
        value => ({ value }), error => ({ error })))
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    prefetch()
    const item = queue[cursor], result = await pending.get(item.key)
    pending.delete(item.key)
    if ('error' in result) throw result.error
    const value = result.value
    values.set(item.key, value)
    if (value === undefined) {
      if (item.required) throw new Error('required catalog fact is missing')
      continue
    }
    const [section, id, version] = item.path
    if (section === 'withdrawn') {
      if (!record(value) || value.channel !== id || value.componentId !== version || value.version !== item.path[3]) throw new Error('withdrawal fact identity differs')
      ;(snapshot.withdrawn ??= []).push(value)
      include(['releases', value.componentId, value.version], true)
    } else if (section === 'install') {
      if (hash(JSON.stringify(value)) !== id) throw new Error('installation fact identity differs')
      if (snapshot.install !== undefined && JSON.stringify(snapshot.install) !== JSON.stringify(value)) throw new Error('multiple installation projections selected')
      snapshot.install = value
    } else if (grouped.has(section)) {
      if (section === 'environmentReleases') snapshot.environmentReleases ??= { main: {}, prod: {} }
      ;((snapshot[section] ??= {})[id] ??= {})[version] = value
    } else snapshot[section][id] = value
    if (section === 'releases') {
      for (const channel of ['test', 'prod']) include(['withdrawn', channel, id, version], false)
    } else if (section === 'combinations') {
      if (!record(value) || value.id !== id || !Array.isArray(value.members)) throw new Error('combination fact identity differs')
      for (const member of [...value.members, ...(value.product?.materials ?? [])]) {
        include(['platform', 'bootstrap'].includes(member.componentId) ? [member.componentId, member.version] : ['releases', member.componentId, member.version], true)
        for (const channel of ['test', 'prod']) include(['withdrawn', channel, member.componentId, member.version], false)
      }
    } else if (section === 'environmentReleases') {
      if (id === 'main') {
        if (!record(value) || value.id !== version || !record(value.combination)) throw new Error('main admission fact identity differs')
        include(['combinations', value.combination.id], true)
      } else {
        if (!record(value) || value.candidateId !== version) throw new Error('promotion fact identity differs')
        include(['environmentReleases', 'main', version], true)
      }
    }
  }
  return snapshot
}

exports.readComponentHistoryPage = async (commit, revision, componentId, load, { limit, before }) => {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('component history page limit must be between 1 and 100')
  load = catalogArchiveReader(load)
  const tree = catalogTree(load), count = await tree.get(commit.root, catalogTreeKey(['$historyCounts', 'releases', componentId])) ?? 0
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('invalid component history count')
  before ??= count + 1
  if (!Number.isSafeInteger(before) || before < 1 || before > count + 1) throw new Error('invalid component history cursor position')
  const paths = []
  let sequence = before - 1
  for (; sequence > 0 && paths.length < limit; sequence--) {
    const item = await tree.get(commit.root, catalogTreeKey(['$history', 'releases', componentId, String(sequence)]))
    if (!item || item.path?.length !== 3 || item.path[0] !== 'releases' || item.path[1] !== componentId) throw new Error('component history entry is missing or invalid')
    paths.push(item.path)
  }
  const catalog = await exports.readCatalogProjection({ ...commit, current: {} }, revision, load, paths)
  if (Object.keys(catalog.releases[componentId] ?? {}).length !== paths.length) throw new Error('component history release is missing')
  return { catalog, ...(sequence > 0 ? { nextBefore: sequence + 1 } : {}) }
}
