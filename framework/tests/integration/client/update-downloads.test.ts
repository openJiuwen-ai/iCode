// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { UpdateDownloads } from '../../../client/updates/src/update-downloads.js'
import { downloadArtifactBytes, readBoundedArtifactBody } from '../../../client/updates/src/resumable-download.js'
import { ClientDownloadInterruptedError, ClientDownloadCapabilityError } from '../../../client/updates/contracts/client-updates.js'

async function fixture(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const root = await mkdtemp(join(tmpdir(), 'icode-update-download-'))
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { root, origin, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) } }
}
function release(bytes: Buffer, artifact: string): ReleaseManifest {
  return { componentId: 'future-plugin', version: '2.0.0', hostApi: '5', publisher: 'fixture', artifact, sha256: sha256(bytes), size: bytes.length }
}
const artifactDirectory = (root: string, item: ReleaseManifest) => join(root, 'update-downloads', 'artifacts', item.sha256)
const artifactFile = (root: string, item: ReleaseManifest) => join(artifactDirectory(root, item), 'artifact')
const group = 'a'.repeat(64), otherGroup = 'b'.repeat(64)
const signal = () => new AbortController().signal

caseTest('legacy artifact bytes allow omitted size while preserving bounded transfer and digest checks', { category: 'unit', reason: 'The local Core candidate contract permits an omitted size and case-insensitive digest; declared invalid sizes, wrong bytes and an overflowing stream must fail without retry or invented metadata.' }, async () => {
  const bytes = Buffer.from('legacy Core candidate bytes')
  let requests = 0
  const test = await fixture((_request, response) => { requests++; response.end(bytes) })
  const item = { ...release(bytes, `${test.origin}/artifact`), size: undefined, sha256: sha256(bytes).toUpperCase() }
  try {
    assert.deepEqual(await downloadArtifactBytes(item), bytes)
    assert.equal(item.size, undefined)
    await assert.rejects(downloadArtifactBytes({ ...item, sha256: 'a'.repeat(64) }), /identity mismatch/)
    const before = requests
    for (const size of [null, 0, -1, 1.5, NaN, 100 * 1024 * 1024 + 1]) {
      await assert.rejects(downloadArtifactBytes({ ...item, sha256: sha256(bytes), size } as ReleaseManifest), /identity or size/)
    }
    await assert.rejects(new UpdateDownloads(test.root).downloadFile({ ...item, sha256: sha256(bytes) }), /identity or size/)
    assert.equal(requests, before, 'invalid declared sizes and strict downloads never retry through the legacy bytes contract')
    let cancelled = false
    const overflowing = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(Buffer.alloc(8)) },
      cancel() { cancelled = true },
    }))
    await assert.rejects(readBoundedArtifactBody(overflowing, 16), /download limit/)
    assert.equal(cancelled, true, 'the streaming budget cancels consumption before buffering an unbounded response')
    await assert.rejects(readBoundedArtifactBody(new Response(bytes), bytes.length, bytes.length + 1), /size mismatch/)
  } finally { await test.close() }
})

caseTest('verified downloads are shared across targets and URL renewal without admitting a future plugin API', { category: 'unit', reason: 'Real HTTP bytes are independently verified and retained across downloader recreation, target disposal and URL renewal; corruption remains an explicit failure.' }, async () => {
  const bytes = Buffer.from(JSON.stringify({ manifest: { id: 'future-plugin', uiApi: '6' }, files: {} }))
  let requests = 0
  const test = await fixture((_request, response) => { requests++; response.end(bytes) })
  const item = release(bytes, `${test.origin}/artifact?token=old`)
  try {
    assert.deepEqual(await new UpdateDownloads(test.root).read(group, item, signal()), bytes)
    await new UpdateDownloads(test.root).remove(group)
    await assert.rejects(readFile(join(test.root, 'update-downloads', group, item.sha256)), { code: 'ENOENT' })
    assert.deepEqual(await new UpdateDownloads(test.root).read(otherGroup, { ...item, artifact: `${test.origin}/artifact?token=new` }, signal()), bytes)
    assert.equal(requests, 1, 'the shared digest survives disposal of its original target')
    await writeFile(artifactFile(test.root, item), Buffer.alloc(bytes.length))
    await assert.rejects(new UpdateDownloads(test.root).read(group, item, signal()), /retained update artifact identity mismatch/)
    assert.equal(requests, 1, 'corrupt retained bytes cannot be replaced by a network retry')
    await assert.rejects(new UpdateDownloads(test.root).remove('../unrelated'), /invalid update download group/)
  } finally { await test.close() }
})

