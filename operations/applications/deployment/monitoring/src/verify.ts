// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { endChildStdin } from '../../../../../framework/shared/shutdown/child-stdin.js'
import { verifyPublicMetricsClosed, type MetricsRequest } from '../../install/business/metrics-exposure.js'
import type { MonitoringAssetDigests } from './assets.js'
import { checkedMonitoringProfile, monitoringAlertNames, monitoringBaselineQuietAlerts, monitoringLayout } from './render.js'

export interface MonitoringRuleHealth {
  name: string
  health: string
  state: string
}

export interface MonitoringReport {
  tokenConfigured: boolean
  prometheus: {
    active: boolean
    listenLoopback: boolean
    targetUp: number | null
    samplesScraped: number | null
    scrapeDurationSeconds: number | null
    promtoolCheck: boolean
    ruleGroup: boolean
    ruleHealth: MonitoringRuleHealth[]
    firingAlerts: string[]
    tokenFileMode: string
    tokenLeaked: boolean
    configSha256: string
    rulesSha256: string
    rulesTestSha256: string
  }
  grafana: {
    installed: boolean
    active: boolean
    listenLoopback: boolean
    healthy: boolean
    dashboardUid: boolean
    datasourceUp: number | null
    dashboardSha256: string
  }
}

export interface NodeMetricsReport {
  up: Record<string, boolean>
  attempts: Record<string, number | null>
  failures: Record<string, number | null>
  snapshotDropped: number | null
}

function jsonLiteral(value: unknown): string {
  return JSON.stringify(value)
}

export function runRemoteNode(target: string, script: string, timeoutMs = 180_000): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, 'node'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    let failure: Error | undefined
    const timer = setTimeout(() => { failure = new Error(`remote monitoring script timed out after ${timeoutMs} ms`); child.kill('SIGKILL') }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', error => { failure ??= error })
    child.once('close', code => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (code === 0) accept(stdout)
      else reject(new Error(`remote monitoring script failed (${code}): ${stderr.slice(-4000)}`))
    })
    endChildStdin(child.stdin, script, {
      ignoreEpipe: false,
      onError: error => {
        failure ??= error
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      },
    })
  })
}

