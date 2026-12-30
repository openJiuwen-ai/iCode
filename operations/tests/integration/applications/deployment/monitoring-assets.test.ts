// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { readFile } from 'node:fs/promises'
import { load, JSON_SCHEMA } from 'js-yaml'
import { metricHelp, metricLabelKeys } from '../../../../../observability/telemetry/src/metrics/limits.js'
import { loadMonitoringAssets, monitoringAssetDigests, type MonitoringAssetDigests } from '../../../../applications/deployment/monitoring/src/assets.js'
import { dashboardUid, grafanaSha256, grafanaVersion, monitoringAlertNames, monitoringBaselineQuietAlerts, monitoringLayout, parseMemoryLimitBytes, renderPrometheusConfig, renderPrometheusRules } from '../../../../applications/deployment/monitoring/src/render.js'
import { nodeMetricsRemoteScript, parseMonitoringReport, parseNodeMetricsReport, verifyMonitoringReport, verifyNodeMetrics, verifyRemoteMonitoring, type MonitoringReport } from '../../../../applications/deployment/monitoring/src/verify.js'
import { businessEnvironmentKeys } from '../../../../applications/deployment/install/business/runtime-inputs.js'

const monitoringRoot = 'operations/applications/deployment/monitoring'

function metricIdentifiers(expression: string): string[] {
  return [...expression.matchAll(/\bicode_[a-z0-9_]+\b/g)].map(match => match[0])
}

function assertMetricsKnown(expression: string, label: string): void {
  for (const name of metricIdentifiers(expression)) {
    const base = name.replace(/_(?:bucket|sum|count)$/, '')
    checkpoint.ok(Object.hasOwn(metricHelp, name) || Object.hasOwn(metricHelp, base), `${label} references known metric ${name}`)
  }
}

const systemLabels = new Set(['job', 'le', 'instance'])

function assertLabelsKnown(expression: string, label: string): void {
  for (const match of expression.matchAll(/\{([^}]*)\}/g)) {
    for (const part of (match[1] ?? '').split(',')) {
      const key = /^\s*([a-z_][a-z0-9_]*)\s*(?:=|!=|=~|!~)/.exec(part)?.[1]
      if (key === undefined) continue
      checkpoint.ok(systemLabels.has(key) || (metricLabelKeys as readonly string[]).includes(key), `${label} references known label ${key}`)
    }
  }
}

function validReport(expected: MonitoringAssetDigests): MonitoringReport {
  return {
    tokenConfigured: true,
    prometheus: {
      active: true, listenLoopback: true, targetUp: 1, samplesScraped: 120, scrapeDurationSeconds: 0.05,
      promtoolCheck: true, ruleGroup: true,
      ruleHealth: monitoringAlertNames.map(name => ({ name, health: 'ok', state: 'inactive' })),
      firingAlerts: [], tokenFileMode: '640 root:icode-prometheus', tokenLeaked: false,
      configSha256: expected.prometheusConfig, rulesSha256: expected.rules, rulesTestSha256: expected.rulesTest,
    },
    grafana: { installed: true, active: true, listenLoopback: true, healthy: true, dashboardUid: true, datasourceUp: 1, dashboardSha256: expected.dashboard },
  }
}

