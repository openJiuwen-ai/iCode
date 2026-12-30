// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { getActiveRemoteDesktop } from '../../../../../framework/shared/plugin-contracts/remote-delegation.js'

export const HEADLESS_LINUX_ICODE_GUIDANCE =
  '当前 Linux 环境无桌面终端，暂不支持从 Teams 自动拉起 iCode 窗口。请主动在 Linux 上启动 iCode，直接用自然语言完成任务查询、创建、工作、状态同步及 Teams 配置管理。'

export function isHeadlessLinuxEnvironment(
  platform: string,
  environment: Readonly<Record<string, string | undefined>>,
  remoteDesktop?: unknown,
): boolean {
  if (remoteDesktop ?? getActiveRemoteDesktop()) return false
  return platform === 'linux' && !environment.DISPLAY && !environment.WAYLAND_DISPLAY
}

export function headlessLinuxLaunchMessage(hostname: string, user: string, toolName = 'iCode'): string {
  const display = toolName.trim() || 'iCode'
  return `当前 Linux 环境无桌面终端，暂不支持自动拉起窗口。请在 ${hostname} 上以 ${user} 主动启动 ${display}（或运行以下命令），用自然语言完成任务查询、创建、工作、状态同步及 Teams 配置管理。`
}
