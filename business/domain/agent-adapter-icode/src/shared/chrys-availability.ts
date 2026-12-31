// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChrysRuntimeStatus, ChrysInstallationAvailability } from './chrys.js'

type Installation = NonNullable<ChrysRuntimeStatus['discovery']>['installations'][number]
interface Availability { available: boolean; reason?: string }

export function chrysAvailability(installation: Installation): ChrysInstallationAvailability {
  const state = (reason?: string): Availability => reason ? { available: false, reason } : { available: true }
  const launch = installation.error
  const configuration = launch ?? (!installation.version ? '尚未确认该安装的版本' : undefined)
    ?? (installation.paths.config?.confidence !== 'verified' || !installation.paths.config.path ? '尚未确认该安装的配置目录' : undefined)
    ?? (!installation.environment ? '尚未确认该安装的运行环境' : undefined)
  return { launch: state(launch), configuration: state(configuration), work: state(configuration) }
}