caseTest('monitoring Prometheus templates and rules match the metric contract', {
  category: 'harness', reason: 'Statically parses the shipped Prometheus configuration, alert rules, rule unit tests and dashboard so a wrong metric, label or threshold cannot reach a host.',
}, async () => {
  const configTemplate = await readFile(`${monitoringRoot}/prometheus.yml.template`, 'utf8')
  const configText = renderPrometheusConfig(configTemplate, { controlBindPort: 46830, environment: 'test', prometheusRoot: '/etc/icode-prometheus/test' })
  const config = load(configText, { schema: JSON_SCHEMA }) as { scrape_configs: Array<{ job_name: string; metrics_path: string; authorization: { type: string; credentials_file: string }; static_configs: Array<{ targets: string[] }> }>; rule_files: string[]; global: { external_labels: { environment: string } } }
  checkpoint.equal(config.global.external_labels.environment, 'test')
  checkpoint.deepEqual(config.rule_files, ['/etc/icode-prometheus/test/rules/icode-teams.rules.yml'])
  checkpoint.equal(config.scrape_configs.length, 1)
  const scrape = config.scrape_configs[0]!
  checkpoint.equal(scrape.job_name, 'icode-control')
  checkpoint.equal(scrape.metrics_path, '/metrics')
  checkpoint.equal(scrape.authorization.type, 'Bearer')
  checkpoint.equal(scrape.authorization.credentials_file, '/etc/icode-prometheus/test/metrics-token')
  checkpoint.deepEqual(scrape.static_configs[0]!.targets, ['127.0.0.1:46830'])
  checkpoint.equal(configText.includes('__ICODE_'), false)
  checkpoint.throws(() => renderPrometheusConfig(configTemplate, { controlBindPort: 0, environment: 'test', prometheusRoot: '/etc/icode-prometheus/test' }), /invalid Control bind port/)
  checkpoint.throws(() => renderPrometheusConfig(configTemplate, { controlBindPort: 46830, environment: 'staging', prometheusRoot: '/etc/icode-prometheus/staging' }), /invalid monitoring environment/)
  checkpoint.throws(() => renderPrometheusConfig(configTemplate, { controlBindPort: 46830, environment: '../prod', prometheusRoot: '/etc/icode-prometheus/test' }), /invalid server installation profile/)
  checkpoint.throws(() => renderPrometheusConfig(configTemplate, { controlBindPort: 46830, environment: 'test', prometheusRoot: '/etc/icode-prometheus/prod' }), /invalid Prometheus configuration root/)
  checkpoint.throws(() => renderPrometheusConfig('global: {}', { controlBindPort: 46830, environment: 'test', prometheusRoot: '/etc/icode-prometheus/test' }), /lacks the Control port placeholder/)
  checkpoint.throws(() => renderPrometheusConfig(configTemplate.replace('__ICODE_ENVIRONMENT__', ''), { controlBindPort: 46830, environment: 'test', prometheusRoot: '/etc/icode-prometheus/test' }), /lacks the environment placeholder/)
  checkpoint.throws(() => renderPrometheusConfig(configTemplate.replaceAll('__ICODE_PROMETHEUS_ROOT__', ''), { controlBindPort: 46830, environment: 'test', prometheusRoot: '/etc/icode-prometheus/test' }), /lacks the configuration root placeholder/)

  const layouts = (['test', 'prod', 'main'] as const).map(profile => monitoringLayout(profile))
  checkpoint.equal(new Set(layouts.map(layout => layout.prometheusRoot)).size, 3, 'profiles never share Prometheus configuration')
  checkpoint.equal(new Set(layouts.map(layout => layout.prometheusData)).size, 3, 'profiles never share Prometheus storage')
  checkpoint.equal(new Set(layouts.map(layout => layout.prometheusService)).size, 3, 'profiles never share the Prometheus service')
  checkpoint.equal(new Set(layouts.map(layout => layout.prometheusPort)).size, 3, 'profiles never share the Prometheus port')
  checkpoint.equal(new Set(layouts.map(layout => layout.grafanaRoot)).size, 3, 'profiles never share Grafana configuration')
  checkpoint.equal(new Set(layouts.map(layout => layout.grafanaService)).size, 3, 'profiles never share the Grafana service')
  checkpoint.equal(new Set(layouts.map(layout => layout.grafanaPort)).size, 3, 'profiles never share the Grafana port')
  checkpoint.equal(new Set(layouts.map(layout => layout.grafanaData)).size, 3, 'profiles never share Grafana storage')
  checkpoint.equal(monitoringLayout('test').prometheusRoot, '/etc/icode-prometheus/test')
  checkpoint.equal(monitoringLayout('test').prometheusService, 'icode-prometheus-test.service')
  checkpoint.equal(monitoringLayout('prod').grafanaService, 'icode-grafana-prod.service')
  checkpoint.throws(() => monitoringLayout('staging'), /invalid monitoring environment/)
  checkpoint.throws(() => monitoringLayout('../prod'), /invalid server installation profile/)
  checkpoint.ok((businessEnvironmentKeys as readonly string[]).includes('ICODE_METRICS_TOKEN'), 'business runtime accepts ICODE_METRICS_TOKEN')
  checkpoint.ok((businessEnvironmentKeys as readonly string[]).includes('ICODE_METRICS_SNAPSHOT_TTL_MS'), 'business runtime accepts ICODE_METRICS_SNAPSHOT_TTL_MS')

  const rulesTemplate = await readFile(`${monitoringRoot}/rules/icode-teams.rules.yml`, 'utf8')
  const rulesText = renderPrometheusRules(rulesTemplate, { controlMemoryLimitBytes: 1024 ** 3 })
  checkpoint.equal(rulesText.includes('__ICODE_CONTROL_MEMORY_LIMIT_BYTES__'), false)
  checkpoint.ok(rulesText.includes('> 0.85 * 1073741824'))
  const rules = load(rulesText, { schema: JSON_SCHEMA }) as { groups: Array<{ name: string; rules: Array<{ alert: string; expr: string; for: string; labels: { severity: string }; annotations: { summary: string } }> }> }
  checkpoint.equal(rules.groups.length, 1)
  checkpoint.equal(rules.groups[0]!.name, 'icode-teams')
  const alerts = rules.groups[0]!.rules
  checkpoint.deepEqual(alerts.map(rule => rule.alert).sort(), [...monitoringAlertNames].sort())
  for (const rule of alerts) {
    checkpoint.ok(rule.expr.trim().length > 0, `${rule.alert} has an expression`)
    checkpoint.match(rule.for, /^\d+[smh]$/, `${rule.alert} has a duration`)
    checkpoint.ok(['warning', 'critical'].includes(rule.labels.severity), `${rule.alert} has a severity`)
    checkpoint.ok(rule.annotations.summary.length > 0, `${rule.alert} has a summary`)
    checkpoint.equal(/\bicode_node_up\s*==\s*0\b/.test(rule.expr), false, `${rule.alert} does not expect an expired node snapshot to be exported as zero`)
    checkpoint.equal(/\bicode_http_requests_total\b[^\n]*route="\/metrics"/.test(rule.expr), false, `${rule.alert} does not alert on scrape traffic excluded from HTTP metrics`)
    assertMetricsKnown(rule.expr, rule.alert)
    assertLabelsKnown(rule.expr, rule.alert)
  }
  checkpoint.throws(() => renderPrometheusRules(rulesTemplate, { controlMemoryLimitBytes: 0 }), /invalid control memory limit bytes/)
  checkpoint.throws(() => renderPrometheusRules('groups: []', { controlMemoryLimitBytes: 1024 }), /lacks the control memory placeholder/)
  checkpoint.throws(() => renderPrometheusRules(`${rulesTemplate}\n# __ICODE_LEFTOVER__`, { controlMemoryLimitBytes: 1024 }), /unresolved placeholders/)
  checkpoint.equal(parseMemoryLimitBytes('1g'), 1024 ** 3)
  checkpoint.equal(parseMemoryLimitBytes('768m'), 768 * 1024 ** 2)
  checkpoint.equal(parseMemoryLimitBytes('512M'), 512 * 1024 ** 2)
  checkpoint.equal(parseMemoryLimitBytes('64k'), 64 * 1024)
  checkpoint.equal(parseMemoryLimitBytes('2048'), 2048)
  for (const invalid of ['', '0', '-1m', '1x', 'g', '1 g']) checkpoint.throws(() => parseMemoryLimitBytes(invalid), /invalid memory limit/)

  const testRules = load(await readFile(`${monitoringRoot}/rules/icode-teams.test.yml`, 'utf8'), { schema: JSON_SCHEMA }) as {
    rule_files: string[]
    tests: Array<{
      input_series: Array<{ series: string; values: string }>
      alert_rule_test: Array<{
        eval_time: string
        alertname: string
        exp_alerts: Array<{ exp_labels: Record<string, string>; exp_annotations: { summary: string } }>
      }>
    }>
  }
  checkpoint.deepEqual(testRules.rule_files, ['rules/icode-teams.rules.yml'])
  const rulesByName = new Map(alerts.map(rule => [rule.alert, rule]))
  const positiveByAlert = new Map<string, number>()
  const negativeByAlert = new Map<string, number>()
  let positive = 0
  let negative = 0
  for (const testCase of testRules.tests) {
    for (const series of testCase.input_series) {
      assertMetricsKnown(series.series, `rule unit test series ${series.series}`)
      assertLabelsKnown(series.series, `rule unit test series ${series.series}`)
    }
    for (const expectation of testCase.alert_rule_test) {
      checkpoint.ok((monitoringAlertNames as readonly string[]).includes(expectation.alertname), `rule unit test targets ${expectation.alertname}`)
      const rule = rulesByName.get(expectation.alertname)
      checkpoint.ok(rule !== undefined, `rule unit test resolves ${expectation.alertname}`)
      if (expectation.exp_alerts.length) {
        positive++
        positiveByAlert.set(expectation.alertname, (positiveByAlert.get(expectation.alertname) ?? 0) + 1)
        for (const expectedAlert of expectation.exp_alerts) {
          checkpoint.equal(expectedAlert.exp_labels.severity, rule!.labels.severity, `${expectation.alertname} test severity matches rule`)
          checkpoint.equal(expectedAlert.exp_annotations.summary, rule!.annotations.summary, `${expectation.alertname} test summary matches rule`)
        }
      } else {
        negative++
        negativeByAlert.set(expectation.alertname, (negativeByAlert.get(expectation.alertname) ?? 0) + 1)
      }
    }
  }
  checkpoint.ok(positive >= 13 && negative >= 13, 'rule unit tests cover firing and quiet cases')
  const requiredSloAlerts = [
    'IcodeServerNodeMetricsStale',
    'IcodeControlHttp5xxRateHigh',
    'IcodeControlHttpLatencyHigh',
    'IcodeControlEventLoopDelayHigh',
    'IcodeHistoryProjectionUnavailable',
    'IcodeHistoryProjectionGaps',
    'IcodePluginDatabaseConnectionsWaiting',
    'IcodePluginDatabaseSlotRejections',
    'IcodePluginDatabaseQueryErrors',
    'IcodePluginDatabaseSlowQueries',
  ]
  for (const alertName of requiredSloAlerts) {
    checkpoint.ok((positiveByAlert.get(alertName) ?? 0) >= 1, `${alertName} has a positive rule unit test`)
    checkpoint.ok((negativeByAlert.get(alertName) ?? 0) >= 1, `${alertName} has a negative rule unit test`)
  }

  const dashboard = JSON.parse(await readFile(`${monitoringRoot}/dashboards/icode-teams-overview.json`, 'utf8')) as { uid: string; panels: Array<{ id: number; type: string; title: string; datasource: { type: string; uid: string }; targets: Array<{ expr: string }> }> }
  checkpoint.equal(dashboard.uid, dashboardUid)
  checkpoint.ok(dashboard.panels.length >= 22)
  const expressions = dashboard.panels.flatMap(panel => {
    checkpoint.equal(panel.datasource.type, 'prometheus')
    checkpoint.equal(panel.datasource.uid, 'icode-prometheus')
    checkpoint.ok(panel.targets.length > 0, `${panel.title} has targets`)
    return panel.targets.map(target => target.expr)
  })
  for (const expression of expressions) {
    assertMetricsKnown(expression, 'dashboard')
    assertLabelsKnown(expression, 'dashboard')
  }
  for (const required of [
    'icode_http_requests_total',
    'icode_http_request_duration_seconds_bucket',
    'icode_operation_total',
    'icode_telemetry_dropped_records_total',
    'icode_observation_evidence_gap',
    'icode_history_projection_available',
    'icode_history_projection_gaps',
    'icode_node_up',
    'icode_node_metrics_age_seconds',
    'icode_process_resident_memory_bytes',
    'icode_process_event_loop_delay_p99_seconds',
    'icode_node_process_event_loop_delay_p99_seconds',
    'icode_node_plugin_database_connections',
    'icode_node_plugin_database_sessions',
    'icode_node_plugin_database_in_flight',
    'icode_node_plugin_database_max_query_seconds',
    'icode_node_plugin_database_slot_rejections_total',
    'icode_node_plugin_database_query_errors_total',
    'icode_node_plugin_database_slow_queries_total',
  ]) {
    checkpoint.ok(expressions.some(expression => expression.includes(required)), `dashboard covers ${required}`)
  }
  checkpoint.equal(grafanaVersion, '11.4.0')
  checkpoint.match(grafanaSha256.arm64, /^[a-f0-9]{64}$/)
  checkpoint.match(grafanaSha256.amd64, /^[a-f0-9]{64}$/)
  const assets = await loadMonitoringAssets(monitoringRoot, { profile: 'test', controlBindPort: 46830, controlMemoryLimitBytes: 1024 ** 3 })
  const digests = monitoringAssetDigests(assets)
  checkpoint.equal(digests.rules, monitoringAssetDigests(await loadMonitoringAssets(monitoringRoot, { profile: 'test', controlBindPort: 46830, controlMemoryLimitBytes: 1024 ** 3 })).rules)
  checkpoint.notEqual(digests.rules, monitoringAssetDigests(await loadMonitoringAssets(monitoringRoot, { profile: 'test', controlBindPort: 46830, controlMemoryLimitBytes: 2 * 1024 ** 3 })).rules, 'memory limit changes the rendered rules digest')
  checkpoint.notEqual(digests.prometheusConfig, monitoringAssetDigests(await loadMonitoringAssets(monitoringRoot, { profile: 'prod', controlBindPort: 45830, controlMemoryLimitBytes: 1024 ** 3 })).prometheusConfig, 'environment and port change the rendered config digest')
})

