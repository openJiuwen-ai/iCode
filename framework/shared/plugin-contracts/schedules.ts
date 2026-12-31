// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PluginScheduleDeclaration {
  id: string
  intervalMs?: number
  cron?: string
  action: string
  payload?: unknown
  initialDelayMs?: number
}

export interface PluginScheduleInfo extends PluginScheduleDeclaration {
  source: 'manifest' | 'dynamic'
}

export interface ClientPluginSchedules {
  register(schedule: PluginScheduleDeclaration): Promise<void>
  unregister(id: string): Promise<boolean>
  list(): Promise<PluginScheduleInfo[]>
}
