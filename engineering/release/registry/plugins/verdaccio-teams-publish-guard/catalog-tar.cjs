// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { gunzipSync } = require('node:zlib')
const { decode, decodeLongPath, decodePax } = require('tar-stream/headers.js')

exports.tarFile = async (archive, wanted, allowedPaths, maxOutputLength = 16 * 1024 * 1024) => {
  const raw = gunzipSync(archive, { maxOutputLength })
  const paths = new Map()
  let entries = 0, components = 0
  const invalid = () => new Error('npm catalog tar requires unique canonical package paths and regular files')
  let result, override
  let offset = 0
  while (offset + 512 <= raw.length) {
    const block = raw.subarray(offset, offset + 512)
    const entry = decode(block, 'utf-8')
    if (!entry) break
    offset += 512
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > raw.length - offset || entry.linkname || entry.name.includes('\\')) throw invalid()
    const data = raw.subarray(offset, offset + entry.size)
    offset += Math.ceil(entry.size / 512) * 512
    if (entry.type === 'pax-header' || entry.type === 'gnu-long-path') {
      if (override !== undefined || !entry.size || entry.size > 1024 * 1024) throw invalid()
      if (entry.type === 'gnu-long-path') override = decodeLongPath(data, 'utf-8')
      else {
        let cursor = 0
        const keys = new Set()
        while (cursor < data.length) {
          const space = data.indexOf(32, cursor)
          const length = Number(data.toString('utf8', cursor, space))
          if (!Number.isSafeInteger(length) || length <= space - cursor + 3 || space <= cursor
            || String(length) !== data.toString('utf8', cursor, space) || data[cursor + length - 1] !== 10) throw invalid()
          const separator = data.indexOf(61, space + 1)
          if (separator <= space + 1 || separator >= cursor + length - 1) throw invalid()
          const key = data.toString('utf8', space + 1, separator)
          if (keys.has(key) || key === 'linkpath' || key.startsWith('GNU.sparse')) throw invalid()
          keys.add(key)
          cursor += length
        }
        override = decodePax(data)
      }
      continue
    }
    const directory = entry.type === 'directory'
    if (directory ? entry.size !== 0 : entry.type !== 'file') throw invalid()
    if (override?.size !== undefined && override.size !== String(entry.size)) throw invalid()
    const name = typeof override === 'string' ? override : override?.path ?? entry.name
    override = undefined
    const path = directory ? name.replace(/\/$/, '') : name
    const parts = path.split('/')
    if (path.length > 4096 || parts.length > 256 || /[\\:\0\ufffd]/u.test(path) || parts.some(part => !part || part === '.' || part === '..')
      || !(path === 'package' && directory) && !path.startsWith('package/') || ++entries > 20_000
      || allowedPaths && !allowedPaths.includes(path)) throw invalid()
    let children = paths
    for (const [index, part] of parts.entries()) {
      const key = part.normalize('NFC').toUpperCase()
      const explicit = index === parts.length - 1
      let node = children.get(key)
      if (!node) {
        if (++components > 100_000) throw invalid()
        node = { part, children: directory || !explicit ? new Map() : undefined }
        children.set(key, node)
      } else if (node.part !== part || !node.children || explicit && (node.explicit || !directory)) throw invalid()
      if (explicit) node.explicit = true
      children = node.children
    }
    if (path === wanted && !directory) result = data
  }
  if (override !== undefined || raw.length % 512 || raw.length - offset < 1024 || raw.subarray(offset).some(byte => byte !== 0)) throw invalid()
  if (!result) throw new Error(`npm catalog tar is missing ${wanted}`)
  return Buffer.from(result)
}
