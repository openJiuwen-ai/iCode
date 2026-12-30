// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { endChildStdin } from '../../../../../framework/shared/shutdown/child-stdin.js'
import { loadMonitoringAssets, monitoringAssetDigests } from './assets.js'
import { grafanaSha256, grafanaVersion, monitoringLayout, parseMemoryLimitBytes, type MonitoringLayout } from './render.js'
import { runRemoteNode, verifyRemoteMonitoring } from './verify.js'

const monitoringRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

interface DeployOptions {
  target: string
  environment: string
  grafana: boolean
  verifyOnly: boolean
  dryRun: boolean
}

function parseArguments(argv: string[]): DeployOptions {
  const options: DeployOptions = { target: '', environment: '', grafana: false, verifyOnly: false, dryRun: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument === '--target') options.target = argv[++index] ?? ''
    else if (argument === '--environment') options.environment = argv[++index] ?? ''
    else if (argument === '--with-grafana') options.grafana = true
    else if (argument === '--verify') options.verifyOnly = true
    else if (argument === '--dry-run') options.dryRun = true
    else throw new Error(`unknown argument: ${argument}`)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]+$/.test(options.target)) throw new Error('usage: deploy-monitoring.sh --target SSH_TARGET --environment test|prod|main [--with-grafana] [--verify] [--dry-run]')
  monitoringLayout(options.environment)
  return options
}

function runProgram(program: string, args: string[], input?: string, timeoutMs = 900_000): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(program, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    let failure: Error | undefined
    const timer = setTimeout(() => { failure = new Error(`${program} timed out after ${timeoutMs} ms`); child.kill('SIGKILL') }, timeoutMs)
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.once('error', error => { failure ??= error })
    child.once('close', code => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (code === 0) accept(stdout)
      else reject(new Error(`${program} failed (${code}): ${stderr.slice(-4000)}`))
    })
    if (input !== undefined && child.stdin) endChildStdin(child.stdin, input, {
      ignoreEpipe: false,
      onError: error => {
        failure ??= error
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      },
    })
  })
}

function stackSettingsScript(profile: string): string {
  const layout = monitoringLayout(profile)
  return `const fs = require('node:fs')
const lines = fs.readFileSync('/opt/icode-teams/' + ${JSON.stringify(layout.profile)} + '/stack.env', 'utf8').split(/\\r?\\n/)
const value = name => {
  const line = lines.find(item => item.startsWith(name + '='))
  return line === undefined ? '' : line.slice(name.length + 1)
}
const port = value('ICODE_CONTROL_BIND_PORT')
const memory = value('ICODE_CONTROL_MEMORY_LIMIT')
const token = value('ICODE_METRICS_TOKEN')
const origin = value('ICODE_ARTIFACT_ARCHIVE_ORIGIN')
if (!/^\\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('installed stack.env has no valid ICODE_CONTROL_BIND_PORT')
if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('installed stack.env has no valid ICODE_METRICS_TOKEN')
if (!memory) throw new Error('installed stack.env has no ICODE_CONTROL_MEMORY_LIMIT')
if (!/^https:\\/\\/[^/]+$/.test(origin)) throw new Error('installed stack.env has no explicit HTTPS ingress origin')
console.log(JSON.stringify({ port: Number(port), memory, origin }))`
}

