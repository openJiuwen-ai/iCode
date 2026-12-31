// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientPlatformBom, isClientPlatformId } from '../contracts/client-platform.js'
import { clientBootstrapArchiveNames, hasValidClientBootstrapPlatforms, type ClientBootstrapPlatform } from '../contracts/client-install.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sha256 } from './releases.js'
import { checkedReleaseCombination } from './release-combination.js'
import type { ReleaseCombination } from '../contracts/release-combination.js'

export interface PublicationBatch {
  schemaVersion: 1
  scope: string
  version: string
  sourceCommit: string
  components: string[]
  componentVersions?: Record<string, string>
  combination?: ReleaseCombination
  files: Array<{ path: string; size: number; sha256: string }>
}
const digest = /^[a-f0-9]{64}$/
const version = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/
const component = /^(?:features\/)?[a-z0-9][a-z0-9-]{0,127}$/
export const batchComponentVersion = (batch: Pick<PublicationBatch, 'version' | 'componentVersions'>, id: string) => batch.componentVersions?.[id] ?? batch.version
export const batchBytes = (batch: PublicationBatch) => Buffer.from(JSON.stringify(batch))
export const batchRevision = (batch: PublicationBatch) => sha256(batchBytes(batch))

export function checkedPublicationBatch(value: unknown): PublicationBatch {
  const batch = value as PublicationBatch
  if (!batch || batch.schemaVersion !== 1 || !(['all', 'components', 'client-full', 'server-full', 'migration'].includes(batch.scope) || /^(?:[a-z0-9][a-z0-9-]*(?:=\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)?)(?:,[a-z0-9][a-z0-9-]*(?:=\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)?)*$/.test(batch.scope))
    || !version.test(batch.version) || !/^[a-f0-9]{40}$/.test(batch.sourceCommit) || !Array.isArray(batch.components) || !batch.components.length && !batch.combination
    || batch.components.some(id => !component.test(id)) || new Set(batch.components).size !== batch.components.length
    || !Array.isArray(batch.files) || !batch.files.length && !batch.combination || new Set(batch.files.map(file => file.path)).size !== batch.files.length) throw new Error('invalid publication batch')
  if (batch.componentVersions !== undefined && (!batch.componentVersions || typeof batch.componentVersions !== 'object' || Array.isArray(batch.componentVersions)
      || Object.entries(batch.componentVersions).some(([id, value]) => !batch.components.includes(id) || ['platform', 'bootstrap'].includes(id) || typeof value !== 'string' || !version.test(value)))) throw new Error('invalid batch component versions')
  if (batch.combination !== undefined) {
    checkedReleaseCombination(batch.combination)
    if (batch.combination.source.commit !== batch.sourceCommit || batch.combination.scope !== batch.scope
      || batch.combination.version !== undefined && batch.combination.version !== batch.version) throw new Error('batch combination identity mismatch')
    for (const id of batch.components) {
      const member = batch.combination.members.find(item => item.componentId === id)
      if (!member || member.publicationBatch !== undefined || member.version !== batchComponentVersion(batch, id) || member.source.commit !== batch.sourceCommit) throw new Error(`invalid new combination member: ${id}`)
    }
    for (const member of batch.combination.members) if (!batch.components.includes(member.componentId) && !member.publicationBatch) throw new Error(`unproved historical combination member: ${member.componentId}`)
  }
  for (const file of batch.files) {
    if (!file || typeof file.path !== 'string' || !/^(releases|sha256|client-sha256)\/[A-Za-z0-9._/-]+$/.test(file.path)
      || file.path.split('/').some(part => !part || part === '.' || part === '..') || !Number.isSafeInteger(file.size) || file.size < 0 || !digest.test(file.sha256)) throw new Error('invalid publication batch file')
    if (file.path.startsWith('releases/') && !batch.components.some(id => file.path.startsWith(`releases/${id}/${batchComponentVersion(batch, id)}/`))) throw new Error('batch release identity mismatch')
    if (!file.path.startsWith('releases/') && file.path.split('/')[1] !== file.sha256) throw new Error('batch blob identity mismatch')
  }
  for (const id of batch.components) {
    const name = id === 'platform' ? 'bom.json' : 'manifest.json'
    if (!batch.files.some(file => file.path === `releases/${id}/${batchComponentVersion(batch, id)}/${name}`)) throw new Error(`batch metadata missing: ${id}`)
  }
  return batch
}

