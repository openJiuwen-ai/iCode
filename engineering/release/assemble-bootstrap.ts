// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeLocal } from '../../observability/telemetry/src/observe-local.js'
import { checkedClientPlatformBom, checkedClientPlatformArtifactPaths, clientPlatformIds } from './contracts/client-platform.js'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'

interface Artifact { componentId: string; version: string; files: Record<string, string> }

const componentIds = clientPlatformIds
const platformRunnerPrefix = /^deploy\/(linux|win32|darwin)-(x64|arm64)\//

export interface AssembleBootstrapAppOptions {
  deployOnly?: boolean
  platform?: NodeJS.Platform
  arch?: string
}

function shouldEmitFile(name: string, options?: AssembleBootstrapAppOptions): boolean {
  if (options?.deployOnly && !name.startsWith('deploy/')) return false
  if (options?.platform && options?.arch) {
    const match = platformRunnerPrefix.exec(name)
    if (match && (match[1] !== options.platform || match[2] !== options.arch)) return false
  }
  return true
}

export async function assembleBootstrapApp(distRoot: string, appRoot: string, expectedVersion?: string, options?: AssembleBootstrapAppOptions) {
  return observeLocal(distRoot, 'client.bootstrap.assemble', {}, async operation => {
  const bom = checkedClientPlatformBom(JSON.parse(await readFile(join(distRoot, 'platform/bom.json'), 'utf8')))
  if (bom.product !== 'icode-teams-client' || typeof bom.version !== 'string' || !bom.version) throw new Error('invalid client platform BOM')
  if (expectedVersion !== undefined && bom.version !== expectedVersion) throw new Error(`bootstrap version ${expectedVersion} does not match BOM ${bom.version}`)

  const files = new Map<string, Buffer>()
  for (const componentId of componentIds) {
    const artifact = JSON.parse(await readFile(join(distRoot, `components/${componentId}/artifact.json`), 'utf8')) as Artifact
    if (artifact.componentId !== componentId || artifact.version !== bom.components.find(item => item.componentId === componentId)!.version || !artifact.files || Array.isArray(artifact.files) || typeof artifact.files !== 'object') {
      throw new Error(`invalid ${componentId} artifact`)
    }
    checkedClientPlatformArtifactPaths(componentId, artifact.files)
    for (const [name, encoded] of Object.entries(artifact.files)) {
      if (!name || name.includes('\\') || posix.isAbsolute(name) || posix.normalize(name) !== name || name.split('/').some(part => part === '.' || part === '..')) throw new Error(`invalid bootstrap path: ${name}`)
      if (files.has(name)) throw new Error(`bootstrap components overlap: ${name}`)
      if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error(`invalid bootstrap file encoding: ${name}`)
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.toString('base64') !== encoded) throw new Error(`invalid bootstrap file encoding: ${name}`)
      files.set(name, bytes)
    }
  }

  operation.event('client.bootstrap.ownership_verified', { version: bom.version, components: bom.components.length, files: files.size })
  await rm(appRoot, { recursive: true, force: true })
  const emitted: string[] = []
  for (const [name, contents] of files) {
    if (!shouldEmitFile(name, options)) continue
    const output = join(appRoot, 'dist', name)
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, contents)
    emitted.push(name)
  }
  operation.event('client.bootstrap.assembled', { version: bom.version, components: bom.components.length, files: emitted.length })
  return { version: bom.version, files: emitted.sort() }
  })
}
