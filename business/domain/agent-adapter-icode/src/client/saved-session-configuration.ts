// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute } from 'node:path'
import type { ChrysInstallation } from './discovery.js'
import { activeChrysSession } from './session-terminal.js'
import { savedSessionSelectors } from './saved-session-selectors.js'

export { savedSessionDirectory, savedSessionSelectors } from './saved-session-selectors.js'

export async function savedSessionConfiguration(installation: ChrysInstallation, native: { sessionId: string; cwd: string }) {
  if (!native || typeof native.sessionId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(native.sessionId) || !isAbsolute(native.cwd)) throw new Error('The original session configuration cannot be verified')
  if (await activeChrysSession(installation, native.sessionId)) throw new Error('原会话已在 iCode 中打开，请回到原会话；没有重复发送准备消息。')
  return savedSessionSelectors(installation, native)
}
