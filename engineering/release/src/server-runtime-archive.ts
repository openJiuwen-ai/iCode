// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedDockerImageArchivePlatform } from './docker-image-archive.js'

export interface ServerRuntime {
  schemaVersion: 1
  version: string
  contract: 'server-runtime-v1'
  images: Record<'x64' | 'arm64', { image: string; archive: string; sha256: string }>
}
export async function runtimeFileSha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
export async function readServerRuntime(directory: string, version: string): Promise<ServerRuntime> {
  if (!(await lstat(join(directory, 'runtime.json'))).isFile()) throw new Error('runtime metadata must be a regular file')
  const value = JSON.parse(await readFile(join(directory, 'runtime.json'), 'utf8')) as ServerRuntime
  if (value.schemaVersion !== 1 || value.version !== version || value.contract !== 'server-runtime-v1'
    || !value.images || Object.keys(value.images).sort().join() !== 'arm64,x64') throw new Error('invalid server runtime contract')
  for (const arch of ['x64', 'arm64'] as const) {
    const image = value.images[arch], archive = arch === 'x64' ? 'image.tar' : 'image-arm64.tar'
    if (!(await lstat(join(directory, archive))).isFile()) throw new Error('runtime image archive must be a regular file')
    if (!image || !/^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(image.image) || image.archive !== archive
      || !/^[a-f0-9]{64}$/.test(image.sha256) || await runtimeFileSha256(join(directory, archive)) !== image.sha256) throw new Error(`server runtime image integrity mismatch: ${arch}`)
    await checkedDockerImageArchivePlatform(join(directory, archive), `linux-${arch}`)
  }
  return value
}
export function unpackServerRuntime(archive: string, directory: string): void {
  const names = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 16 * 1024 }).trim().split('\n').sort()
  if (names.join() !== ['image-arm64.tar', 'image.tar', 'runtime.json'].join()) throw new Error('invalid infrastructure runtime archive inventory')
  execFileSync('unzip', ['-q', archive, '-d', directory])
}

export async function assembleServerRuntimeArchive(directory: string, archive: string, version: string,
  inputs: Record<'x64' | 'arm64', { image: string; archive: string }>): Promise<ServerRuntime> {
  if (process.version !== 'v24.14.1') throw new Error('runtime assembly requires Node 24.14.1')
  if (!/^This is Zip 3\.0 /m.test(execFileSync('zip', ['-v'], { encoding: 'utf8' }))) throw new Error('runtime assembly requires Zip 3.0')
  await mkdir(directory)
  const images = {} as ServerRuntime['images']
  for (const arch of ['x64', 'arm64'] as const) {
    const source = inputs[arch], name = arch === 'x64' ? 'image.tar' : 'image-arm64.tar'
    if (!source.image || !source.archive) throw new Error('new infrastructure runtime requires both native image archives')
    await copyFile(source.archive, join(directory, name))
    images[arch] = { image: source.image, archive: name, sha256: await runtimeFileSha256(source.archive) }
  }
  const runtime: ServerRuntime = { schemaVersion: 1, version, contract: 'server-runtime-v1', images }
  await writeFile(join(directory, 'runtime.json'), JSON.stringify(runtime))
  await readServerRuntime(directory, version)
  for (const name of await readdir(directory)) await utimes(join(directory, name), new Date(0), new Date(0))
  execFileSync('zip', ['-X', '-q', archive, 'runtime.json', 'image.tar', 'image-arm64.tar'], { cwd: directory })
  return runtime
}
