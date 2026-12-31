// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ClientEnvironmentStateOwner {
  readonly files: readonly string[]
  assertIdle(dataDir: string): Promise<void>
}
