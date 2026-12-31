// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const monitoringAlertNames = [
  'IcodeControlTargetDown',
  'IcodeTelemetryDropped',
  'IcodeTelemetryExportFailures',
  'IcodeObservationEvidenceGap',
  'IcodeObservationDroppedOrFailed',
  'IcodeQueryRejected',
  'IcodeMetricsCardinalityDropped',
  'IcodeServerNodeMetricsStale',
  'IcodeNodePushFailures',
  'IcodeControlMemoryHigh',
  'IcodeControlHttp5xxRateHigh',
  'IcodeControlHttpLatencyHigh',
  'IcodeControlEventLoopDelayHigh',
  'IcodeHistoryProjectionUnavailable',
  'IcodeHistoryProjectionGaps',
  'IcodePluginDatabaseConnectionsWaiting',
  'IcodePluginDatabaseSlotRejections',
  'IcodePluginDatabaseQueryErrors',
  'IcodePluginDatabaseSlowQueries',
] as const

export const monitoringBaselineQuietAlerts = ['IcodeControlTargetDown'] as const

export const prometheusControlMemoryPlaceholder = '__ICODE_CONTROL_MEMORY_LIMIT_BYTES__'
export const prometheusControlPortPlaceholder = '__ICODE_CONTROL_BIND_PORT__'
export const prometheusEnvironmentPlaceholder = '__ICODE_ENVIRONMENT__'
export const prometheusRootPlaceholder = '__ICODE_PROMETHEUS_ROOT__'
export const dashboardUid = 'icode-teams-overview'
export const grafanaVersion = '11.4.0'
export const grafanaSha256: Readonly<Record<'amd64' | 'arm64', string>> = {
  amd64: '3550c73f4455435642976e82cc89aa354f076a75b766a408781107f4f5d4744c',
  arm64: 'c978b46a61d92883119131641c03b8a1323a284e74ab9a20e7e48207dc1a11e1',
}

export type MonitoringProfile = 'test' | 'prod' | 'main'

export interface MonitoringLayout {
  profile: MonitoringProfile
  prometheusRoot: string
  prometheusData: string
  prometheusService: string
  prometheusPort: number
  grafanaRoot: string
  grafanaData: string
  grafanaService: string
  grafanaPort: number
  grafanaBinary: string
}

const monitoringPorts: Readonly<Record<MonitoringProfile, { prometheus: number; grafana: number }>> = {
  main: { prometheus: 9090, grafana: 3000 },
  prod: { prometheus: 9091, grafana: 3001 },
  test: { prometheus: 9092, grafana: 3002 },
}

export function monitoringLayout(profile: string): MonitoringLayout {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(profile)) throw new Error('invalid server installation profile')
  if (!Object.hasOwn(monitoringPorts, profile)) throw new Error('invalid monitoring environment')
  const checked = profile as MonitoringProfile
  const ports = monitoringPorts[checked]
  return {
    profile: checked,
    prometheusRoot: `/etc/icode-prometheus/${checked}`,
    prometheusData: `/var/lib/icode-prometheus/${checked}`,
    prometheusService: `icode-prometheus-${checked}.service`,
    prometheusPort: ports.prometheus,
    grafanaRoot: `/etc/icode-grafana/${checked}`,
    grafanaData: `/var/lib/icode-grafana/${checked}`,
    grafanaService: `icode-grafana-${checked}.service`,
    grafanaPort: ports.grafana,
    grafanaBinary: '/opt/icode-grafana/bin/grafana',
  }
}

export function parseMemoryLimitBytes(value: string): number {
  const match = /^(\d+)([kmg]?)$/i.exec(value.trim())
  if (!match) throw new Error(`invalid memory limit: ${value}`)
  const unit = (match[2] ?? '').toLowerCase()
  const factor = unit === 'g' ? 1024 ** 3 : unit === 'm' ? 1024 ** 2 : unit === 'k' ? 1024 : 1
  const bytes = Number(match[1]) * factor
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`invalid memory limit: ${value}`)
  return bytes
}

export function renderPrometheusRules(template: string, options: { controlMemoryLimitBytes: number }): string {
  if (!Number.isSafeInteger(options.controlMemoryLimitBytes) || options.controlMemoryLimitBytes <= 0) throw new Error('invalid control memory limit bytes')
  if (!template.includes(prometheusControlMemoryPlaceholder)) throw new Error('Prometheus rules template lacks the control memory placeholder')
  const rendered = template.replaceAll(prometheusControlMemoryPlaceholder, String(options.controlMemoryLimitBytes))
  if (rendered.includes('__ICODE_')) throw new Error('Prometheus rules template kept unresolved placeholders')
  return rendered
}

export function checkedMonitoringProfile(profile: string): MonitoringProfile {
  return monitoringLayout(profile).profile
}

export function renderPrometheusConfig(template: string, options: { controlBindPort: number; environment: string; prometheusRoot: string }): string {
  if (!Number.isSafeInteger(options.controlBindPort) || options.controlBindPort < 1 || options.controlBindPort > 65535) throw new Error('invalid Control bind port')
  const profile = checkedMonitoringProfile(options.environment)
  if (options.prometheusRoot !== `/etc/icode-prometheus/${profile}`) throw new Error('invalid Prometheus configuration root')
  if (!template.includes(prometheusControlPortPlaceholder)) throw new Error('Prometheus config template lacks the Control port placeholder')
  if (!template.includes(prometheusEnvironmentPlaceholder)) throw new Error('Prometheus config template lacks the environment placeholder')
  if (!template.includes(prometheusRootPlaceholder)) throw new Error('Prometheus config template lacks the configuration root placeholder')
  const rendered = template
    .replaceAll(prometheusControlPortPlaceholder, String(options.controlBindPort))
    .replaceAll(prometheusEnvironmentPlaceholder, profile)
    .replaceAll(prometheusRootPlaceholder, options.prometheusRoot)
  if (rendered.includes('__ICODE_')) throw new Error('Prometheus config template kept unresolved placeholders')
  return rendered
}
