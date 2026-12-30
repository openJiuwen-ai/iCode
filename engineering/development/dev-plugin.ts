// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { watch } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { packPlugin } from '../release/build/plugin.js'
import { buildServerReleaseManifest, parseDevPluginArgs, parsePluginArtifact } from './extension-plugins.js'
import {
  loadLocalBusinessToken,
  loadLocalBusinessUrl,
  loadLocalCoreUrl,
  loadLocalCredential,
} from './local-credential.js'

const parsed = parseDevPluginArgs(process.argv.slice(2))
const root = resolve(process.env.ICODE_DEV_BUNDLE_DIR ?? '.demo-data/dev-bundles')
let running: Promise<void> | undefined
let pending = false
let stopping = false

async function applyClientArtifact(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
  directory: string,
  coreUrl: string,
  credential: string,
): Promise<void> {
  await mkdir(directory, { recursive: true })
  await Promise.all([
    writeFile(resolve(directory, 'manifest.json'), JSON.stringify(manifest, null, 2)),
    ...Object.entries(files).map(([name, contents]) => writeFile(resolve(directory, name), contents)),
  ])
  const response = await fetch(`${coreUrl}/api/bundles/apply`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ manifest, artifactPath: directory }),
  })
  if (!response.ok) throw new Error(`Core rejected development bundle (${response.status}): ${await response.text()}`)
}

async function applyFromPack(): Promise<void> {
  if (parsed.mode !== 'pack') throw new Error('Expected pack input')
  const credential = await loadLocalCredential()
  const coreUrl = await loadLocalCoreUrl()
  const version = `1.2.0-dev.hot.${Date.now()}`
  const directory = resolve(root, version)
  await mkdir(directory, { recursive: true })
  const packed = await packPlugin(parsed.input, version, resolve(directory, 'artifact.json'))
  if (packed.role !== 'client') throw new Error('development hot reload requires a Native client plugin')
  await applyClientArtifact(
    packed.artifact.manifest as unknown as Record<string, unknown>,
    packed.artifact.files,
    directory,
    coreUrl,
    credential,
  )
  console.log(JSON.stringify({ ok: true, componentId: packed.componentId, version }))
}

async function applyFromArtifact(): Promise<void> {
  if (parsed.mode !== 'artifact') throw new Error('Expected artifact input')
  const bytes = await readFile(parsed.artifactPath)
  const artifact = parsePluginArtifact(bytes.toString('utf8'), parsed.artifactPath)
  if (artifact.role === 'client') {
    const credential = await loadLocalCredential()
    const coreUrl = await loadLocalCoreUrl()
    const directory = resolve(root, `${artifact.componentId}-${Date.now()}-${randomBytes(4).toString('hex')}`)
    await applyClientArtifact(
      artifact.artifact.manifest as unknown as Record<string, unknown>,
      artifact.artifact.files,
      directory,
      coreUrl,
      credential,
    )
    console.log(JSON.stringify({ ok: true, role: 'client', componentId: artifact.componentId, version: artifact.version }))
    return
  }
  const businessUrl = await loadLocalBusinessUrl()
  const businessToken = await loadLocalBusinessToken()
  const release = buildServerReleaseManifest(artifact.artifact, bytes, 'local-development')
  const response = await fetch(`${businessUrl}/components/apply`, {
    method: 'POST',
    headers: { authorization: `Bearer ${businessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
  })
  if (!response.ok) throw new Error(`Service rejected development bundle (${response.status}): ${await response.text()}`)
  console.log(JSON.stringify({ ok: true, role: 'server', componentId: artifact.componentId, version: artifact.version }))
}

function reload(): Promise<void> {
  pending = true
  if (running) return running
  running = (async () => {
    do {
      pending = false
      if (parsed.mode === 'pack') await applyFromPack()
      else await applyFromArtifact()
    } while (pending && !stopping)
  })().finally(() => { running = undefined })
  return running
}

await reload()
if (!parsed.once) {
  let timer: NodeJS.Timeout | undefined
  const scheduleReload = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void reload().catch(error => {
      console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      process.exitCode = 1
    }), 100)
  }
  const watchTarget = parsed.mode === 'pack' ? dirname(parsed.input.module) : dirname(parsed.artifactPath)
  const artifactName = parsed.mode === 'artifact' ? basename(parsed.artifactPath) : undefined
  const watcher = watch(watchTarget, { recursive: parsed.mode === 'pack' }, (_event, filename) => {
    if (artifactName !== undefined && filename && basename(filename) !== artifactName) return
    scheduleReload()
  })
  const stop = () => { stopping = true; watcher.close(); if (timer) clearTimeout(timer) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(JSON.stringify({ watching: parsed.mode === 'pack' ? watchTarget : parsed.artifactPath }))
}
