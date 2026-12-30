// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { monitoringLayout, renderPrometheusConfig, renderPrometheusRules } from './render.js'

export interface MonitoringAssets {
  prometheusConfig: string
  rules: string
  rulesTest: string
  dashboard: string
}

export interface MonitoringAssetDigests {
  prometheusConfig: string
  rules: string
  rulesTest: string
  dashboard: string
}

export async function loadMonitoringAssets(root: string, options: { profile: string; controlBindPort: number; controlMemoryLimitBytes: number }): Promise<MonitoringAssets> {
  const layout = monitoringLayout(options.profile)
  const prometheusConfig = renderPrometheusConfig(await readFile(join(root, 'prometheus.yml.template'), 'utf8'), { controlBindPort: options.controlBindPort, environment: layout.profile, prometheusRoot: layout.prometheusRoot })
  const rules = renderPrometheusRules(await readFile(join(root, 'rules', 'icode-teams.rules.yml'), 'utf8'), { controlMemoryLimitBytes: options.controlMemoryLimitBytes })
  const rulesTest = await readFile(join(root, 'rules', 'icode-teams.test.yml'), 'utf8')
  const dashboard = await readFile(join(root, 'dashboards', 'icode-teams-overview.json'), 'utf8')
  return { prometheusConfig, rules, rulesTest, dashboard }
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function monitoringAssetDigests(assets: MonitoringAssets): MonitoringAssetDigests {
  return {
    prometheusConfig: digest(assets.prometheusConfig),
    rules: digest(assets.rules),
    rulesTest: digest(assets.rulesTest),
    dashboard: digest(assets.dashboard),
  }
}