caseTest('monitoring verification rejects every degraded scrape, rule, token, asset or dashboard state', {
  category: 'harness', reason: 'Validates the report parser and verification gate with injected degraded reports so a green verification cannot hide a broken monitoring stack.',
}, async () => {
  const digests = monitoringAssetDigests(await loadMonitoringAssets(monitoringRoot, { profile: 'test', controlBindPort: 46830, controlMemoryLimitBytes: 1024 ** 3 }))
  const raw = JSON.stringify(validReport(digests))
  checkpoint.deepEqual(parseMonitoringReport(raw), validReport(digests))
  checkpoint.deepEqual(parseMonitoringReport(`trace\n${raw}\n`), validReport(digests))
  verifyMonitoringReport(validReport(digests), { expected: digests })
  verifyMonitoringReport(validReport(digests), { requireGrafana: true, expected: digests })
  const allowed = validReport(digests)
  allowed.prometheus.firingAlerts = ['IcodeObservationEvidenceGap']
  verifyMonitoringReport(allowed, { requireGrafana: true, expected: digests })
  const disabled = validReport(digests)
  disabled.grafana = { installed: false, active: false, listenLoopback: false, healthy: false, dashboardUid: false, datasourceUp: null, dashboardSha256: '' }
  verifyMonitoringReport(disabled, { expected: digests })
  checkpoint.throws(() => verifyMonitoringReport(disabled, { requireGrafana: true, expected: digests }), /Grafana is not installed/)

  const mutations: Array<[string, (report: MonitoringReport) => void, RegExp]> = [
    ['token', report => { report.tokenConfigured = false }, /must configure ICODE_METRICS_TOKEN/],
    ['inactive', report => { report.prometheus.active = false }, /Prometheus monitoring service is not active/],
    ['public listener', report => { report.prometheus.listenLoopback = false }, /listen only on 127\.0\.0\.1:9092/],
    ['target down', report => { report.prometheus.targetUp = 0 }, /target is not up/],
    ['target absent', report => { report.prometheus.targetUp = null }, /target is not up \(absent\)/],
    ['no samples', report => { report.prometheus.samplesScraped = 0 }, /scrape samples are unavailable/],
    ['slow scrape', report => { report.prometheus.scrapeDurationSeconds = 6 }, /scrape duration exceeds/],
    ['promtool', report => { report.prometheus.promtoolCheck = false }, /promtool/],
    ['config drift', report => { report.prometheus.configSha256 = 'stale' }, /Prometheus configuration differs/],
    ['rules drift', report => { report.prometheus.rulesSha256 = 'stale' }, /Prometheus rules differ/],
    ['rule tests drift', report => { report.prometheus.rulesTestSha256 = 'stale' }, /rule tests differ/],
    ['missing group', report => { report.prometheus.ruleGroup = false }, /rule group icode-teams is missing/],
    ['missing rule', report => { report.prometheus.ruleHealth = report.prometheus.ruleHealth.filter(rule => rule.name !== 'IcodeControlMemoryHigh') }, /alert rules differ/],
    ['extra rule', report => { report.prometheus.ruleHealth.push({ name: 'IcodeExtra', health: 'ok', state: 'inactive' }) }, /alert rules differ/],
    ['unhealthy rule', report => { report.prometheus.ruleHealth[0]!.health = 'err' }, /alert rules are unhealthy/],
    ['baseline firing', report => { report.prometheus.firingAlerts = [monitoringBaselineQuietAlerts[0]] }, /baseline alert is firing/],
    ['token mode', report => { report.prometheus.tokenFileMode = '644 root:root' }, /permissions are unsafe/],
    ['token owner', report => { report.prometheus.tokenFileMode = '640 user:user' }, /permissions are unsafe/],
    ['missing token mode', report => { report.prometheus.tokenFileMode = '' }, /permissions are unsafe: missing/],
    ['leaked token', report => { report.prometheus.tokenLeaked = true }, /token appears/],
  ]
  for (const [label, mutate, pattern] of mutations) {
    const report = validReport(digests)
    mutate(report)
    checkpoint.throws(() => verifyMonitoringReport(report, { expected: digests, profile: 'test' }), pattern, label)
  }
  for (const [label, mutate, pattern] of [
    ['grafana inactive', (report: MonitoringReport) => { report.grafana.active = false }, /Grafana monitoring service is not active/],
    ['grafana listener', (report: MonitoringReport) => { report.grafana.listenLoopback = false }, /Grafana must listen only on 127\.0\.0\.1:3002/],
    ['grafana health', (report: MonitoringReport) => { report.grafana.healthy = false }, /Grafana health endpoint/],
    ['grafana dashboard', (report: MonitoringReport) => { report.grafana.dashboardUid = false }, /dashboard icode-teams-overview is missing/],
    ['grafana datasource', (report: MonitoringReport) => { report.grafana.datasourceUp = 0 }, /Grafana datasource query failed/],
    ['grafana datasource absent', (report: MonitoringReport) => { report.grafana.datasourceUp = null }, /Grafana datasource query failed \(absent\)/],
    ['grafana dashboard drift', (report: MonitoringReport) => { report.grafana.dashboardSha256 = 'stale' }, /Grafana dashboard differs/],
  ] as Array<[string, (report: MonitoringReport) => void, RegExp]>) {
    const report = validReport(digests)
    mutate(report)
    checkpoint.throws(() => verifyMonitoringReport(report, { requireGrafana: true, expected: digests, profile: 'test' }), pattern, label)
  }
  for (const invalid of ['', 'not json', '{}', JSON.stringify({ ...validReport(digests), prometheus: { ...validReport(digests).prometheus, targetUp: 'one' } })]) {
    checkpoint.throws(() => parseMonitoringReport(invalid), /monitoring report/)
  }
  let requested: Parameters<NonNullable<Parameters<typeof verifyRemoteMonitoring>[0]['request']>>[0] | undefined
  const report = await verifyRemoteMonitoring({
    origin: 'https://test.example.com', target: 'root@test-host', profile: 'test', expected: digests,
    request: async url => { requested = url; return { status: 404, text: async () => 'not found' } },
    run: async script => {
      checkpoint.ok(script.includes('icode-prometheus-test.service') && script.includes('icode-grafana-test.service'), 'remote verification targets the profile services')
      checkpoint.ok(script.includes('prometheusPort = 9092') && script.includes('grafanaPort = 3002'), 'remote verification targets the profile ports')
      checkpoint.ok(script.includes('/etc/icode-prometheus/test') && script.includes('/etc/icode-grafana/test'), 'remote verification targets the profile roots')
      return raw
    },
  })
  checkpoint.equal(requested, 'https://test.example.com/metrics')
  checkpoint.deepEqual(report, validReport(digests))
  await checkpoint.rejects(verifyRemoteMonitoring({
    origin: 'https://test.example.com', target: 'root@test-host', profile: 'test', expected: digests,
    request: async () => ({ status: 401, text: async () => '{"error":"unauthorized"}' }),
    run: async () => raw,
  }), /public ingress must reject \/metrics/)
  await checkpoint.rejects(verifyRemoteMonitoring({
    origin: 'https://test.example.com', target: 'root@test-host', profile: 'test', expected: digests,
    request: async () => ({ status: 404, text: async () => 'not found' }),
    run: async () => JSON.stringify({ ...validReport(digests), prometheus: { ...validReport(digests).prometheus, active: false } }),
  }), /Prometheus monitoring service is not active/)
  await checkpoint.rejects(verifyRemoteMonitoring({
    origin: 'https://test.example.com', target: 'root@test-host', profile: '../prod', expected: digests,
    request: async () => ({ status: 404, text: async () => 'not found' }), run: async () => raw,
  }), /invalid server installation profile/)
})

