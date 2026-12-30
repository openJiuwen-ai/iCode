// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { createHash } = require('node:crypto')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const maximum = 8 * 1024 * 1024
const readDeadlineMs = 10 * 60_000
const checkTime = deadline => { if (Date.now() > deadline) throw new Error('catalog archive read exceeds time budget') }
const keyHash = key => {
  if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 4096) throw new Error('invalid catalog tree key')
  return hash(key)
}
const pointerId = pointer => {
  if (!record(pointer) || Object.keys(pointer).sort().join() !== 'id,reference' || !digest(pointer.id)
    || !record(pointer.reference)) throw new Error('invalid catalog tree pointer')
  return pointer.id
}

exports.catalogArchiveReader = load => {
  const cache = new Map()
  let bytes = 0
  const deadline = Date.now() + readDeadlineMs
  return async (id, reference) => {
    const key = JSON.stringify({ id, reference })
    if (!cache.has(key)) {
      checkTime(deadline)
      if (cache.size >= 10_000) throw new Error('catalog archive count exceeds read budget')
      cache.set(key, (async () => {
        const content = await load(id, reference)
        checkTime(deadline)
        if (!Buffer.isBuffer(content)) throw new Error('catalog archive bytes are invalid')
        bytes += content.length
        if (bytes > 512 * 1024 * 1024) throw new Error('catalog archive exceeds read budget')
        return content
      })())
    }
    return cache.get(key)
  }
}

