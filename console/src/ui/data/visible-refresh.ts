// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function visibleRefresh(read: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let running = false
  function schedule() {
    clearTimeout(timer)
    if (!disposed && !document.hidden && !running) timer = setTimeout(refresh, 5000)
  }
  async function refresh() {
    if (disposed || document.hidden) return
    running = true
    try { await read() } finally { running = false; schedule() }
  }
  document.addEventListener('visibilitychange', schedule)
  schedule()
  return () => {
    disposed = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', schedule)
  }
}
