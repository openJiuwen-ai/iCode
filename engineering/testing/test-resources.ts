// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type TestResource = { close(): unknown }

type Cleanup = { name: string; close: () => unknown }

export class TestResourceStack {
  private cleanups: Cleanup[] = []
  private closing?: Promise<void>

  constructor(private readonly cleanupTimeoutMs = 5_000) {
    if (!Number.isInteger(cleanupTimeoutMs) || cleanupTimeoutMs < 1) throw new Error('test resource cleanup timeout must be a positive integer')
  }

  use<T extends TestResource>(name: string, resource: T): T {
    return this.defer(name, resource, () => resource.close())
  }

  defer<T>(name: string, value: T, close: (value: T) => unknown): T {
    if (this.closing) throw new Error('cannot register a test resource after cleanup started')
    if (!name.trim()) throw new Error('test resource requires a name')
    this.cleanups.push({ name, close: () => close(value) })
    return value
  }

  close(): Promise<void> {
    return this.closing ??= this.drain()
  }

  async closeAfter(error: unknown): Promise<never> {
    try {
      await this.close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'test resource initialization and cleanup failed')
    }
    throw error
  }

  private async drain() {
    const failures: unknown[] = []
    for (const cleanup of this.cleanups.splice(0).reverse()) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.resolve().then(cleanup.close),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`test resource cleanup timed out after ${this.cleanupTimeoutMs}ms: ${cleanup.name}`)), this.cleanupTimeoutMs)
          }),
        ])
      } catch (error) {
        failures.push(new Error(`failed to clean up test resource: ${cleanup.name}`, { cause: error }))
      } finally {
        clearTimeout(timer)
      }
    }
    if (failures.length) throw new AggregateError(failures, `test resource cleanup failed: ${failures.map(error => (error as Error).message).join('; ')}`)
  }
}