caseTest('node metrics verification requires advancing pushes without new failures', {
  category: 'harness', reason: 'Covers the node metrics gate used after TEST client updates: counters are process lifetimes, so verification measures an advancing push delta instead of absolute zero failures.',
}, async () => {
  const components = ['client-core', 'client-daemon']
  const nodeId = '605c5915-5bec-4471-b602-6555d1463f7f'
  const script = nodeMetricsRemoteScript('test', nodeId, components)
  checkpoint.ok(script.includes(nodeId) && script.includes('client-daemon') && script.includes('ICODE_METRICS_TOKEN'))
  checkpoint.throws(() => nodeMetricsRemoteScript('test', '../bad', components), /invalid node identifier/)
  checkpoint.throws(() => nodeMetricsRemoteScript('test', nodeId, []), /invalid node components/)
  const report = (attempts: number, failures: number, overrides: Record<string, unknown> = {}) => JSON.stringify({
    up: { 'client-core': true, 'client-daemon': true },
    attempts: { 'client-core': attempts, 'client-daemon': attempts },
    failures: { 'client-core': failures, 'client-daemon': failures },
    snapshotDropped: 0,
    ...overrides,
  })
  const sample = JSON.parse(report(2, 0))
  checkpoint.deepEqual(parseNodeMetricsReport(`trace line\n${report(2, 0)}\n`, components), sample)
  const missing = JSON.stringify({
    up: { 'client-core': true, 'client-daemon': false },
    attempts: { 'client-core': 2, 'client-daemon': null },
    failures: { 'client-core': 0, 'client-daemon': null },
    snapshotDropped: 0,
  })
  let polls = 0
  const verified = await verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 5_000,
    run: async () => (++polls === 1 ? missing : polls === 2 ? report(2, 1) : report(3, 1)),
  })
  checkpoint.equal(polls, 3)
  checkpoint.equal(verified.attempts['client-daemon'], 3)
  const historical = await verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 5_000,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(2, 4) : report(3, 4)) })(),
  })
  checkpoint.equal(historical.failures['client-core'], 4, 'earlier process failures do not fail a healthy advancing push')
  const historicalDrop = await verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 5_000,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(2, 0, { snapshotDropped: 1 }) : report(3, 0, { snapshotDropped: 1 })) })(),
  })
  checkpoint.equal(historicalDrop.snapshotDropped, 1, 'earlier host-wide snapshot drops do not fail a healthy advancing push')
  let restartPolls = 0
  const afterRestart = await verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 5_000,
    run: async () => (++restartPolls === 1 ? report(180, 0) : restartPolls === 2 ? report(1, 0) : report(2, 0)),
  })
  checkpoint.equal(restartPolls, 3)
  checkpoint.equal(afterRestart.attempts['client-core'], 2)
  checkpoint.equal(afterRestart.attempts['client-daemon'], 2)
  let staggeredPolls = 0
  const afterStaggeredRestart = await verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 5_000,
    run: async () => {
      staggeredPolls += 1
      if (staggeredPolls === 1) return report(180, 0)
      if (staggeredPolls === 2) return report(180, 0, { attempts: { 'client-core': 1, 'client-daemon': 180 } })
      if (staggeredPolls === 3) return report(1, 0, { attempts: { 'client-core': 2, 'client-daemon': 1 } })
      return report(2, 0, { attempts: { 'client-core': 3, 'client-daemon': 2 } })
    },
  })
  checkpoint.equal(staggeredPolls, 4)
  checkpoint.equal(afterStaggeredRestart.attempts['client-core'], 3)
  checkpoint.equal(afterStaggeredRestart.attempts['client-daemon'], 2)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(180, 0) : report(1, 0)) })(),
  }), /node push attempts did not advance: client-core, client-daemon/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(180, 4) : count === 2 ? report(1, 1) : report(2, 1)) })(),
  }), /node push failures increased: client-core, client-daemon/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(2, 0, { snapshotDropped: 2 }) : count === 2 ? report(2, 0, { snapshotDropped: 0 }) : report(3, 0, { snapshotDropped: 1 })) })(),
  }), /snapshot-limit increased from 0 to 1/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: async () => missing,
  }), /node metrics verification failed .*missing fresh node metrics: client-daemon/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(2, 0) : report(3, 1)) })(),
  }), /node push failures increased: client-core, client-daemon/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: async () => report(2, 0),
  }), /node push attempts did not advance/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: async () => report(2, 0, { snapshotDropped: null }),
  }), /snapshot-limit counter is unavailable/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: (() => { let count = 0; return async () => (++count === 1 ? report(2, 0, { snapshotDropped: 1 }) : report(3, 0, { snapshotDropped: 2 })) })(),
  }), /snapshot-limit increased from 1 to 2/)
  await checkpoint.rejects(verifyNodeMetrics({
    target: 'root@test-host', profile: 'test', nodeId, components, pollIntervalMs: 1, timeoutMs: 30,
    run: async () => { throw new Error('remote failed') },
  }), /node metrics verification failed .*remote failed/)
})
