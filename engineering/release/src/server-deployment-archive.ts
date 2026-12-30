// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { copyFile, lstat, mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runtimeFileSha256 } from './server-runtime-archive.js'

const files = ['compose.yaml', 'icode-teams-updater@.service', 'install-server.js', 'install-updater.js', 'server-updater.js'] as const
const inventory = [...files, 'server-deployment.json'].sort()
export interface ServerDeployment {
  schemaVersion: 1
  version: string
  contract: 'server-deployment-v1'
  serverRuntime: 'server-runtime-v1'
  files: Record<typeof files[number], string>
}

export async function readServerDeployment(directory: string, version: string): Promise<ServerDeployment> {
  if ((await readdir(directory)).sort().join() !== inventory.join()) throw new Error('invalid server deployment inventory')
  for (const name of inventory) if (!(await lstat(join(directory, name))).isFile()) throw new Error('server deployment entries must be regular files')
  const value = JSON.parse(await readFile(join(directory, 'server-deployment.json'), 'utf8')) as ServerDeployment
  if (!value || Object.keys(value).sort().join() !== 'contract,files,schemaVersion,serverRuntime,version'
    || value.schemaVersion !== 1 || value.version !== version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)
    || value.contract !== 'server-deployment-v1' || value.serverRuntime !== 'server-runtime-v1'
    || !value.files || Object.keys(value.files).sort().join() !== files.join()) throw new Error('invalid server deployment contract')
  for (const name of files) if (!/^[a-f0-9]{64}$/.test(value.files[name])
    || await runtimeFileSha256(join(directory, name)) !== value.files[name]) throw new Error(`server deployment integrity mismatch: ${name}`)
  return value
}

export function unpackServerDeployment(archive: string, directory: string): void {
  const names = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 16 * 1024 }).trim().split('\n').sort()
  if (names.join() !== inventory.join()) throw new Error('invalid server deployment archive inventory')
  execFileSync('unzip', ['-q', archive, '-d', directory])
}

export async function assembleServerDeploymentArchive(directory: string, archive: string, version: string,
  inputs: Record<typeof files[number], string>): Promise<ServerDeployment> {
  if (process.version !== 'v24.14.1') throw new Error('server deployment assembly requires Node 24.14.1')
  if (!/^This is Zip 3\.0 /m.test(execFileSync('zip', ['-v'], { encoding: 'utf8' }))) throw new Error('server deployment assembly requires Zip 3.0')
  await mkdir(directory)
  const hashes = {} as ServerDeployment['files']
  for (const name of files) {
    if (!(await lstat(inputs[name])).isFile()) throw new Error('server deployment inputs must be regular files')
    await copyFile(inputs[name], join(directory, name))
    hashes[name] = await runtimeFileSha256(join(directory, name))
  }
  const materials: ServerDeployment = { schemaVersion: 1, version, contract: 'server-deployment-v1', serverRuntime: 'server-runtime-v1', files: hashes }
  await writeFile(join(directory, 'server-deployment.json'), JSON.stringify(materials))
  await readServerDeployment(directory, version)
  for (const name of inventory) await utimes(join(directory, name), new Date(0), new Date(0))
  execFileSync('zip', ['-X', '-q', archive, ...inventory], { cwd: directory })
  return materials
}
