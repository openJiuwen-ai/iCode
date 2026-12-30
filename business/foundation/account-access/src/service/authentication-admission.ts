// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export class AuthenticationAdmission {
  private active = 0
  private waiting: Array<{ enter(): void }> = []
  constructor(private readonly capacity = 8, private readonly maxWaiting = 64, private readonly waitMs = 2000) {}
  async run<T>(body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    if (this.active >= this.capacity) await new Promise<void>((resolve,reject) => {
      const refuse = () => Object.assign(new Error('account authentication capacity exceeded; request has not been dispatched'), {status:429})
      if (this.waiting.length >= this.maxWaiting) { reject(refuse()); return }
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort',abort) }
      const remove = () => { const index=this.waiting.indexOf(entry); if(index>=0)this.waiting.splice(index,1); cleanup() }
      const abort = () => { remove(); reject(signal!.reason) }
      const entry = {enter:()=>{cleanup();resolve()}}
      const timer = setTimeout(()=>{remove();reject(refuse())},this.waitMs)
      this.waiting.push(entry)
      signal?.addEventListener('abort',abort,{once:true})
      if(signal?.aborted)abort()
    })
    else this.active++
    try { signal?.throwIfAborted(); return await body() }
    finally { const next=this.waiting.shift(); if(next)next.enter();else this.active-- }
  }
}