caseTest('interrupted download survives process exit and resumes the same digest with a renewed URL', { category: 'unit', reason: 'A real child process is killed after its streamed prefix reaches disk; a new downloader must recover the dead writer and request only the missing bytes.' }, async () => {
  const bytes = Buffer.alloc(256 * 1024, 'resume'), prefix = 64 * 1024
  const requests: Array<{ url?: string; range?: string }> = []
  const test = await fixture((request, response) => {
    requests.push({ url: request.url, range: request.headers.range })
    if (!request.headers.range) { response.writeHead(200, { 'content-length': bytes.length }); response.write(bytes.subarray(0, prefix)); return }
    response.writeHead(206, { 'content-range': `bytes ${prefix}-${bytes.length - 1}/${bytes.length}`, 'content-length': bytes.length - prefix })
    response.end(bytes.subarray(prefix))
  })
  const item = release(bytes, `${test.origin}/artifact?token=old`)
  const source = new URL('../../../client/updates/src/update-downloads.ts', import.meta.url).href
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import {UpdateDownloads} from ${JSON.stringify(source)}; await new UpdateDownloads(process.argv[1]).downloadFile(JSON.parse(process.argv[2]));`, test.root, JSON.stringify(item)], { stdio: ['ignore', 'ignore', 'pipe'] })
  let errors = ''; child.stderr!.on('data', chunk => { errors += String(chunk) })
  try {
    await waitFor(async () => {
      try {
        const entries = await readdir(artifactDirectory(test.root, item))
        const partial = entries.find(name => name.startsWith('active-'))
        return partial ? (await lstat(join(artifactDirectory(test.root, item), partial))).size : 0
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
    }, size => size === prefix, 'durable streamed prefix', 10_000)
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited
    assert.deepEqual(await readFile(await new UpdateDownloads(test.root).downloadFile({ ...item, artifact: `${test.origin}/artifact?token=new` })), bytes)
    assert.deepEqual(requests, [{ url: '/artifact?token=old', range: undefined }, { url: '/artifact?token=new', range: `bytes=${prefix}-` }])
    assert.deepEqual(await readdir(artifactDirectory(test.root, item)), ['artifact'])
  } catch (error) { throw new Error(`${String(error)}; child stderr=${errors}`, { cause: error }) }
  finally { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited }; await test.close() }
})

caseTest('Range protocol errors preserve a partial and a complete 200 response replaces it', { category: 'unit', reason: '416 and incorrect Content-Range are rejected before touching retained bytes; HTTP 200 is a complete representation and must truncate before writing.' }, async () => {
  const bytes = Buffer.from('complete new artifact bytes'), prefix = 8
  let mode = 'wrong-range', requests = 0
  const test = await fixture((request, response) => {
    requests++; assert.equal(request.headers.range, `bytes=${prefix}-`)
    if (mode === 'wrong-range') return response.writeHead(206, { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }).end(bytes)
    if (mode === 'unsatisfied') return response.writeHead(416, { 'content-range': `bytes */${bytes.length}` }).end()
    response.end(bytes)
  })
  const item = release(bytes, `${test.origin}/artifact`), directory = artifactDirectory(test.root, item)
  const prefixBytes = Buffer.from('oldbytes')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `partial-${bytes.length}-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`), prefixBytes)
  try {
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /Content-Range/)
    let names = await readdir(directory)
    assert.deepEqual(await readFile(join(directory, names[0]!)), prefixBytes)
    mode = 'unsatisfied'
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /416/)
    names = await readdir(directory)
    assert.deepEqual(await readFile(join(directory, names[0]!)), prefixBytes)
    mode = 'full'
    assert.deepEqual(await readFile(await new UpdateDownloads(test.root).downloadFile(item)), bytes)
    assert.equal(requests, 3)
  } finally { await test.close() }
})

caseTest('concurrent digest downloads serialize and a new artifact cannot consume another digest partial', { category: 'unit', reason: 'Multiple production downloader objects share one writer per digest while independent artifact identities keep their retained prefixes separate.' }, async () => {
  const bytes = Buffer.alloc(4096, 'new'), old = Buffer.from('old partial'), ranges: Array<string | undefined> = []
  let requests = 0
  const test = await fixture((request, response) => { requests++; ranges.push(request.headers.range); response.end(bytes) })
  const item = release(bytes, `${test.origin}/new`), oldItem = release(old, `${test.origin}/old`)
  await mkdir(artifactDirectory(test.root, oldItem), { recursive: true })
  await writeFile(join(artifactDirectory(test.root, oldItem), `partial-${old.length}-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`), old.subarray(0, 3))
  try {
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => new UpdateDownloads(test.root).read(index % 2 ? group : otherGroup, item, signal())))
    for (const result of results) assert.deepEqual(result, bytes)
    assert.equal(requests, 1); assert.deepEqual(ranges, [undefined])
    assert.deepEqual(await readFile(join(artifactDirectory(test.root, oldItem), `partial-${old.length}-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`)), old.subarray(0, 3))
  } finally { await test.close() }
})

caseTest('downloads enforce frozen size, digest, protocol and cache file integrity', { category: 'unit', reason: 'Malformed transport and filesystem data produce explicit failures; redirects, oversized streams, hashes, symlinks and non-files cannot become cache misses.' }, async () => {
  const bytes = Buffer.from('bounded artifact')
  let mode = 'oversize', requests = 0
  const test = await fixture((_request, response) => {
    requests++
    if (mode === 'redirect') return response.writeHead(302, { location: '/other' }).end()
    if (mode === 'oversize') return response.writeHead(200, { 'transfer-encoding': 'chunked' }).end(Buffer.concat([bytes, bytes]))
    response.end(Buffer.alloc(bytes.length))
  })
  const item = release(bytes, `${test.origin}/artifact`)
  try {
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /exceeds frozen size/)
    mode = 'redirect'
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /fetch failed/)
    mode = 'wrong-hash'
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /identity mismatch/)
    await assert.rejects(new UpdateDownloads(test.root).downloadFile({ ...item, artifact: 'file:///tmp/artifact' }), /HTTPS or loopback/)
    await assert.rejects(new UpdateDownloads(test.root).downloadFile({ ...item, size: 100 * 1024 * 1024 + 1 }), /identity or size/)
    const count = requests, directory = artifactDirectory(test.root, item)
    await mkdir(artifactFile(test.root, item))
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /invalid retained/)
    assert.equal(requests, count)
    await rm(artifactFile(test.root, item), { recursive: true })
    await symlink(join(directory, 'absent-target'), artifactFile(test.root, item))
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /invalid retained/)
    assert.equal(requests, count)
  } finally { await test.close() }
})

caseTest('aborted and truncated transfers retain durable prefixes for an explicit retry', { category: 'unit', reason: 'Cancellation and a normally ended short HTTP stream must fail the current attempt while retaining exactly the written prefix for a later Range request.' }, async () => {
  const bytes = Buffer.alloc(8192, 'prefix'), prefix = 2048
  let mode = 'abort'
  const ranges: Array<string | undefined> = []
  const test = await fixture((request, response) => {
    ranges.push(request.headers.range)
    if (mode === 'abort') { response.write(bytes.subarray(0, prefix)); return }
    if (mode === 'short') return response.writeHead(200, { 'transfer-encoding': 'chunked' }).end(bytes.subarray(0, prefix))
    response.writeHead(206, { 'content-range': `bytes ${prefix}-${bytes.length - 1}/${bytes.length}` })
    response.end(bytes.subarray(prefix))
  })
  const item = release(bytes, `${test.origin}/artifact`), directory = artifactDirectory(test.root, item)
  try {
    const controller = new AbortController()
    const downloading = new UpdateDownloads(test.root).downloadFile(item, controller.signal)
    const cancelled = assert.rejects(downloading, /abort/i)
    await waitFor(async () => {
      try {
        const name = (await readdir(directory)).find(file => file.startsWith('active-'))
        return name ? (await lstat(join(directory, name))).size : 0
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
    }, size => size === prefix, 'prefix before cancellation')
    controller.abort(); await cancelled
    const partial = (await readdir(directory))[0]!
    assert.match(partial, /^partial-/)
    assert.deepEqual(await readFile(join(directory, partial)), bytes.subarray(0, prefix))
    mode = 'resume'
    assert.deepEqual(await readFile(await new UpdateDownloads(test.root).downloadFile(item)), bytes)
    await rm(artifactFile(test.root, item))
    mode = 'short'
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), error => error instanceof ClientDownloadInterruptedError && /ended before frozen size/.test(error.message))
    mode = 'resume'
    assert.deepEqual(await readFile(await new UpdateDownloads(test.root).downloadFile(item)), bytes)
    assert.deepEqual(ranges, [undefined, `bytes=${prefix}-`, undefined, `bytes=${prefix}-`])
  } finally { await test.close() }
})

caseTest('independent processes publish the same digest without sharing a writable partial', { category: 'unit', reason: 'Two real processes download one digest concurrently; each must own its partial and the final cache must contain the exact verified artifact.' }, async () => {
  const bytes = Buffer.alloc(65536, 'concurrent'), waiting: ServerResponse[] = []
  const test = await fixture((_request, response) => {
    waiting.push(response)
    if (waiting.length === 2) for (const current of waiting) current.end(bytes)
  })
  const item = release(bytes, `${test.origin}/artifact`)
  const source = new URL('../../../client/updates/src/update-downloads.ts', import.meta.url).href
  const children = Array.from({ length: 2 }, () => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import {UpdateDownloads} from ${JSON.stringify(source)}; await new UpdateDownloads(process.argv[1]).downloadFile(JSON.parse(process.argv[2]));`, test.root, JSON.stringify(item)], { stdio: ['ignore', 'ignore', 'pipe'] }))
  const exited = children.map(child => once(child, 'exit'))
  const errors = ['', '']; children.forEach((child, index) => child.stderr!.on('data', chunk => { errors[index] += String(chunk) }))
  try {
    await waitFor(() => waiting.length, count => count === 2, 'two independent digest downloads', 10_000)
    const results = await Promise.all(exited)
    results.forEach((result, index) => assert.equal(result[0], 0, errors[index]))
    assert.deepEqual(await readFile(artifactFile(test.root, item)), bytes)
    assert.deepEqual(await readdir(artifactDirectory(test.root, item)), ['artifact'])
  } finally {
    children.forEach(child => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    await Promise.all(exited); await test.close()
  }
})

