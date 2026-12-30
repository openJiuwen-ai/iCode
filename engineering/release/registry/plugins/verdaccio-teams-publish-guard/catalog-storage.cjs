// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { createHash } = require('node:crypto')
const { open, mkdir, readFile, rename, rm } = require('node:fs/promises')
const { dirname, join, resolve } = require('node:path')
const { checkedCatalogCommitPointer } = require('./catalog-batches.cjs')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

exports.catalogHeadStore = config => {
  if (typeof config.storage !== 'string' || typeof config.self_path !== 'string') throw new Error('bounded catalog requires an explicit local storage owner')
  const directory = join(resolve(dirname(config.self_path), config.storage), '.teams-publication')
  const filename = join(directory, 'head.json'), transaction = join(directory, 'transaction.json')
  const readJson = async path => {
    let bytes
    try { bytes = await readFile(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    if (bytes.length > 16 * 1024) throw new Error('stored catalog pointer exceeds budget')
    return JSON.parse(bytes.toString('utf8'))
  }
  const state = async () => {
    const head = await readJson(filename), intent = await readJson(transaction)
    if (head) checkedCatalogCommitPointer(head)
    if (intent) {
      if (Object.keys(intent).sort().join() !== 'next,previous' || intent.previous !== null && !intent.previous) throw new Error('invalid catalog transaction')
      checkedCatalogCommitPointer(intent.next)
      if (intent.previous !== null) checkedCatalogCommitPointer(intent.previous)
      if (intent.next.generation !== (intent.previous?.generation ?? 0) + 1) throw new Error('invalid catalog transaction generation')
    }
    return { head, intent }
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const read = async () => {
    await ready()
    const head = await readJson(filename)
    if (head) return checkedCatalogCommitPointer(head)
    if (await readJson(transaction)) throw new Error('catalog visibility pointer is missing; resume its fixed publication transaction')
    return null
  }
  const atomic = async (path, value) => {
    const temporary = `${path}.pending`
    const handle = await open(temporary, 'w', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    try {
      await rename(temporary, path)
      const parent = await open(directory, 'r')
      try { await parent.sync() } finally { await parent.close() }
    } finally { await rm(temporary, { force: true }) }
  }
  const initialization = (async () => {
    const { head, intent } = await state()
    if (!intent || same(head, intent.next)) return
    if (!same(head, intent.previous)) throw new Error('catalog transaction baseline is corrupt')
    await atomic(filename, intent.next)
  })().then(() => ({ ok: true }), error => ({ ok: false, error }))
  const ready = async () => {
    const result = await initialization
    if (!result.ok) throw result.error
  }
  const baseline = async pointer => {
    await ready()
    const { head, intent } = await state()
    const pending = intent && !same(intent.next, head)
    if (pending && !same(pointer, intent.next)) throw Object.assign(new Error('another fixed catalog transaction requires recovery'), { status: 409 })
    if (pending && head !== null && !same(head, intent.previous)) throw new Error('catalog transaction baseline is corrupt')
    return pending ? intent.previous : head
  }
  const write = async (expected, pointer) => {
    checkedCatalogCommitPointer(pointer)
    if (!same(await baseline(pointer), expected)) throw Object.assign(new Error('catalog base changed'), { status: 409 })
    await mkdir(directory, { recursive: true })
    const owner = await open(dirname(directory), 'r')
    try { await owner.sync() } finally { await owner.close() }
    await atomic(transaction, { previous: expected, next: pointer })
    await atomic(filename, pointer)
  }
  return { read, baseline, write }
}

exports.catalogArchives = (storage, registry, { tarFile, streamBytes }) => {
  const packageMetadata = async name => {
    const owner = storage.localStorage.storagePlugin.getPackageStorage(name)
    if (!owner) throw new Error('catalog archive has no local storage owner')
    const metadata = await new Promise((resolve, reject) => owner.readPackage(name, (error, value) => error ? reject(error) : resolve(value)))
    return { owner, metadata }
  }
  const filenameOf = dist => {
    if (!dist || typeof dist.tarball !== 'string' || !/^https?:\/\//.test(dist.tarball)) throw new Error('invalid stored catalog tarball')
    const filename = decodeURIComponent(new URL(dist.tarball).pathname.split('/').pop())
    if (!/^[A-Za-z0-9._-]+\.tgz$/.test(filename)) throw new Error('invalid catalog archive filename')
    return filename
  }
  const read = async (id, reference, kind) => {
    const componentId = `catalog-${kind}-${id}`, version = kind === 'record' ? '1.0.0' : `0.0.0-c${id}`
    const filename = kind === 'record' ? 'records.json' : 'catalog.json'
    if (!reference || reference.name !== `@icode-teams/installation-${componentId}` || reference.version !== version
      || reference.releaseFormat !== 2 || reference.registry !== registry) throw new Error('invalid catalog archive reference')
    const { owner, metadata } = await packageMetadata(reference.name), dist = metadata?.versions?.[version]?.dist
    const storedFilename = filenameOf(dist), url = new URL(reference.tarball), origin = new URL(registry)
    if (dist.integrity !== reference.integrity || url.origin !== origin.origin || !url.pathname.startsWith(origin.pathname)
      || url.username || url.password || url.search || url.hash || decodeURIComponent(url.pathname.split('/').pop()) !== storedFilename) throw new Error('stored catalog archive identity differs')
    const archive = await streamBytes(owner.readTarball(storedFilename))
    if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== reference.integrity) throw new Error('stored catalog archive integrity differs')
    const paths = ['package', 'package/package.json', 'package/payload', `package/payload/${filename}`]
    const manifest = JSON.parse((await tarFile(archive, 'package/package.json', paths)).toString('utf8'))
    const body = await tarFile(archive, `package/payload/${filename}`, paths)
    const expectedMetadata = { kind: 'installation', componentId, version, platform: 'universal', filename }
    const files = manifest.teamsArtifact?.files
    if (manifest.name !== reference.name || manifest.version !== version || manifest.teamsArtifact?.schemaVersion !== 1
      || manifest.teamsArtifact.releaseFormat !== 2 || JSON.stringify(manifest.teamsArtifact.metadata) !== JSON.stringify(expectedMetadata)
      || files?.length !== 1 || files[0].path !== filename || files[0].sha256 !== id || hash(body) !== id
      || !Number.isInteger(files[0].mode) || files[0].mode < 0 || files[0].mode > 0o777) throw new Error('catalog archive inventory or metadata differs')
    return body
  }
  return {
    readRecord: (id, reference) => read(id, reference, 'record'),
    readCommit: pointer => read(pointer.id, pointer.reference, 'commit'),
    existingRecord: async (id, bytes) => {
      const name = `@icode-teams/installation-catalog-record-${id}`
      const { metadata } = await packageMetadata(name), dist = metadata?.versions?.['1.0.0']?.dist
      const reference = { registry, name, version: '1.0.0', integrity: dist?.integrity,
        tarball: new URL(`${name}/-/${filenameOf(dist)}`, registry).href, releaseFormat: 2 }
      if (!(await read(id, reference, 'record')).equals(bytes)) throw new Error('catalog transition archive differs')
      return reference
    },
  }
}
