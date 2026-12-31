// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { createHash } = require('node:crypto')
const { catalogArchiveReader } = require('./catalog-tree.cjs')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const names = ['checks.json', 'plan.json', 'receipt.json', 'source.tar.gz']
const { checkedPublicationEvidenceRef } = require('./publication-evidence-ref.cjs')
exports.checkedPublicationEvidenceRef = checkedPublicationEvidenceRef
exports.assertPublicationCheckEvidence = (value, candidate) => {
  if (!value || value.schema !== 1 || value.protocol !== 11 || value.status !== 'passed' || value.gateScope !== 'main-prepublication'
    || value.identity?.head !== candidate.sourceCommit || String(value.identity?.run) !== String(candidate.checks.runId)
    || Number(value.identity?.attempt) !== candidate.checks.attempt || !Array.isArray(value.missingOrFailed) || value.missingOrFailed.length
    || !Array.isArray(value.requiredUnits) || !value.requiredUnits.length || !value.results || typeof value.results !== 'object') throw new Error('publication checks do not prove the original necessary plan')
  const keys = value.requiredUnits.map(unit => `${unit.platform}:${unit.key}`)
  if (new Set(keys).size !== keys.length || Object.keys(value.results).some(key => !keys.includes(key))) throw new Error('publication check membership differs')
  for (const unit of value.requiredUnits) {
    const result = value.results[`${unit.platform}:${unit.key}`]
    if (!digest(unit.fingerprint) || !result || result.fingerprint !== unit.fingerprint || result.complete !== true || result.status !== 'passed'
      || result.filtered || result.scenarios?.some(item => item.status !== 'passed')) throw new Error('publication necessary check is missing or incomplete')
  }
}
exports.readPublicationEvidence = async (candidate, read) => {
  const registry = candidate.catalog.reference.registry, load = catalogArchiveReader(read)
  const json = async reference => {
    exports.checkedPublicationEvidenceRef(reference, registry)
    const bytes = await load(reference.sha256, reference.reference)
    if (bytes.length > 8 * 1024 * 1024 || hash(bytes) !== reference.sha256) throw new Error('publication evidence archive digest differs')
    return JSON.parse(bytes.toString('utf8'))
  }
  const root = await json(candidate.evidence)
  if (!root || Object.keys(root).sort().join() !== 'checks,files,publication,schemaVersion,sourceCommit' || root.schemaVersion !== 1
    || root.sourceCommit !== candidate.sourceCommit || !same(root.checks, candidate.checks) || !same(root.publication, candidate.publication)
    || !Array.isArray(root.files) || !same(root.files.map(file => file?.name).sort(), names)) throw new Error('publication evidence identity or inventory differs')
  const files = {}
  let total = 0
  for (const file of root.files) {
    if (Object.keys(file).sort().join() !== 'chunks,name,sha256,size' || !digest(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 1
      || !Array.isArray(file.chunks) || !file.chunks.length || file.chunks.length > 256) throw new Error('invalid publication evidence file')
    total += file.size
    if (total > 256 * 1024 * 1024 || file.name !== 'source.tar.gz' && file.size > 32 * 1024 * 1024) throw new Error('publication evidence exceeds read budget')
    const chunks = []
    let size = 0
    for (const reference of file.chunks) {
      const blob = await json(reference)
      if (!blob || Object.keys(blob).sort().join() !== 'base64,schemaVersion' || blob.schemaVersion !== 1 || typeof blob.base64 !== 'string') throw new Error('invalid publication evidence chunk')
      const bytes = Buffer.from(blob.base64, 'base64')
      if (!bytes.length || bytes.length > 2 * 1024 * 1024 || bytes.toString('base64') !== blob.base64) throw new Error('invalid publication evidence chunk encoding')
      size += bytes.length
      if (size > file.size) throw new Error('publication evidence size differs')
      chunks.push(bytes)
    }
    const bytes = Buffer.concat(chunks)
    if (bytes.length !== file.size || hash(bytes) !== file.sha256) throw new Error('publication evidence file digest differs')
    files[file.name] = bytes
  }
  exports.assertPublicationDocuments(files, candidate)
  return files
}

exports.assertPublicationDocuments = (files, candidate) => {
  if (hash(files['plan.json']) !== candidate.publication.planSha256 || hash(files['receipt.json']) !== candidate.publication.receiptSha256) throw new Error('publication evidence differs from the original plan or receipt')
  const plan = JSON.parse(files['plan.json']), receipt = JSON.parse(files['receipt.json'])
  const combinationIdentity = plan.existingCombinationId
    ? plan.existingCombinationId === candidate.combination.id
    : plan.operationKey === candidate.combination.operationKey
  if (plan.sourceCommit !== candidate.sourceCommit || !combinationIdentity
    || receipt.combination?.id !== candidate.combination.id || !same(receipt.combination, candidate.combination)
    || receipt.runId !== candidate.publication.runId || receipt.attempt !== candidate.publication.attempt) throw new Error('publication evidence plan or receipt identity differs')
  exports.assertPublicationCheckEvidence(JSON.parse(files['checks.json']), candidate)
}
