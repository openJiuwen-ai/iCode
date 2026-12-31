// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { connect } from 'node:net'
import type { HealthState, LifecycleProbe } from './lifecycle.js'

export class LocalProbe implements LifecycleProbe {
  constructor(private timeoutMs = 1000) {}

  async health(port: number): Promise<HealthState> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error' })
      if (!response.ok) {
        await response.body?.cancel()
        return { healthy: false, detail: `HTTP ${response.status}` }
      }
      if (!response.body) return { healthy: false, detail: 'empty health response' }
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let bytes = 0
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          bytes += part.value.byteLength
          if (bytes > 4096) {
            await reader.cancel()
            return { healthy: false, detail: 'health response exceeds 4096 bytes' }
          }
          chunks.push(part.value)
        }
      } finally { reader.releaseLock() }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (value?.status !== 'healthy' || !Number.isSafeInteger(value.pid) || value.pid <= 0) return { healthy: false, detail: 'invalid health response' }
      return { healthy: true, detail: 'healthy', pid: value.pid }
    } catch (error) {
      return { healthy: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  listening(port: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port })
      socket.setTimeout(this.timeoutMs)
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('timeout', () => { socket.destroy(); reject(new Error(`port probe timed out: ${port}`)) })
      socket.once('error', error => {
        socket.destroy()
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve(false)
        else reject(error)
      })
    })
  }
}