function installScript(layout: MonitoringLayout): string {
  const { profile, prometheusRoot, prometheusData, prometheusService, prometheusPort, grafanaRoot, grafanaData, grafanaService, grafanaPort, grafanaBinary } = layout
  return `set -eu
profile=$1
staging=$2
with_grafana=$3
root="/opt/icode-teams/$profile"
test "$profile" = ${JSON.stringify(profile)} || { echo "monitoring profile mismatch" >&2; exit 1; }
test -f "$root/stack.env" || { echo "installed stack is missing" >&2; exit 1; }
for file in prometheus.yml icode-teams.rules.yml icode-teams.test.yml icode-teams-overview.json; do
  test -f "$staging/$file" || { echo "staged monitoring file is missing: $file" >&2; exit 1; }
done
if [ -e /etc/systemd/system/prometheus.service ] && [ ! -L /etc/systemd/system/prometheus.service ]; then
  echo "conflicting operator prometheus.service exists; retire it before installing iCode monitoring" >&2
  exit 1
fi
if systemctl is-active --quiet prometheus.service 2>/dev/null; then
  echo "active host prometheus.service conflicts with iCode monitoring; retire it first" >&2
  exit 1
fi
if [ -e /etc/systemd/system/icode-prometheus.service ] || systemctl cat icode-prometheus.service >/dev/null 2>&1; then
  echo "legacy host-wide icode-prometheus.service conflicts with profile-isolated monitoring; retire it first" >&2
  exit 1
fi
systemctl mask prometheus.service >/dev/null 2>&1 || true
if ! command -v prometheus >/dev/null 2>&1 || ! command -v promtool >/dev/null 2>&1; then
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends prometheus >/dev/null 2>&1; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends prometheus
  fi
fi
command -v prometheus >/dev/null 2>&1 && command -v promtool >/dev/null 2>&1 || { echo "prometheus and promtool are required" >&2; exit 1; }
if systemctl is-active --quiet prometheus.service 2>/dev/null; then systemctl stop prometheus.service; fi
prometheus_bin=$(command -v prometheus)
id -u icode-prometheus >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin icode-prometheus
install -d -m 0755 ${prometheusRoot} ${prometheusRoot}/rules
install -d -m 0750 -o icode-prometheus -g icode-prometheus ${prometheusData}
token=$(sed -n 's/^ICODE_METRICS_TOKEN=//p' "$root/stack.env" | head -1)
test -n "$token" || { echo "ICODE_METRICS_TOKEN is required in installed stack.env" >&2; exit 1; }
(umask 027 && printf '%s\\n' "$token" > ${prometheusRoot}/metrics-token)
chown root:icode-prometheus ${prometheusRoot}/metrics-token
chmod 0640 ${prometheusRoot}/metrics-token
install -m 0644 "$staging/prometheus.yml" ${prometheusRoot}/prometheus.yml
install -m 0644 "$staging/icode-teams.rules.yml" ${prometheusRoot}/rules/icode-teams.rules.yml
install -m 0644 "$staging/icode-teams.test.yml" ${prometheusRoot}/rules-test.yml
promtool check config ${prometheusRoot}/prometheus.yml
promtool check rules ${prometheusRoot}/rules/icode-teams.rules.yml
(cd ${prometheusRoot} && promtool test rules rules-test.yml)
cat > /etc/systemd/system/${prometheusService} <<UNIT
[Unit]
Description=iCode Teams Prometheus (${profile})
After=network-online.target
Wants=network-online.target

[Service]
User=icode-prometheus
Group=icode-prometheus
ExecStart=$prometheus_bin --config.file=${prometheusRoot}/prometheus.yml --storage.tsdb.path=${prometheusData} --storage.tsdb.retention.time=15d --storage.tsdb.retention.size=2GB --web.listen-address=127.0.0.1:${prometheusPort}
Restart=on-failure
RestartSec=5s
MemoryMax=384M
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable ${prometheusService} >/dev/null
systemctl restart ${prometheusService}
ready=false
for attempt in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:${prometheusPort}/-/ready >/dev/null 2>&1; then ready=true; break; fi
  sleep 2
done
if [ "$ready" != true ]; then journalctl -u ${prometheusService} --no-pager -n 40 >&2 || true; echo "Prometheus did not become ready" >&2; exit 1; fi
if [ "$with_grafana" = 1 ]; then
  arch=$(uname -m)
  case "$arch" in
    aarch64|arm64) garch=arm64; gsha=${grafanaSha256.arm64} ;;
    x86_64|amd64) garch=amd64; gsha=${grafanaSha256.amd64} ;;
    *) echo "unsupported architecture for Grafana: $arch" >&2; exit 1 ;;
  esac
  if [ ! -x ${grafanaBinary} ]; then
    install -d -m 0700 -o root -g root /var/cache/icode-monitoring
    grafana_stage=$(mktemp -d /var/cache/icode-monitoring/grafana.XXXXXXXX)
    tarball="$grafana_stage/grafana-${grafanaVersion}.linux-$garch.tar.gz"
    if ! (curl -fsSL --retry 5 --retry-all-errors -o "$tarball" "https://dl.grafana.com/oss/release/grafana-${grafanaVersion}.linux-$garch.tar.gz" && echo "$gsha  $tarball" | sha256sum -c - >/dev/null); then
      rm -rf "$grafana_stage"
      echo "Grafana download or checksum failed" >&2
      exit 1
    fi
    mkdir -p /opt/icode-grafana
    tar -xzf "$tarball" -C /opt/icode-grafana --strip-components=1
    rm -rf "$grafana_stage"
    chown -R root:root /opt/icode-grafana
  fi
  id -u icode-grafana >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin icode-grafana
  install -d -m 0750 -o icode-grafana -g icode-grafana ${grafanaData} ${grafanaData}/log
  install -d -m 0755 ${grafanaRoot} ${grafanaRoot}/provisioning ${grafanaRoot}/provisioning/datasources ${grafanaRoot}/provisioning/dashboards ${grafanaRoot}/dashboards
  install -m 0644 "$staging/icode-teams-overview.json" ${grafanaRoot}/dashboards/icode-teams-overview.json
  if [ ! -s ${grafanaRoot}/admin-password ]; then
    (umask 077 && openssl rand -hex 24 > ${grafanaRoot}/admin-password)
    chown root:root ${grafanaRoot}/admin-password
  fi
  admin_password=$(cat ${grafanaRoot}/admin-password)
  install -d -m 0700 -o root -g root /var/cache/icode-monitoring
  grafana_ini=$(mktemp /var/cache/icode-monitoring/grafana.ini.XXXXXXXX)
  (umask 027 && cat > "$grafana_ini" <<'INI'
[paths]
data = ${grafanaData}
logs = ${grafanaData}/log
plugins = ${grafanaData}/plugins
provisioning = ${grafanaRoot}/provisioning

[server]
http_addr = 127.0.0.1
http_port = ${grafanaPort}

[security]
admin_user = admin
admin_password = __ADMIN_PASSWORD__
disable_gravatar = true

[auth.anonymous]
enabled = false

[users]
allow_sign_up = false
INI
  )
  sed -i "s|__ADMIN_PASSWORD__|$admin_password|" "$grafana_ini"
  install -m 0640 -o root -g icode-grafana "$grafana_ini" ${grafanaRoot}/grafana.ini
  rm -f "$grafana_ini"
  cat > ${grafanaRoot}/provisioning/datasources/icode-prometheus.yml <<'YAML'
apiVersion: 1
datasources:
  - name: icode-prometheus
    uid: icode-prometheus
    type: prometheus
    access: proxy
    url: http://127.0.0.1:${prometheusPort}
    isDefault: true
    editable: false
YAML
  cat > ${grafanaRoot}/provisioning/dashboards/icode-teams.yml <<'YAML'
apiVersion: 1
providers:
  - name: icode-teams
    orgId: 1
    folder: ""
    type: file
    disableDeletion: true
    allowUiUpdates: false
    updateIntervalSeconds: 60
    options:
      path: ${grafanaRoot}/dashboards
YAML
  cat > /etc/systemd/system/${grafanaService} <<'UNIT'
[Unit]
Description=iCode Teams Grafana (${profile})
After=network-online.target ${prometheusService}
Wants=network-online.target

[Service]
User=icode-grafana
Group=icode-grafana
ExecStart=${grafanaBinary} server --homepath /opt/icode-grafana --config ${grafanaRoot}/grafana.ini
Restart=on-failure
RestartSec=5s
MemoryMax=384M
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable ${grafanaService} >/dev/null
  systemctl restart ${grafanaService}
  ready=false
  for attempt in $(seq 1 45); do
    if curl -fsS http://127.0.0.1:${grafanaPort}/api/health >/dev/null 2>&1; then ready=true; break; fi
    sleep 2
  done
  if [ "$ready" != true ]; then journalctl -u ${grafanaService} --no-pager -n 40 >&2 || true; echo "Grafana did not become ready" >&2; exit 1; fi
fi`
}

