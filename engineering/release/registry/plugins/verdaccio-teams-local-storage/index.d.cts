// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export class TeamsLocalStorage {
  constructor(options: unknown, context: { config: Record<string, unknown>; logger: Record<string, (...args: unknown[]) => void> })
  boundedPackageIndex: 'names-v1'
  add(name: string, callback: (error: Error | null) => void): void
  remove(name: string, callback: (error: Error | null) => void): void
  get(callback: (error: Error | null, names?: string[]) => void): void
  getSecret(): Promise<string>
  entryPath(name: string): string
}

export default TeamsLocalStorage
