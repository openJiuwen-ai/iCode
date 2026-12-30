// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ports } from '../../../shared/ports/ports.js'

export const urls = {
  server: process.env.ICODE_SERVER_URL ?? `http://127.0.0.1:${ports.server}`,
  core: process.env.ICODE_CORE_URL ?? `http://127.0.0.1:${ports.core}`,
  daemon: process.env.ICODE_DAEMON_URL ?? `http://127.0.0.1:${ports.daemon}`,
  ui: process.env.ICODE_UI_URL ?? `http://127.0.0.1:${process.env.ICODE_UI_PORT ?? ports.ui}`,
} as const
