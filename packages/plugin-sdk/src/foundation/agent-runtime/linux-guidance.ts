// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { getActiveRemoteDesktop } from '../../../../../framework/shared/plugin-contracts/remote-delegation.js'

export function isHeadlessLinuxEnvironment(
  platform: string,
  environment: Readonly<Record<string, string | undefined>>,
  remoteDesktop?: unknown,
): boolean {
  if (remoteDesktop ?? getActiveRemoteDesktop()) return false
  return platform === 'linux' && !environment.DISPLAY && !environment.WAYLAND_DISPLAY
}
