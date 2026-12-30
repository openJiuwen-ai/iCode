// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { join } from 'node:path'
import type { InstallationBinding } from './installation.js'
import type { ServiceName } from './lifecycle.js'

export const component = (name: ServiceName) => name === 'daemon' ? 'client-daemon' : 'client-web-gateway'
export const serviceLabel = (binding: InstallationBinding, name: ServiceName) => `ai.icode-teams${binding.profile === 'test' ? '-test' : ''}${binding.instance ? `-${binding.instance}` : ''}.${name}`
export const unitName = (binding: InstallationBinding, name: ServiceName) => `icode-teams${binding.profile === 'test' ? '-test' : ''}${binding.instance ? `-${binding.instance}` : ''}-${name}.service`
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
const systemd = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"'
export function systemdUnit(binding: InstallationBinding, name: ServiceName): string {
  return `[Unit]\nDescription=iCode Teams ${binding.profile} ${name}\nAfter=network-online.target\n[Service]\nType=simple\nEnvironment=${systemd(`ICODE_INSTALL_ROOT=${binding.root}`)}\nExecStart=${systemd(join(binding.root, 'app/dist/deploy/posix-start.sh')).replaceAll('$', () => '$$')} ${component(name)}\nKillMode=control-group\nTimeoutStopSec=20\nRestart=always\nRestartSec=2\n[Install]\nWantedBy=default.target\n`
}
export function launchdPlist(binding: InstallationBinding, name: ServiceName): string {
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>Label</key><string>${xml(serviceLabel(binding, name))}</string><key>ProgramArguments</key><array><string>${xml(join(binding.root, 'app/dist/deploy/posix-start.sh'))}</string><string>${component(name)}</string></array>
<key>EnvironmentVariables</key><dict><key>ICODE_INSTALL_ROOT</key><string>${xml(binding.root)}</string><key>ICODE_BOOTSTRAP_LOG</key><string>${xml(join(binding.root, `logs/bootstrap/${name}.log`))}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ExitTimeOut</key><integer>20</integer></dict></plist>\n`
}
