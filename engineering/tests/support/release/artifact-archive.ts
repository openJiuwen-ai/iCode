// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'

export async function createArtifactArchive(root: string, releaseRoot?: string, options: { catalogDelayMs?: number } = {}) {
  const signingKey = 'a'.repeat(43)
  await mkdir(root, { recursive: true })
  let requests = 0
  let catalogRequests = 0
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const match = url.pathname.match(/^\/artifacts\/sha256\/([a-f0-9]{64})$/)
      const expires = url.searchParams.get('expires') ?? ''
      const supplied = url.searchParams.get('md5') ?? ''
      const expected = createHash('md5').update(`${expires}${url.pathname}${signingKey}`).digest('base64url')
      if (!match || !/^\d+$/.test(expires) || Number(expires) <= Date.now() / 1000 || supplied.length !== expected.length
        || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return response.writeHead(403).end()
      requests++
      const bytes = await readFile(join(root, match[1]))
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes)
    } catch { response.writeHead(404).end() }
  })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  return {
    options: { artifactArchiveDir: root, artifactArchiveOrigin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, artifactArchiveSigningKey: signingKey, ...(releaseRoot ? { localReleaseSource: { catalog: async () => { catalogRequests++; if (options.catalogDelayMs) await new Promise(resolve => setTimeout(resolve, options.catalogDelayMs)); return buildReleaseCatalog(releaseRoot) }, artifact: (digest: string) => readFile(join(root, digest)) } } : {}) },
    requests: () => requests,
    catalogRequests: () => catalogRequests,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}