caseTest('a completed hash-invalid partial fails once and an explicit retry starts a clean transfer', { category: 'unit', reason: 'Known invalid bytes are removed only after an explicit hash failure; no replacement request occurs in that attempt, and a later caller receives a full fresh response.' }, async () => {
  const bytes = Buffer.from('correct artifact payload'), ranges: Array<string | undefined> = []
  const test = await fixture((request, response) => {
    ranges.push(request.headers.range)
    response.end(ranges.length === 1 ? Buffer.alloc(bytes.length) : bytes)
  })
  const item = release(bytes, `${test.origin}/artifact`)
  try {
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item), /identity mismatch/)
    assert.deepEqual(ranges, [undefined], 'a rejected payload is never replaced in the same attempt')
    assert.deepEqual(await readdir(artifactDirectory(test.root, item)), [], 'known invalid completed partials cannot block a later retry')
    assert.deepEqual(await readFile(await new UpdateDownloads(test.root).downloadFile(item)), bytes)
    assert.deepEqual(ranges, [undefined, undefined], 'the explicit retry starts without bytes from the rejected transfer')
  } finally { await test.close() }
})

caseTest('transfer interruption classification excludes protocol, integrity and local filesystem failures', { category: 'unit', reason: 'Socket loss and cancellation request delayed transfer recovery; HTTP authorization, redirects, range, checksum and cache corruption remain terminal failures.' }, async () => {
  const bytes = Buffer.from('network classification payload')
  let mode = 'socket'
  const test = await fixture((request, response) => {
    if (mode === 'socket') { request.socket.destroy(); return }
    if (mode === 'forbidden') { response.writeHead(403).end(); return }
    if (mode === 'redirect') { response.writeHead(302, { location: '/other' }).end(); return }
    response.end(Buffer.alloc(bytes.length))
  })
  const item = release(bytes, `${test.origin}/artifact`)
  const failure = async () => {
    try { await new UpdateDownloads(test.root).downloadFile(item) }
    catch (error) { return error }
    throw new Error('expected a transfer failure')
  }
  try {
    const socket = await failure()
    assert.ok(socket instanceof ClientDownloadInterruptedError)
    assert.equal(socket.code, 'CLIENT_DOWNLOAD_INTERRUPTED')
    for (const next of ['forbidden', 'redirect', 'hash']) {
      mode = next
      const error = await failure()
      assert.ok(error instanceof Error)
      assert.equal(error instanceof ClientDownloadInterruptedError, false, `${next} is not a transport interruption`)
    }
    const controller = new AbortController(); controller.abort()
    await assert.rejects(new UpdateDownloads(test.root).downloadFile(item, controller.signal), error => error instanceof ClientDownloadInterruptedError)
    await mkdir(artifactFile(test.root, item))
    assert.equal((await failure()) instanceof ClientDownloadInterruptedError, false, 'a local non-file cannot trigger a network retry')
  } finally { await test.close() }
})