async function fileProof(root: string, path: string) {
  let current = root
  for (const part of path.split('/')) {
    current = join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw new Error('publication links are not allowed')
  }
  const info = await lstat(current)
  if (!info.isFile()) throw new Error('publication entry is not a regular file')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(current)) hash.update(chunk)
  return { path, size: info.size, sha256: hash.digest('hex') }
}

export async function verifyHistoricalMember(root: string, member: ReleaseCombination['members'][number], options: { metadataOnly?: boolean } = {}) {
  const marker = `batches/${member.publicationBatch}.json`
  const markerProof = await fileProof(root, marker)
  if (markerProof.sha256 !== member.publicationBatch) throw new Error(`historical publication marker mismatch: ${member.componentId}`)
  const sourceBatch = checkedPublicationBatch(JSON.parse(await readFile(join(root, marker), 'utf8')))
  const id = member.componentId
  if (!sourceBatch.components.includes(id) || batchComponentVersion(sourceBatch, id) !== member.version) throw new Error(`historical release was not committed: ${id}@${member.version}`)
  const metadataPath = `releases/${id}/${member.version}/${id === 'platform' ? 'bom.json' : 'manifest.json'}`
  const committedProof = sourceBatch.files.find(file => file.path === metadataPath)
  const actualProof = await fileProof(root, metadataPath)
  if (!committedProof || committedProof.sha256 !== member.metadataSha256 || actualProof.sha256 !== member.metadataSha256 || actualProof.size !== committedProof.size) throw new Error(`historical metadata mismatch: ${id}@${member.version}`)
  const raw = JSON.parse(await readFile(join(root, metadataPath), 'utf8'))
  if (raw.version !== member.version || raw.componentId !== id && id !== 'platform' && id !== 'bootstrap') throw new Error(`historical identity mismatch: ${id}@${member.version}`)
  if (sourceBatch.sourceCommit !== member.source.commit) throw new Error(`historical source mismatch: ${id}@${member.version}`)
  if (id === 'platform') {
    const original = sourceBatch.combination?.members.find(item => item.componentId === id && item.version === member.version)
    if (!original || original.source.ref !== member.source.ref || original.source.commit !== member.source.commit || original.builtAt !== member.builtAt) throw new Error(`historical platform source is unproved: ${id}@${member.version}`)
  } else {
    if (raw.source?.commit !== member.source.commit || raw.source?.ref !== member.source.ref) throw new Error(`historical source mismatch: ${id}@${member.version}`)
    if (raw.builtAt !== member.builtAt) throw new Error(`historical build time mismatch: ${id}@${member.version}`)
  }
  if (JSON.stringify(raw.dependencies ?? []) !== JSON.stringify(member.dependencies)) throw new Error(`historical dependencies mismatch: ${id}@${member.version}`)
  if (id !== 'platform' && id !== 'bootstrap' && raw.hostApi !== member.hostApi) throw new Error(`historical host API mismatch: ${id}@${member.version}`)
  if (id !== 'platform' && id !== 'bootstrap') {
    if (raw.sha256 !== member.sha256 || typeof raw.artifact !== 'string') throw new Error(`historical artifact identity mismatch: ${id}@${member.version}`)
    if (options.metadataOnly) return
    const artifactPath = `releases/${id}/${member.version}/${raw.artifact}`
    const recorded = sourceBatch.files.find(file => file.path === artifactPath)
    const actual = await fileProof(root, artifactPath)
    if (!recorded || recorded.sha256 !== member.sha256 || actual.sha256 !== member.sha256 || actual.size !== recorded.size) throw new Error(`historical artifact checksum mismatch: ${id}@${member.version}`)
    const blob = await fileProof(root, `sha256/${member.sha256}`)
    if (blob.sha256 !== member.sha256 || blob.size !== actual.size) throw new Error(`historical blob checksum mismatch: ${id}@${member.version}`)
    if (isClientPlatformId(id) || raw.clientInstall !== undefined) {
      const client = await fileProof(root, `client-sha256/${member.sha256}`)
      if (client.sha256 !== member.sha256 || client.size !== actual.size) throw new Error(`historical client blob checksum mismatch: ${id}@${member.version}`)
    }
  } else {
    if (member.sha256 !== member.metadataSha256) throw new Error(`historical metadata identity mismatch: ${id}@${member.version}`)
    if (id === 'bootstrap') {
      if (options.metadataOnly) return
      const prefix = `releases/bootstrap/${member.version}/`
      const recorded = sourceBatch.files.filter(file => file.path.startsWith(prefix))
      if (!recorded.length || !raw.platforms || typeof raw.platforms !== 'object') throw new Error(`historical bootstrap proof is incomplete: ${member.version}`)
      for (const platform of Object.values(raw.platforms) as Array<{ files?: Record<string, { sha256: string; size: number }> }>) {
        if (!platform.files) throw new Error(`historical bootstrap files are missing: ${member.version}`)
        for (const proof of Object.values(platform.files)) {
          for (const namespace of ['sha256', 'client-sha256']) {
            const blob = await fileProof(root, `${namespace}/${proof.sha256}`)
            if (blob.sha256 !== proof.sha256 || blob.size !== proof.size) throw new Error(`historical bootstrap blob mismatch: ${member.version}`)
          }
        }
      }
      for (const proof of recorded) {
        const actual = await fileProof(root, proof.path)
        if (actual.sha256 !== proof.sha256 || actual.size !== proof.size) throw new Error(`historical bootstrap file mismatch: ${proof.path}`)
      }
    }
  }
}

