// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { createHash } = require('node:crypto')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const maximum = 8 * 1024 * 1024
const sections = ['releases', 'platform', 'bootstrap', 'features', 'combinations', 'environmentReleases', 'withdrawn', 'install']

function entries(catalog) {
  if (!record(catalog) || catalog.schemaVersion !== 2 || !digest(catalog.revision)
    || Object.keys(catalog).some(key => !['schemaVersion', 'revision', ...sections].includes(key))) throw new Error('invalid indexed catalog fields')
  const result = []
  for (const section of sections) {
    if (!Object.hasOwn(catalog, section)) continue
    const value = catalog[section]
    if (section === 'install') result.push({ path: [section], value })
    else if (section === 'withdrawn') {
      if (!Array.isArray(value)) throw new Error('invalid indexed withdrawals')
      value.forEach((value, index) => result.push({ path: [section, index], value }))
    } else {
      if (!record(value)) throw new Error('invalid indexed catalog section')
      for (const [key, item] of Object.entries(value)) {
        if (['releases', 'features', 'environmentReleases'].includes(section)) {
          if (!record(item)) throw new Error('invalid indexed catalog group')
          for (const [version, value] of Object.entries(item)) result.push({ path: [section, key, version], value })
        } else result.push({ path: [section, key], value: item })
      }
    }
  }
  return result
}
function put(target, path, value) {
  let parent = target
  for (const key of path.slice(0, -1)) parent = parent[key]
  Object.defineProperty(parent, path.at(-1), { value, enumerable: true, configurable: true, writable: true })
}
function checkedPointer(value) {
  if (!record(value) || Object.keys(value).sort().join() !== 'archive,id' || !digest(value.archive) || !digest(value.id)) throw new Error('invalid catalog record pointer')
  return value
}

function checkedIndex(payload) {
  if (!record(payload) || payload.schemaVersion !== 3 || !record(payload.archives) || Object.keys(payload.archives).some(id => !digest(id))) throw new Error('invalid catalog record index')
  const leaves = entries(payload.catalog)
  if (leaves.length > 100_000 || Object.keys(payload.archives).length > 10_000) throw new Error('catalog record count exceeds budget')
  const used = new Set()
  for (const entry of leaves) {
    const pointer = checkedPointer(entry.value)
    if (!payload.archives[pointer.archive]) throw new Error('catalog record archive missing')
    used.add(pointer.archive)
  }
  if (Object.keys(payload.archives).some(id => !used.has(id))) throw new Error('catalog index contains an unreferenced archive')
  return leaves
}
exports.checkedCatalogRecordIndex = checkedIndex
exports.hydrateCatalogRecords = async (payload, load) => {
  const leaves = checkedIndex(payload), reads = new Map()
  let total = 0
  const deadline = Date.now() + 120_000
  const read = async entry => {
    if (Date.now() > deadline) throw new Error('catalog record read deadline exceeded')
    const pointer = entry.value
    if (!reads.has(pointer.archive)) reads.set(pointer.archive, (async () => {
      const bytes = await load(pointer.archive, payload.archives[pointer.archive])
      total += bytes.length
      if (bytes.length > maximum || total > 512 * 1024 * 1024) throw new Error('catalog archive exceeds read budget')
      if (hash(bytes) !== pointer.archive) throw new Error('catalog archive digest mismatch')
      const archive = JSON.parse(bytes.toString('utf8'))
      if (!record(archive) || archive.schemaVersion !== 1 || !record(archive.records) || Object.keys(archive).sort().join() !== 'records,schemaVersion') throw new Error('invalid catalog record archive')
      return archive.records
    })())
    const body = (await reads.get(pointer.archive))[pointer.id]
    if (!record(body) || Object.keys(body).sort().join() !== 'path,value' || JSON.stringify(body.path) !== JSON.stringify(entry.path)
      || hash(JSON.stringify(body)) !== pointer.id) throw new Error('catalog record identity or digest mismatch')
    return body.value
  }
  const catalog = structuredClone(payload.catalog)
  let cursor = 0, stopped = false
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, leaves.length) }, async () => {
    try {
      while (!stopped && cursor < leaves.length) {
        const entry = leaves[cursor++]
        put(catalog, entry.path, await read(entry))
      }
    } catch (error) { stopped = true; throw error }
  }))
  const failed = outcomes.find(item => item.status === 'rejected')
  if (failed) throw failed.reason
  return catalog
}