exports.catalogTree = (load, save, options = {}) => {
  const maxActiveLoads = options.maxActiveLoads ?? 8
  if (!Number.isInteger(maxActiveLoads) || maxActiveLoads < 1 || maxActiveLoads > 32) throw new Error('invalid catalog tree archive concurrency')
  const cache = new Map()
  let readBytes = 0, archives = 0, activeLoads = 0
  const loadQueue = []
  const runLoad = async fn => {
    if (activeLoads >= maxActiveLoads) await new Promise(resolve => loadQueue.push(resolve))
    else activeLoads++
    try { return await fn() } finally {
      const next = loadQueue.shift()
      if (next) next()
      else activeLoads--
    }
  }
  const deadline = Date.now() + readDeadlineMs
  const read = async pointer => {
    const id = pointerId(pointer)
    const identity = JSON.stringify(pointer)
    if (!cache.has(identity)) cache.set(identity, (async () => {
      checkTime(deadline)
      if (++archives > 10_000) throw new Error('catalog archive count exceeds read budget')
      const bytes = await runLoad(() => load(id, pointer.reference))
      checkTime(deadline)
      if (!Buffer.isBuffer(bytes)) throw new Error('catalog tree archive integrity mismatch')
      readBytes += bytes.length
      if (readBytes > 512 * 1024 * 1024) throw new Error('catalog archive exceeds read budget')
      if (!Buffer.isBuffer(bytes) || bytes.length > maximum || hash(bytes) !== id) throw new Error('catalog tree archive integrity mismatch')
      const node = JSON.parse(bytes.toString('utf8'))
      if (!record(node) || node.schemaVersion !== 1) throw new Error('invalid catalog tree node')
      if (node.kind === 'leaf') {
        if (Object.keys(node).sort().join() !== 'key,kind,schemaVersion,value' || node.value === undefined) throw new Error('invalid catalog tree leaf')
        keyHash(node.key)
      } else if (node.kind === 'branch') {
        if (Object.keys(node).sort().join() !== 'children,kind,prefix,schemaVersion' || typeof node.prefix !== 'string'
          || !/^[a-f0-9]{0,63}$/.test(node.prefix) || !record(node.children)
          || Object.keys(node.children).length < 2 || Object.keys(node.children).length > 16
          || Object.keys(node.children).some(key => !/^[a-f0-9]$/.test(key))) throw new Error('invalid catalog tree branch')
        for (const child of Object.values(node.children)) pointerId(child)
      } else throw new Error('unsupported catalog tree node')
      return node
    })())
    return cache.get(identity)
  }
  const prefix = node => node.kind === 'leaf' ? keyHash(node.key) : node.prefix
  const checkedChild = async (pointer, expected) => {
    const node = await read(pointer)
    if (!prefix(node).startsWith(expected)) throw new Error('catalog tree child lies outside its committed path')
    return node
  }
  const write = async node => {
    if (!save) throw new Error('catalog tree is read-only')
    const bytes = Buffer.from(JSON.stringify(node))
    if (bytes.length > maximum) throw new Error('catalog tree node exceeds byte budget')
    const id = hash(bytes), reference = await save(id, bytes)
    const pointer = { id, reference }
    pointerId(pointer)
    cache.set(JSON.stringify(pointer), Promise.resolve(node))
    return pointer
  }
  const leaf = (key, value) => ({ schemaVersion: 1, kind: 'leaf', key, value })
  const branch = (path, children) => ({ schemaVersion: 1, kind: 'branch', prefix: path,
    children: Object.fromEntries(Object.entries(children).sort(([a], [b]) => a.localeCompare(b))) })
  const get = async (root, key) => {
    const wanted = keyHash(key)
    let pointer = root, expected = ''
    for (let depth = 0; pointer; depth++) {
      if (depth > 64) throw new Error('catalog tree path exceeds digest depth')
      const node = await checkedChild(pointer, expected)
      if (node.kind === 'leaf') return node.key === key ? node.value : undefined
      if (!wanted.startsWith(node.prefix)) return undefined
      const digit = wanted[node.prefix.length]
      pointer = node.children[digit]
      expected = node.prefix + digit
    }
    return undefined
  }
  const putMany = async (root, entries, { replaceKeys = new Set() } = {}) => {
    const unique = new Map()
    for (const { key, value } of entries) {
      const wanted = keyHash(key)
      if (value === undefined) throw new Error('catalog facts cannot be deleted')
      if (unique.has(key) && JSON.stringify(unique.get(key).value) !== JSON.stringify(value)) throw new Error('conflicting catalog fact changes')
      unique.set(key, { key, value, wanted })
    }
    const pending = new Set(), levels = []
    const stage = node => {
      const level = node.kind === 'leaf' ? 0 : 1 + Math.max(-1,
        ...Object.values(node.children).map(child => pending.has(child) ? child.level : -1))
      const item = { node, level }
      pending.add(item)
      ;(levels[level] ??= []).push(item)
      return item
    }
    const insert = async (pointer, expected, items, depth) => {
      if (!items.length) return pointer
      if (depth > 64) throw new Error('catalog tree path exceeds digest depth')
      const node = pointer ? await checkedChild(pointer, expected) : undefined
      if (!node && items.length === 1) return stage(leaf(items[0].key, items[0].value))
      const paths = [...(node ? [prefix(node)] : []), ...items.map(item => item.wanted)]
      let common = 0
      while (common < paths[0].length && paths.every(path => path[common] === paths[0][common])) common++
      if (common === 64) {
        if (!node || node.kind !== 'leaf' || items.some(item => item.key !== node.key)) throw new Error('catalog tree key digest collision')
        if (items.some(item => JSON.stringify(node.value) !== JSON.stringify(item.value))) {
          if (!replaceKeys.has(node.key)) throw new Error('published catalog fact is immutable')
          return stage(leaf(items[0].key, items[0].value))
        }
        return pointer
      }
      const path = paths[0].slice(0, common)
      const children = node?.kind === 'branch' && node.prefix === path ? { ...node.children }
        : node ? { [prefix(node)[common]]: pointer } : {}
      const groups = new Map()
      for (const item of items) {
        const digit = item.wanted[common]
        if (!groups.has(digit)) groups.set(digit, [])
        groups.get(digit).push(item)
      }
      let changed = !node || node.kind !== 'branch' || node.prefix !== path
      const settled = await Promise.allSettled([...groups].map(async ([digit, group]) => ({
        digit, old: children[digit], next: await insert(children[digit], path + digit, group, depth + 1),
      })))
      const firstFailure = settled.find(item => item.status === 'rejected')
      if (firstFailure) throw firstFailure.reason
      for (const item of settled) {
        const { digit, old, next } = item.value
        if (next !== old) changed = true
        children[digit] = next
      }
      return changed ? stage(branch(path, children)) : pointer
    }
    const result = await insert(root, '', [...unique.values()], 0), saved = new Map()
    for (const level of levels) {
      let next = 0, failed = false
      const workers = await Promise.allSettled(Array.from({ length: Math.min(4, level.length) }, async () => {
        while (!failed && next < level.length) {
          const item = level[next++]
          try {
            const node = item.node.kind === 'branch' ? branch(item.node.prefix,
              Object.fromEntries(Object.entries(item.node.children).map(([digit, child]) => [digit, pending.has(child) ? saved.get(child) : child]))) : item.node
            saved.set(item, await write(node))
          } catch (error) { failed = true; throw error }
        }
      }))
      const failure = workers.find(worker => worker.status === 'rejected')
      if (failure) throw failure.reason
    }
    return pending.has(result) ? saved.get(result) : result
  }
  const put = (root, key, value) => putMany(root, [{ key, value }])
  return { get, put, putMany }
}
exports.catalogTreeKey = path => {
  if (!Array.isArray(path) || !path.length || path.some(part => typeof part !== 'string' || !part || part.length > 512)) throw new Error('invalid catalog fact path')
  return JSON.stringify(path)
}
