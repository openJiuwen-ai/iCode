// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import workerThreads, { type WorkerOptions } from 'node:worker_threads'

export const chrysHttpArchiveFixtureOrigin = 'http://archive.example:8082'

function installFetchMapping(origin: string, host: string) {
  const native = globalThis.fetch
  const mapped: typeof fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin !== origin) return native(input, options)
    url.host = host
    return native(input instanceof Request ? new Request(url, input) : url, options)
  }
  globalThis.fetch = mapped
  return () => {
    if (globalThis.fetch !== mapped) throw new Error('Archive fixture lost fetch ownership')
    globalThis.fetch = native
  }
}

export function mapChrysArchiveTransport(destination: string) {
  const target = new URL(destination)
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.pathname !== '/' || target.search || target.hash || target.username || target.password) throw new Error('Archive fixture must use a loopback origin')
  const source = `
    // Unique module identity: ${randomUUID()}
    const native = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== ${JSON.stringify(chrysHttpArchiveFixtureOrigin)}) return native(input, options);
      url.host = ${JSON.stringify(target.host)};
      return native(input instanceof Request ? new Request(url, input) : url, options);
    };
  `
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  const restore = installFetchMapping(chrysHttpArchiveFixtureOrigin, target.host)
  const NativeWorker = workerThreads.Worker
  class ArchiveWorker extends NativeWorker {
    constructor(filename: ConstructorParameters<typeof NativeWorker>[0], options: WorkerOptions = {}) {
      if (options.eval) {
        if (typeof filename !== 'string') throw new Error('Expected inline Worker source')
        super(`import(${JSON.stringify(moduleUrl)}).then(() => eval(${JSON.stringify(filename)}))`, options)
      } else {
        const original = typeof filename === 'string' ? pathToFileURL(resolve(filename)) : filename
        const bootstrap = `import ${JSON.stringify(moduleUrl)}; await import(${JSON.stringify(original.href)});`
        super(new URL(`data:text/javascript;base64,${Buffer.from(bootstrap).toString('base64')}`), options)
      }
    }
  }
  workerThreads.Worker = ArchiveWorker
  syncBuiltinESMExports()
  return {
    origin: chrysHttpArchiveFixtureOrigin,
    close() {
      if (workerThreads.Worker !== ArchiveWorker) throw new Error('Archive fixture lost Worker transport ownership')
      workerThreads.Worker = NativeWorker
      syncBuiltinESMExports()
      restore()
    },
  }
}
