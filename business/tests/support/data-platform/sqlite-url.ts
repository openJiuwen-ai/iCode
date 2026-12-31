// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parse } from 'node:path'
import { pathToFileURL } from 'node:url'

export function sqliteFixtureUrl(file: string): string {
  const url = pathToFileURL(file)
  if (url.host || parse(file).root.toLowerCase() !== parse(process.cwd()).root.toLowerCase()) {
    throw new Error('SQLite 测试临时文件必须位于工作目录所在的本地卷')
  }
  const path = process.platform === 'win32' ? url.pathname.replace(/^\/[a-z]:\//i, '/') : url.pathname
  return 'sqlite://' + path
}
