// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerResponse } from 'node:http'

interface Activation {
  id: string
  drained: (ok: boolean) => void
  waiting: Set<(ready: boolean) => void>
  timer: NodeJS.Timeout
}

export class CoreActivation {
  private readonly active = new Set<ServerResponse>()
  private activation?: Activation

  async drain(id: string) {
    if (this.activation) return false
    let drained!: (ok: boolean) => void
    const pending = new Promise<boolean>(resolve => { drained = resolve })
    const current: Activation = { id, drained, waiting: new Set(), timer: setTimeout(() => this.complete(id, false), 30_000).unref() }
    this.activation = current
    if (this.active.size && !await pending) return false
    if (current !== this.activation) return false
    clearTimeout(current.timer)
    current.timer = setTimeout(() => this.complete(id, false), 300_000).unref()
    return true
  }

  complete(id: string, ready: boolean) {
    const current = this.activation
    if (!current || current.id !== id || (ready && this.active.size)) return false
    this.activation = undefined
    clearTimeout(current.timer)
    current.drained(false)
    for (const release of current.waiting) release(ready)
    return true
  }

  async enter(response: ServerResponse, signal: AbortSignal) {
    const current = this.activation
    if (signal.aborted) return false
    if (current) {
      if (current.waiting.size >= 128) return false
      const ready = await new Promise<boolean>(resolve => {
        const cancel = () => release(false)
        const timer = setTimeout(cancel, 30_000).unref()
        const release = (ok: boolean) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', cancel)
          current.waiting.delete(release)
          resolve(ok)
        }
        current.waiting.add(release)
        signal.addEventListener('abort', cancel, { once: true })
      })
      if (!ready || signal.aborted || this.activation) return false
    }
    this.active.add(response)
    return true
  }

  leave(response: ServerResponse) {
    if (this.active.delete(response) && !this.active.size) this.activation?.drained(true)
  }

  close() {
    if (this.activation) this.complete(this.activation.id, false)
  }
}
