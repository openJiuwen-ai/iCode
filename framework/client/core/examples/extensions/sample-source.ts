// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ExtensionManifest } from '../../../shared/extension-contracts/extension-manifest.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { packMiniApp } from './samples.js'

export async function startCustomExtensionSampleSource(options: { dataDir: string, port?: number, privateKey?: string }) {
  const h5Directory = fileURLToPath(new URL('./samples/h5/', import.meta.url))
  const miniDirectory = fileURLToPath(new URL('./samples/miniapp/', import.meta.url))
  await mkdir(options.dataDir, { recursive: true })
  const artifactPath = `${options.dataDir}/sample-miniapp.artifact.json`
  const packed = await packMiniApp(miniDirectory, artifactPath)
  const miniManifest = JSON.parse(await readFile(`${miniDirectory}/manifest.json`, 'utf8')) as ExtensionManifest
  const release: ReleaseManifest = {
    componentId: miniManifest.id, version: miniManifest.version, artifact: 'artifact.json', sha256: packed.sha256,
    publisher: miniManifest.publisher, hostApi: miniManifest.hostApi,
  }
  const files = new Map<string, { type: string, body: Buffer }>([
    ['/h5/manifest.json', { type: 'application/json; charset=utf-8', body: await readFile(`${h5Directory}/manifest.json`) }],
    ['/h5/index.html', { type: 'text/html; charset=utf-8', body: await readFile(`${h5Directory}/index.html`) }],
    ['/miniapp/release.json', { type: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(release)) }],
    ['/miniapp/artifact.json', { type: 'application/json; charset=utf-8', body: await readFile(artifactPath) }],
  ])
  const server: Server = createServer((request, response) => {
    const file = request.method === 'GET' && files.get(new URL(request.url ?? '/', 'http://localhost').pathname)
    if (!file) return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': file.type, 'content-length': file.body.length, 'cache-control': 'no-store' })
    response.end(file.body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  return {
    port,
    h5Source: `${base}/h5/manifest.json`,
    miniAppSource: `${base}/miniapp/release.json`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = await startCustomExtensionSampleSource({
    dataDir: process.env.ICODE_EXTENSION_SOURCE_DATA ?? '.icode-extension-source',
    port: Number(process.env.ICODE_EXTENSION_SOURCE_PORT ?? 45834),
  })
  console.log(JSON.stringify({ h5Source: source.h5Source, miniAppSource: source.miniAppSource }))
}
