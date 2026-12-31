// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { LocalDatabase } = require('@verdaccio/local-storage-legacy')
const { createHash, randomUUID } = require('node:crypto')
const { mkdir, open, readFile, readdir, rename, rm } = require('node:fs/promises')
const { dirname, join, resolve } = require('node:path')

function searchablePackage(name) {
  return !name.startsWith('@teams-private-') && !/^@icode-teams\/installation-catalog-(record|commit)-[a-f0-9]{64}$/.test(name)
}

class TeamsLocalStorage extends LocalDatabase {
  constructor(_options, { config, logger }) {
    super(config, logger)
    if (this.locked || !Array.isArray(this.data.list)) throw new Error('legacy package index is unavailable')
    this.legacyNames = new Set(this.data.list)
    this.indexDirectory = join(resolve(dirname(config.self_path), config.storage), '.teams-package-index')
    this.boundedPackageIndex = 'names-v1'
  }
  entryPath(name) {
    if (typeof name !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || name.length > 214) throw new Error('invalid package index name')
    const key = createHash('sha256').update(name).digest('hex')
    return join(this.indexDirectory, key.slice(0, 2), `${key}.json`)
  }
  async readEntry(name) {
    let bytes
    try { bytes = await readFile(this.entryPath(name)) } catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
    if (bytes.length > 1024) throw new Error('package name entry exceeds budget')
    const value = JSON.parse(bytes.toString('utf8'))
    if (!value || Object.keys(value).sort().join() !== 'name,present' || value.name !== name || typeof value.present !== 'boolean') throw new Error('package name entry identity differs')
    return value.present
  }
  async setEntry(name, present) {
    const previous = await this.readEntry(name)
    if ((previous ?? this.legacyNames.has(name)) === present) return
    const file = this.entryPath(name), directory = dirname(file)
    await mkdir(directory, { recursive: true })
    for (const parent of [this.indexDirectory, dirname(this.indexDirectory)]) {
      const owner = await open(parent, 'r')
      try { await owner.sync() } finally { await owner.close() }
    }
    const temporary = `${file}.${randomUUID()}.pending`, handle = await open(temporary, 'wx', 0o600)
    try {
      try { await handle.writeFile(JSON.stringify({ name, present })); await handle.sync() } finally { await handle.close() }
      await rename(temporary, file)
      const owner = await open(directory, 'r')
      try { await owner.sync() } finally { await owner.close() }
    } finally { await rm(temporary, { force: true }) }
  }
  add(name, callback) { this.setEntry(name, true).then(() => callback(null), callback) }
  remove(name, callback) { this.setEntry(name, false).then(() => callback(null), callback) }
  get(callback) {
    void (async () => {
      const names = new Set([...this.legacyNames].filter(searchablePackage))
      let buckets
      try { buckets = await readdir(this.indexDirectory) } catch (error) { if (error.code === 'ENOENT') return [...names]; throw error }
      for (const bucket of buckets) {
        if (!/^[a-f0-9]{2}$/.test(bucket)) throw new Error('invalid package index bucket')
        for (const filename of await readdir(join(this.indexDirectory, bucket))) {
          if (filename.endsWith('.pending')) continue
          if (!/^[a-f0-9]{64}\.json$/.test(filename)) throw new Error('invalid package index filename')
          const path = join(this.indexDirectory, bucket, filename), bytes = await readFile(path)
          if (bytes.length > 1024) throw new Error('package name entry exceeds budget')
          const value = JSON.parse(bytes.toString('utf8'))
          if (this.entryPath(value?.name) !== path) throw new Error('package name entry path differs')
          if (await this.readEntry(value.name) && searchablePackage(value.name)) names.add(value.name)
          else names.delete(value.name)
        }
      }
      return [...names].sort()
    })().then(names => callback(null, names), callback)
  }
}

exports.TeamsLocalStorage = TeamsLocalStorage
exports.default = TeamsLocalStorage