export function monitoringRemoteScript(profile: string): string {
  const checked = checkedMonitoringProfile(profile)
  const layout = monitoringLayout(checked)
  return `const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const lines = fs.readFileSync('/opt/icode-teams/' + ${jsonLiteral(checked)} + '/stack.env', 'utf8').split(/\\r?\\n/)
const value = name => {
  const line = lines.find(item => item.startsWith(name + '='))
  return line === undefined ? '' : line.slice(name.length + 1)
}
const token = value('ICODE_METRICS_TOKEN')
const configRoot = ${jsonLiteral(layout.prometheusRoot)}
const prometheusService = ${jsonLiteral(layout.prometheusService)}
const prometheusPort = ${jsonLiteral(layout.prometheusPort)}
const grafanaService = ${jsonLiteral(layout.grafanaService)}
const grafanaPort = ${jsonLiteral(layout.grafanaPort)}
const grafanaRoot = ${jsonLiteral(layout.grafanaRoot)}
const grafanaBinary = ${jsonLiteral(layout.grafanaBinary)}
const prometheusBase = 'http://127.0.0.1:' + prometheusPort
const grafanaBase = 'http://127.0.0.1:' + grafanaPort
const run = (program, args, options) => {
  try {
    return { ok: true, output: String(execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })).trim() }
  } catch (error) {
    return { ok: false, output: '' }
  }
}
const addresses = (() => {
  const listening = run('ss', ['-ltnH'])
  if (!listening.ok) return []
  return listening.output.split(/\\r?\\n/).map(line => line.trim().split(/\\s+/)).filter(parts => parts.length >= 4).map(parts => parts[3])
})()
const loopbackOnly = port => addresses.includes('127.0.0.1:' + port) && addresses.filter(address => address.endsWith(':' + port)).every(address => address === '127.0.0.1:' + port)
const getJson = async (url, headers) => {
  const response = await fetch(url, { headers: headers === undefined ? {} : headers, signal: AbortSignal.timeout(15000) })
  const text = await response.text()
  let body = null
  try { body = JSON.parse(text) } catch (error) { body = null }
  return { status: response.status, body }
}
const queryScalar = async query => {
  const result = await getJson(prometheusBase + '/api/v1/query?query=' + encodeURIComponent(query))
  if (result.status !== 200 || !result.body || result.body.status !== 'success') return null
  const values = result.body.data && result.body.data.result
  if (!Array.isArray(values) || values.length === 0) return null
  const value = Number(values[0].value[1])
  return Number.isFinite(value) ? value : null
}
const protectedFiles = [
  configRoot + '/prometheus.yml',
  configRoot + '/rules/icode-teams.rules.yml',
  configRoot + '/rules-test.yml',
  '/etc/systemd/system/' + prometheusService,
  grafanaRoot + '/grafana.ini',
  grafanaRoot + '/dashboards/icode-teams-overview.json',
]
const fileDigest = file => {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch (error) { return '' }
}
const tokenLeaked = token !== '' && protectedFiles.some(file => {
  try { return fs.readFileSync(file, 'utf8').includes(token) } catch (error) { return false }
})
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const readRules = async () => {
  const rulesResult = await getJson(prometheusBase + '/api/v1/rules')
  const groups = rulesResult.status === 200 && rulesResult.body && rulesResult.body.data && Array.isArray(rulesResult.body.data.groups) ? rulesResult.body.data.groups : []
  const group = groups.find(item => item.name === 'icode-teams')
  if (!group || !Array.isArray(group.rules)) return { ruleGroup: false, ruleHealth: [], firingAlerts: [] }
  return {
    ruleGroup: true,
    ruleHealth: group.rules.map(item => ({ name: String(item.name), health: item.health === undefined ? 'missing' : String(item.health), state: item.state === undefined ? '' : String(item.state) })),
    firingAlerts: group.rules.filter(item => item.state === 'firing').map(item => String(item.name)),
  }
}
;(async () => {
const prometheus = {
  active: run('systemctl', ['is-active', prometheusService]).output === 'active',
  listenLoopback: loopbackOnly(prometheusPort),
  targetUp: await queryScalar('up{job="icode-control"}'),
  samplesScraped: await queryScalar('scrape_samples_scraped{job="icode-control"}'),
  scrapeDurationSeconds: await queryScalar('scrape_duration_seconds{job="icode-control"}'),
  promtoolCheck: run('promtool', ['check', 'config', configRoot + '/prometheus.yml']).ok
    && run('promtool', ['check', 'rules', configRoot + '/rules/icode-teams.rules.yml']).ok
    && run('promtool', ['test', 'rules', 'rules-test.yml'], { cwd: configRoot }).ok,
  ruleGroup: false,
  ruleHealth: [],
  firingAlerts: [],
  tokenFileMode: run('stat', ['-c', '%a %U:%G', configRoot + '/metrics-token']).output,
  tokenLeaked,
  configSha256: fileDigest(configRoot + '/prometheus.yml'),
  rulesSha256: fileDigest(configRoot + '/rules/icode-teams.rules.yml'),
  rulesTestSha256: fileDigest(configRoot + '/rules-test.yml'),
}
let rules = await readRules()
const observationDeadline = Date.now() + 90000
const unsettled = () => prometheus.targetUp === null || prometheus.samplesScraped === null || prometheus.scrapeDurationSeconds === null || rules.ruleHealth.some(item => item.health === 'unknown')
while (unsettled() && Date.now() < observationDeadline) {
  await sleep(2000)
  prometheus.targetUp = await queryScalar('up{job="icode-control"}')
  prometheus.samplesScraped = await queryScalar('scrape_samples_scraped{job="icode-control"}')
  prometheus.scrapeDurationSeconds = await queryScalar('scrape_duration_seconds{job="icode-control"}')
  rules = await readRules()
}
prometheus.ruleGroup = rules.ruleGroup
prometheus.ruleHealth = rules.ruleHealth
prometheus.firingAlerts = rules.firingAlerts
const grafana = { installed: false, active: false, listenLoopback: false, healthy: false, dashboardUid: false, datasourceUp: null, dashboardSha256: '' }
if (fs.existsSync(grafanaBinary)) {
  grafana.installed = true
  grafana.dashboardSha256 = fileDigest(grafanaRoot + '/dashboards/icode-teams-overview.json')
  grafana.active = run('systemctl', ['is-active', grafanaService]).output === 'active'
  grafana.listenLoopback = loopbackOnly(grafanaPort)
  const password = (() => { try { return fs.readFileSync(grafanaRoot + '/admin-password', 'utf8').trim() } catch (error) { return '' } })()
  const authorization = 'Basic ' + Buffer.from('admin:' + password).toString('base64')
  const health = await fetch(grafanaBase + '/api/health', { signal: AbortSignal.timeout(15000) }).then(response => response.json()).catch(() => null)
  grafana.healthy = Boolean(health && health.database === 'ok')
  const dashboard = await getJson(grafanaBase + '/api/dashboards/uid/icode-teams-overview', { authorization })
  grafana.dashboardUid = dashboard.status === 200 && Boolean(dashboard.body && dashboard.body.dashboard && dashboard.body.dashboard.uid === 'icode-teams-overview')
  const datasource = await getJson(grafanaBase + '/api/datasources/proxy/uid/icode-prometheus/api/v1/query?query=' + encodeURIComponent('up{job="icode-control"}'), { authorization })
  const result = datasource.status === 200 && datasource.body && datasource.body.data && Array.isArray(datasource.body.data.result) && datasource.body.data.result.length > 0 ? Number(datasource.body.data.result[0].value[1]) : null
  grafana.datasourceUp = result !== null && Number.isFinite(result) ? result : null
}
console.log(JSON.stringify({ tokenConfigured: token !== '', prometheus, grafana }))
})().catch(error => {
  console.error(error && error.message ? error.message : String(error))
  process.exit(1)
})`
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid monitoring report: ${label}`)
  return value as Record<string, unknown>
}

function booleanOf(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`invalid monitoring report: ${label}`)
  return value
}

function stringOf(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`invalid monitoring report: ${label}`)
  return value
}

function numberOrNull(value: unknown, label: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`invalid monitoring report: ${label}`)
  return value
}

export function parseMonitoringReport(raw: string): MonitoringReport {
  const line = raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean).pop()
  if (!line) throw new Error('empty monitoring report')
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { throw new Error('invalid monitoring report: not JSON') }
  const root = recordOf(parsed, 'root')
  const prometheus = recordOf(root.prometheus, 'prometheus')
  const grafana = recordOf(root.grafana, 'grafana')
  if (!Array.isArray(prometheus.ruleHealth)) throw new Error('invalid monitoring report: prometheus.ruleHealth')
  if (!Array.isArray(prometheus.firingAlerts) || prometheus.firingAlerts.some(item => typeof item !== 'string')) throw new Error('invalid monitoring report: prometheus.firingAlerts')
  return {
    tokenConfigured: booleanOf(root.tokenConfigured, 'tokenConfigured'),
    prometheus: {
      active: booleanOf(prometheus.active, 'prometheus.active'),
      listenLoopback: booleanOf(prometheus.listenLoopback, 'prometheus.listenLoopback'),
      targetUp: numberOrNull(prometheus.targetUp, 'prometheus.targetUp'),
      samplesScraped: numberOrNull(prometheus.samplesScraped, 'prometheus.samplesScraped'),
      scrapeDurationSeconds: numberOrNull(prometheus.scrapeDurationSeconds, 'prometheus.scrapeDurationSeconds'),
      promtoolCheck: booleanOf(prometheus.promtoolCheck, 'prometheus.promtoolCheck'),
      ruleGroup: booleanOf(prometheus.ruleGroup, 'prometheus.ruleGroup'),
      ruleHealth: prometheus.ruleHealth.map((item, index) => {
        const entry = recordOf(item, `prometheus.ruleHealth[${index}]`)
        return { name: stringOf(entry.name, 'rule name'), health: stringOf(entry.health, 'rule health'), state: stringOf(entry.state, 'rule state') }
      }),
      firingAlerts: prometheus.firingAlerts as string[],
      tokenFileMode: stringOf(prometheus.tokenFileMode, 'prometheus.tokenFileMode'),
      tokenLeaked: booleanOf(prometheus.tokenLeaked, 'prometheus.tokenLeaked'),
      configSha256: stringOf(prometheus.configSha256, 'prometheus.configSha256'),
      rulesSha256: stringOf(prometheus.rulesSha256, 'prometheus.rulesSha256'),
      rulesTestSha256: stringOf(prometheus.rulesTestSha256, 'prometheus.rulesTestSha256'),
    },
    grafana: {
      installed: booleanOf(grafana.installed, 'grafana.installed'),
      active: booleanOf(grafana.active, 'grafana.active'),
      listenLoopback: booleanOf(grafana.listenLoopback, 'grafana.listenLoopback'),
      healthy: booleanOf(grafana.healthy, 'grafana.healthy'),
      dashboardUid: booleanOf(grafana.dashboardUid, 'grafana.dashboardUid'),
      datasourceUp: numberOrNull(grafana.datasourceUp, 'grafana.datasourceUp'),
      dashboardSha256: stringOf(grafana.dashboardSha256, 'grafana.dashboardSha256'),
    },
  }
}

export function verifyMonitoringReport(report: MonitoringReport, options: { requireGrafana?: boolean; expected: MonitoringAssetDigests; profile?: string }): void {
  if (!report.tokenConfigured) throw new Error('installed stack.env must configure ICODE_METRICS_TOKEN for monitoring verification')
  const prometheus = report.prometheus
  const layout = options.profile === undefined ? undefined : monitoringLayout(options.profile)
  if (!prometheus.active) throw new Error('Prometheus monitoring service is not active')
  if (!prometheus.listenLoopback) throw new Error(`Prometheus must listen only on 127.0.0.1:${layout?.prometheusPort ?? 'its monitoring port'}`)
  if (prometheus.targetUp !== 1) throw new Error(`Control metrics target is not up (${prometheus.targetUp === null ? 'absent' : String(prometheus.targetUp)})`)
  if (prometheus.samplesScraped === null || prometheus.samplesScraped <= 0) throw new Error('Prometheus scrape samples are unavailable')
  if (prometheus.scrapeDurationSeconds === null || prometheus.scrapeDurationSeconds >= 5) throw new Error('Prometheus scrape duration exceeds 5 seconds')
  if (!prometheus.promtoolCheck) throw new Error('promtool config, rules or unit tests failed')
  if (prometheus.configSha256 !== options.expected.prometheusConfig) throw new Error('installed Prometheus configuration differs from the rendered contract')
  if (prometheus.rulesSha256 !== options.expected.rules) throw new Error('installed Prometheus rules differ from the rendered contract')
  if (prometheus.rulesTestSha256 !== options.expected.rulesTest) throw new Error('installed Prometheus rule tests differ from the rendered contract')
  if (!prometheus.ruleGroup) throw new Error('Prometheus rule group icode-teams is missing')
  const expected = [...monitoringAlertNames].sort().join(',')
  const actual = [...new Set(prometheus.ruleHealth.map(item => item.name))].sort().join(',')
  if (actual !== expected) throw new Error(`Prometheus alert rules differ from the contract: ${actual || 'none'}`)
  const unhealthy = prometheus.ruleHealth.filter(item => item.health !== 'ok').map(item => `${item.name}:${item.health}`)
  if (unhealthy.length) throw new Error(`Prometheus alert rules are unhealthy: ${unhealthy.join(',')}`)
  const baselineFiring = prometheus.firingAlerts.filter(name => (monitoringBaselineQuietAlerts as readonly string[]).includes(name))
  if (baselineFiring.length) throw new Error(`baseline alert is firing: ${baselineFiring.join(',')}`)
  const [mode, owner] = prometheus.tokenFileMode.split(' ')
  if (!['640', '600'].includes(mode ?? '') || !['root:icode-prometheus', 'root:root'].includes(owner ?? '')) throw new Error(`metrics token file permissions are unsafe: ${prometheus.tokenFileMode || 'missing'}`)
  if (prometheus.tokenLeaked) throw new Error('metrics token appears in monitoring or Grafana configuration files')
  if (options.requireGrafana) {
    const grafana = report.grafana
    if (!grafana.installed) throw new Error('Grafana is not installed')
    if (!grafana.active) throw new Error('Grafana monitoring service is not active')
    if (!grafana.listenLoopback) throw new Error(`Grafana must listen only on 127.0.0.1:${layout?.grafanaPort ?? 'its monitoring port'}`)
    if (!grafana.healthy) throw new Error('Grafana health endpoint is not ready')
    if (!grafana.dashboardUid) throw new Error('Grafana dashboard icode-teams-overview is missing')
    if (grafana.datasourceUp !== 1) throw new Error(`Grafana datasource query failed (${grafana.datasourceUp === null ? 'absent' : String(grafana.datasourceUp)})`)
    if (grafana.dashboardSha256 !== options.expected.dashboard) throw new Error('installed Grafana dashboard differs from the rendered contract')
  }
}

export async function verifyRemoteMonitoring(options: {
  origin: string
  target: string
  profile: string
  requireGrafana?: boolean
  expected: MonitoringAssetDigests
  request?: MetricsRequest
  run?: (script: string) => Promise<string>
}): Promise<MonitoringReport> {
  await verifyPublicMetricsClosed(options.origin, undefined, options.request)
  const run = options.run ?? (script => runRemoteNode(options.target, script))
  const report = parseMonitoringReport(await run(monitoringRemoteScript(options.profile)))
  verifyMonitoringReport(report, { requireGrafana: options.requireGrafana ?? false, expected: options.expected, profile: options.profile })
  return report
}

export function nodeMetricsRemoteScript(profile: string, nodeId: string, components: readonly string[]): string {
  const checked = checkedMonitoringProfile(profile)
  if (!/^[A-Za-z0-9-]{1,64}$/.test(nodeId)) throw new Error('invalid node identifier')
  if (!components.length || components.some(component => !/^[a-z0-9-]{1,64}$/.test(component))) throw new Error('invalid node components')
  return `const fs = require('node:fs')
const lines = fs.readFileSync('/opt/icode-teams/' + ${jsonLiteral(checked)} + '/stack.env', 'utf8').split(/\\r?\\n/)
const value = name => {
  const line = lines.find(item => item.startsWith(name + '='))
  return line === undefined ? '' : line.slice(name.length + 1)
}
const port = value('ICODE_CONTROL_BIND_PORT')
const token = value('ICODE_METRICS_TOKEN')
if (!/^\\d+$/.test(port) || token === '') {
  console.error('installed stack.env lacks control port or metrics token')
  process.exit(1)
}
const nodeId = ${jsonLiteral(nodeId)}
const components = ${jsonLiteral(components)}
;(async () => {
  const response = await fetch('http://127.0.0.1:' + port + '/metrics', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20000) })
  if (response.status !== 200) {
    console.error('loopback /metrics returned HTTP ' + response.status)
    process.exit(1)
  }
  const series = new Map()
  for (const line of (await response.text()).split(/\\r?\\n/)) {
    if (!line || line.startsWith('#')) continue
    const match = /^(icode_[a-z0-9_]+)(?:\\{([^}]*)\\})? (\\S+)$/.exec(line)
    if (match) series.set(match[1] + (match[2] === undefined ? '' : '{' + match[2] + '}'), Number(match[3]))
  }
  const lookup = (name, component) => {
    const value = series.get(name + '{component="' + component + '",node="' + nodeId + '"}')
    return value === undefined || !Number.isFinite(value) ? null : value
  }
  const report = { up: {}, attempts: {}, failures: {}, snapshotDropped: null }
  const dropped = series.get('icode_metrics_series_dropped_total{reason="snapshot-limit"}')
  report.snapshotDropped = dropped === undefined || !Number.isFinite(dropped) ? null : dropped
  for (const component of components) {
    report.up[component] = lookup('icode_node_up', component) === 1
    report.attempts[component] = lookup('icode_node_metrics_push_attempts_total', component)
    report.failures[component] = lookup('icode_node_metrics_push_failures_total', component)
  }
  console.log(JSON.stringify(report))
})().catch(error => {
  console.error(error && error.message ? error.message : String(error))
  process.exit(1)
})`
}

export function parseNodeMetricsReport(raw: string, components: readonly string[]): NodeMetricsReport {
  const line = raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean).pop()
  if (!line) throw new Error('empty node metrics report')
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { throw new Error('invalid node metrics report: not JSON') }
  const root = recordOf(parsed, 'node metrics root')
  const up = recordOf(root.up, 'node metrics up')
  const attempts = recordOf(root.attempts, 'node metrics attempts')
  const failures = recordOf(root.failures, 'node metrics failures')
  const result: NodeMetricsReport = { up: {}, attempts: {}, failures: {}, snapshotDropped: numberOrNull(root.snapshotDropped, 'snapshotDropped') }
  for (const component of components) {
    result.up[component] = booleanOf(up[component], `up ${component}`)
    result.attempts[component] = numberOrNull(attempts[component], `attempts ${component}`)
    result.failures[component] = numberOrNull(failures[component], `failures ${component}`)
  }
  return result
}

export async function verifyNodeMetrics(options: {
  target: string
  profile: string
  nodeId: string
  components: readonly string[]
  run?: (script: string) => Promise<string>
  timeoutMs?: number
  pollIntervalMs?: number
}): Promise<NodeMetricsReport> {
  const run = options.run ?? (script => runRemoteNode(options.target, script))
  const deadline = Date.now() + (options.timeoutMs ?? 300_000)
  const interval = options.pollIntervalMs ?? 15_000
  let baseline: { attempts: NodeMetricsReport['attempts']; failures: NodeMetricsReport['failures']; snapshotDropped: number } | undefined
  let lastFailure = 'no observation'
  while (true) {
    try {
      const report = parseNodeMetricsReport(await run(nodeMetricsRemoteScript(options.profile, options.nodeId, options.components)), options.components)
      const missing = options.components.filter(component => !report.up[component] || report.attempts[component] === null || report.attempts[component]! < 1 || report.failures[component] === null)
      if (missing.length) lastFailure = `missing fresh node metrics: ${missing.join(', ')}`
      else if (report.snapshotDropped === null) lastFailure = 'node metrics snapshot-limit counter is unavailable'
      else if (!baseline) {
        baseline = { attempts: { ...report.attempts }, failures: { ...report.failures }, snapshotDropped: report.snapshotDropped }
        lastFailure = 'awaiting another node metrics push after the baseline observation'
      } else {
        if (report.snapshotDropped < baseline.snapshotDropped) {
          baseline.snapshotDropped = report.snapshotDropped
        }
        const reset: string[] = []
        for (const component of options.components) {
          if (report.attempts[component]! < baseline.attempts[component]! || report.failures[component]! < baseline.failures[component]!) {
            baseline.attempts[component] = report.attempts[component]!
            baseline.failures[component] = 0
            reset.push(component)
          }
        }
        const stalled = options.components.filter(component => report.attempts[component]! <= baseline!.attempts[component]!)
        const regressed = options.components.filter(component => report.failures[component]! > baseline!.failures[component]!)
        if (report.snapshotDropped > baseline.snapshotDropped) lastFailure = `node metrics snapshot-limit increased from ${baseline.snapshotDropped} to ${report.snapshotDropped}`
        else if (regressed.length) lastFailure = `node push failures increased: ${regressed.join(', ')}`
        else if (reset.length) lastFailure = `awaiting another node metrics push after process restart: ${reset.join(', ')}`
        else if (stalled.length) lastFailure = `node push attempts did not advance: ${stalled.join(', ')}`
        else return report
      }
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error)
    }
    if (Date.now() >= deadline) throw new Error(`node metrics verification failed for ${options.nodeId}: ${lastFailure}`)
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, Math.max(1, deadline - Date.now()))))
  }
}
