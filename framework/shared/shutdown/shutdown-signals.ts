// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ShutdownHandlerOptions {
  platform?: NodeJS.Platform
}

export function installShutdownHandlers(shutdown: () => void | Promise<void>, options: ShutdownHandlerOptions = {}): () => void {
  const platform = options.platform ?? process.platform
  let running: Promise<void> | undefined
  const run = (): Promise<void> => running ??= Promise.resolve().then(shutdown)
  const start = () => { void run() }
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
  if (platform === 'win32') signals.push('SIGBREAK')
  for (const signal of signals) process.on(signal, start)
  const ipc = typeof process.send === 'function'
  const onMessage = (message: unknown) => {
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'shutdown') start()
  }
  if (ipc) process.on('message', onMessage)
  return () => {
    for (const signal of signals) process.off(signal, start)
    if (ipc) process.off('message', onMessage)
  }
}
