// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'
import { readTarGzipTextFiles } from '../../../framework/shared/archive/safe-tar.js'
import { deliveryPolicy } from '../../security/delivery-dependencies.js'

const limit = 512 * 1024 * 1024

function zipManifests(bytes: Buffer) {
  let expanded = 0
  const files = unzipSync(bytes, { filter(entry) {
    if (!entry.name.endsWith('/package.json')) return false
    expanded += entry.originalSize
    if (expanded > limit) throw new Error('Runtime package metadata exceeds extraction limit')
    return true
  } })
  return new Map(Object.entries(files).map(([path, data]) => [path, Buffer.from(data).toString('utf8')]))
}

export async function checkNodeRuntime(file: string) {
  const bytes = await readFile(file)
  const manifests = file.endsWith('.zip')
    ? zipManifests(bytes)
    : readTarGzipTextFiles(bytes, path => path.endsWith('/package.json'), limit)
  deliveryPolicy(resolve(import.meta.dirname, '../../..')).checkManifests(manifests, true)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  for (const file of process.argv.slice(2)) await checkNodeRuntime(file)
}