export async function preparePublicationBatch(root: string, input: Omit<PublicationBatch, 'schemaVersion' | 'files'>): Promise<PublicationBatch> {
  return publicationEvidence(root, 'publication.prepare', async operation => {
    if (!version.test(input.version) || !input.components.length && !input.combination || input.components.some(id => !component.test(id))) throw new Error('invalid batch selection')
    if (input.componentVersions !== undefined && (!input.componentVersions || typeof input.componentVersions !== 'object' || Array.isArray(input.componentVersions)
      || Object.entries(input.componentVersions).some(([id, value]) => !input.components.includes(id) || ['platform', 'bootstrap'].includes(id) || typeof value !== 'string' || !version.test(value)))) throw new Error('invalid batch component versions')
    const componentVersions = { ...input.componentVersions }
    if (input.components.includes('platform')) {
      const bom = checkedClientPlatformBom(JSON.parse(await readFile(join(root, `releases/platform/${input.version}/bom.json`), 'utf8')))
      if (bom.version !== input.version) throw new Error('publication BOM version mismatch')
      for (const item of bom.components) {
        if (!input.components.includes(item.componentId) && !input.combination?.members.some(member => member.componentId === item.componentId && member.version === item.version && member.publicationBatch)) throw new Error('publication batch omits a BOM component')
        if (componentVersions[item.componentId] !== undefined && componentVersions[item.componentId] !== item.version) throw new Error('publication component selection conflicts with BOM')
        if (input.components.includes(item.componentId)) componentVersions[item.componentId] = item.version
      }
    }
    input = { ...input, ...(Object.keys(componentVersions).length ? { componentVersions } : {}) }
    const files: PublicationBatch['files'] = []
    const visit = async (path: string) => {
      const info = await lstat(join(root, path))
      if (info.isSymbolicLink()) throw new Error('publication links are not allowed')
      if (info.isDirectory()) for (const name of (await readdir(join(root, path))).sort()) await visit(`${path}/${name}`)
      else files.push(await fileProof(root, path))
    }
    for (const id of [...input.components].sort()) await visit(`releases/${id}/${batchComponentVersion(input, id)}`)
    const addBlob = async (namespace: string, expected: { sha256: string; size?: number }) => {
      const path = `${namespace}/${expected.sha256}`
      if (files.some(file => file.path === path)) return
      const proof = await fileProof(root, path)
      if (proof.sha256 !== expected.sha256 || expected.size !== undefined && proof.size !== expected.size) throw new Error('publication blob verification failed')
      files.push(proof)
    }
    for (const id of input.components) {
      const path = `releases/${id}/${batchComponentVersion(input, id)}/${id === 'platform' ? 'bom.json' : 'manifest.json'}`
      const raw = JSON.parse(await readFile(join(root, path), 'utf8'))
      const member = input.combination?.members.find(item => item.componentId === id)
      if (input.combination && (!member || member.publicationBatch !== undefined || member.version !== batchComponentVersion(input, id))) throw new Error(`new combination member missing: ${id}`)
      if (member) {
        const metadata = files.find(file => file.path === path)
        if (!metadata || metadata.sha256 !== member.metadataSha256 || member.sha256 !== (id === 'platform' || id === 'bootstrap' ? metadata.sha256 : raw.sha256)
          || (raw.source?.commit !== undefined && raw.source.commit !== member.source.commit)
          || (raw.builtAt !== undefined && raw.builtAt !== member.builtAt)
          || (id !== 'platform' && id !== 'bootstrap' && raw.hostApi !== member.hostApi)
          || JSON.stringify(raw.dependencies ?? []) !== JSON.stringify(member.dependencies)) throw new Error(`new combination member mismatch: ${id}`)
      }
      if (raw.version !== batchComponentVersion(input, id)) throw new Error('publication version mismatch')
      if (id !== 'platform' && (raw.source?.commit !== undefined || input.scope !== 'migration') && raw.source?.commit !== input.sourceCommit) throw new Error('publication source commit mismatch')
      if (id !== 'platform' && id !== 'bootstrap' && !id.startsWith('features/') && raw.componentId !== id) throw new Error('publication component identity mismatch')
      if (id === 'bootstrap') {
        if (!raw.platforms || !hasValidClientBootstrapPlatforms(Object.keys(raw.platforms))) throw new Error('incomplete bootstrap platforms')
        for (const [platform, value] of Object.entries(raw.platforms as Record<string, { files: Record<string, unknown> }>)) {
          if (!value.files) throw new Error('incomplete bootstrap files')
          clientBootstrapArchiveNames(platform as ClientBootstrapPlatform, value.files)
        }
        for (const [platform, entry] of Object.entries(raw.platforms as Record<string, { files: Record<string, { sha256: string; size: number }> }>)) for (const [name, proof] of Object.entries(entry.files)) {
          const file = files.find(file => file.path === `releases/bootstrap/${input.version}/${platform}/${name}`)
          if (!file || file.sha256 !== proof.sha256 || file.size !== proof.size) throw new Error('bootstrap batch checksum mismatch')
          await addBlob('sha256', proof); await addBlob('client-sha256', proof)
        }
      } else if (id.startsWith('features/')) {
        const contract = files.find(file => file.path === `releases/${id}/${batchComponentVersion(input, id)}/${raw.contract.artifact}`)
        if (!contract || contract.sha256 !== raw.contract.sha256) throw new Error('feature contract checksum mismatch')
      } else if (id !== 'platform') {
        const artifact = files.find(file => file.path === `releases/${id}/${batchComponentVersion(input, id)}/${raw.artifact}`)
        if (!artifact || artifact.sha256 !== raw.sha256 || raw.size !== undefined && artifact.size !== raw.size) throw new Error('release batch checksum mismatch')
        await addBlob('sha256', raw)
        if (raw.clientInstall !== undefined || isClientPlatformId(id)) await addBlob('client-sha256', raw)
      }
    }
    for (const member of input.combination?.members ?? []) if (member.publicationBatch) await verifyHistoricalMember(root, member)
    for (const runtime of input.combination?.runtimes ?? []) {
      const proof = await fileProof(root, `client-sha256/${runtime.sha256}`)
      if (proof.sha256 !== runtime.sha256 || proof.size !== runtime.size) throw new Error(`combination runtime checksum mismatch: ${runtime.platform}`)
    }
    const batch = checkedPublicationBatch({ schemaVersion: 1, ...input, components: [...input.components].sort(), files: files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) })
    operation.event('publication.prepared', { revision: batchRevision(batch), scope: batch.scope, releaseVersion: batch.version, components: batch.components.length, files: batch.files.length })
    return batch
  })
}

export async function verifyPublicationBatch(root: string, batch: PublicationBatch) {
  return publicationEvidence(root, 'publication.verify', async operation => {
    checkedPublicationBatch(batch)
    for (const file of batch.files) {
      const actual = await fileProof(root, file.path)
      if (actual.size !== file.size || actual.sha256 !== file.sha256) throw new Error(`publication file checksum mismatch: ${file.path}`)
    }
    operation.event('publication.verified', { revision: batchRevision(batch), files: batch.files.length })
  })
}


import { publicationEvidence } from './publication-evidence.js'
