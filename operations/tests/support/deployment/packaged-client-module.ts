// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { pathToFileURL } from 'node:url'

export async function loadPackagedClientModule(path: string): Promise<{ default: (...args: any[]) => void }> {
  return import(pathToFileURL(path).href)
}