caseTest('only request timeout and unavailable serving hops interrupt HTTP artifact transfers', { category: 'unit', reason: 'Real HTTP responses exercise both bytes and durable file download contracts; only 408/502/503/504 request later recovery and each call makes exactly one request.' }, async () => {
  const bytes = Buffer.from('HTTP failure classification')
  let status = 502, requests = 0
  const test = await fixture((_request, response) => { requests++; response.writeHead(status).end('unavailable') })
  const item = release(bytes, `${test.origin}/artifact`)
  try {
    for (const [statuses, recoverable] of [[ [408, 502, 503, 504], true ], [ [400, 401, 403, 404, 409, 410, 416, 429, 500, 501, 505], false ]] as const) {
      for (const next of statuses) {
        status = next
        for (const download of [() => downloadArtifactBytes(item), () => new UpdateDownloads(test.root).downloadFile(item)]) {
          const before = requests
          await assert.rejects(download(), error => error instanceof Error
            && error.message === `update artifact download failed (${status})`
            && (error instanceof ClientDownloadInterruptedError) === recoverable
            && (error instanceof ClientDownloadCapabilityError) === [403, 410].includes(status))
          assert.equal(requests, before + 1, `${status}: the downloader leaves retry scheduling to its caller`)
        }
      }
    }
  } finally { await test.close() }
})