export async function deployMonitoring(options: DeployOptions) {
  const layout = monitoringLayout(options.environment)
  const profile = layout.profile
  const settings = JSON.parse((await runRemoteNode(options.target, stackSettingsScript(profile))).trim().split(/\r?\n/).pop()!) as { port: number; memory: string; origin: string }
  if (!Number.isSafeInteger(settings.port) || settings.port < 1 || settings.port > 65535) throw new Error('invalid Control bind port from stack.env')
  const controlMemoryLimitBytes = parseMemoryLimitBytes(settings.memory)
  if (!/^https:\/\/[^/]+$/.test(settings.origin)) throw new Error('installed stack.env has no explicit HTTPS ingress origin')
  const assets = await loadMonitoringAssets(monitoringRoot, { profile, controlBindPort: settings.port, controlMemoryLimitBytes })
  const expected = monitoringAssetDigests(assets)
  if (options.dryRun) return { target: options.target, environment: profile, controlPort: settings.port, controlMemoryLimitBytes, prometheusPort: layout.prometheusPort, grafanaPort: layout.grafanaPort, grafana: options.grafana, origin: settings.origin }
  if (!options.verifyOnly) {
    const local = await mkdtemp(join(tmpdir(), 'icode-monitoring-'))
    let staging: string | undefined
    let workFailure: unknown
    try {
      const files: Array<[string, string]> = [
        ['prometheus.yml', assets.prometheusConfig], ['icode-teams.rules.yml', assets.rules],
        ['icode-teams.test.yml', assets.rulesTest], ['icode-teams-overview.json', assets.dashboard],
      ]
      for (const [name, content] of files) {
        const path = join(local, name)
        await writeFile(path, content, { mode: 0o600 })
        await chmod(path, 0o600)
      }
      staging = (await runProgram('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', options.target, 'mktemp -d /tmp/icode-monitoring.XXXXXXXX'])).trim()
      if (!/^\/tmp\/icode-monitoring\.[A-Za-z0-9]{8}$/.test(staging)) throw new Error('invalid remote monitoring staging directory')
      for (const [name] of files) await runProgram('scp', ['-q', '-o', 'BatchMode=yes', join(local, name), `${options.target}:${staging}/${name}`])
      await runProgram('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', options.target, 'sh', '-s', '--', profile, staging, options.grafana ? '1' : '0'], installScript(layout))
    } catch (error) {
      workFailure = error
      throw error
    } finally {
      let cleanupFailure: unknown
      if (staging) {
        try { await runProgram('ssh', ['-o', 'BatchMode=yes', options.target, `rm -rf -- '${staging}'`], undefined, 60_000) }
        catch (error) { cleanupFailure = error }
      }
      await rm(local, { recursive: true, force: true })
      if (cleanupFailure && !workFailure) throw cleanupFailure
    }
  }
  const report = await verifyRemoteMonitoring({ origin: settings.origin, target: options.target, profile, requireGrafana: options.grafana, expected, request: (url, init) => fetch(url, init), run: script => runRemoteNode(options.target, script) })
  return { verified: true, target: options.target, environment: profile, controlPort: settings.port, prometheusPort: layout.prometheusPort, grafanaPort: layout.grafanaPort, prometheusRules: report.prometheus.ruleHealth.length, firingAlerts: report.prometheus.firingAlerts, grafana: report.grafana }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseArguments(process.argv.slice(2))
  console.log(JSON.stringify(await deployMonitoring(options), null, 2))
}
