// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { taskWriteNotStarted } from '../../contracts/task-kernel.js'

export class TaskRequestAdmission {
  private active = 0
  private waiting: Array<{ enter(): void }> = []
  constructor(private readonly capacity = 6, private readonly maxWaiting = 48, private readonly waitMs = 10_000) {}
  async run<T>(body: () => Promise<T>, kind: 'write' | 'read' = 'write'): Promise<T> {
    const refused = (reason: string) => Object.assign(new Error(kind === 'write' ? `${taskWriteNotStarted} task write ${reason}; this request has not started` : `task read ${reason}; preserve the original request`), {status:429,code:'task-capacity-exceeded'})
    if (this.active >= this.capacity) await new Promise<void>((resolve, reject) => {
      if (this.waiting.length >= this.maxWaiting) {
        reject(refused('capacity exceeded'))
        return
      }
      const entry = { enter: () => { clearTimeout(timer); resolve() } }
      const timer = setTimeout(() => {
        const index = this.waiting.indexOf(entry)
        if (index >= 0) this.waiting.splice(index, 1)
        reject(refused('queue timed out'))
      }, this.waitMs)
      this.waiting.push(entry)
    })
    else this.active++
    try { return await body() }
    finally {
      const next = this.waiting.shift()
      if (next) next.enter()
      else this.active--
    }
  }
}
