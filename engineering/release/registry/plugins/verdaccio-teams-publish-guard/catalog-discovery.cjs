// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { checkedCatalogCommitPointer } = require('./catalog-batches.cjs')
exports.catalogResponse = async response => {
  if (!response.body) throw new Error('catalog discovery response has no body')
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > 16 * 1024) throw new Error('catalog discovery exceeds pointer budget')
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) { await reader.cancel(); throw error }
  finally { reader.releaseLock() }
}
exports.inspectCatalogStorage = async (registry, token, options = {}) => {
  if (!options.contractVerified) {
    const response = await fetch(new URL('-/teams-publication-contract', registry), { redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) { await response.body?.cancel(); throw new Error(`publication discovery contract unavailable (${response.status})`) }
    const contract = await exports.catalogResponse(response)
    if (contract.schemaVersion !== 1) throw new Error('unsupported publication discovery contract')
    if (contract.catalogDiscovery !== 'batches-v1') throw new Error('unsupported bounded publication discovery contract')
  }
  const current = await fetch(new URL('-/teams-publication-head', registry), { redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: token ? { authorization: `Bearer ${token}` } : {} })
  if (!current.ok) { await current.body?.cancel(); throw new Error(`publication discovery unavailable (${current.status})`) }
  const head = await exports.catalogResponse(current)
  if (!head || Object.keys(head).sort().join() !== 'head,schemaVersion,storage' || head.schemaVersion !== 1) throw new Error('invalid publication discovery')
  if (head.storage === 'legacy' && head.head === null) return head
  if (head.storage !== 'batches-v1') throw new Error('invalid publication discovery storage')
  if (head.head === null) return head
  const pointer = checkedCatalogCommitPointer(head.head)
  if (pointer.reference.registry !== registry) throw new Error('publication discovery belongs to another registry')
  return { ...head, head: pointer }
}

exports.discoverCatalogHead = async (registry, token, options = {}) => {
  const state = await exports.inspectCatalogStorage(registry, token, options)
  if (state.storage !== 'batches-v1') throw new Error('legacy catalog requires explicit one-time migration to batches-v1')
  return state.head ?? undefined
}
