// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PlatformBom } from './releases.js'
import { compareReleaseVersions } from './release-versions.js'

export const clientPlatformFiles = {
  'client-daemon': ['daemon/index.js'],
  'client-core': ['core/index.js', 'core/plugin-worker.js', 'core/pnpm.mjs', 'core/windows-usage.exe'],
  'client-web-gateway': ['ui/server.js'],
  'client-ui': ['ui/app.js', 'ui/style.css'],
  'client-cli': ['cli/index.js'],
  'client-installer': [
    'deploy/bootstrap-client.js', 'deploy/component-runner.js', 'deploy/client-install.js', 'deploy/client-update.js', 'deploy/plugin-worker.js',
    'deploy/platform-command.js', 'deploy/management-install.js', 'deploy/client-desktop.js', 'deploy/startup-ui.js', 'deploy/windows-job.ps1', 'deploy/windows-service.ps1',
    'deploy/install.sh', 'deploy/install.ps1', 'deploy/uninstall.sh', 'deploy/uninstall.ps1',
    'deploy/posix-start.sh', 'deploy/posix-desktop.sh', 'deploy/windows-start.ps1', 'deploy/windows-desktop.ps1',
    'deploy/user-supervisor.js', 'deploy/linux-x64/process-runner', 'deploy/linux-arm64/process-runner', 'deploy/windows-managed-service.ps1', 'deploy/win32-x64/control-pipe.exe',
    'deploy/darwin-arm64/ProcessRunner.app/Contents/Info.plist', 'deploy/darwin-arm64/ProcessRunner.app/Contents/MacOS/process-runner',
    'deploy/darwin-x64/ProcessRunner.app/Contents/Info.plist', 'deploy/darwin-x64/ProcessRunner.app/Contents/MacOS/process-runner',
  ],
} as const

export type ClientPlatformId = keyof typeof clientPlatformFiles
export const clientPlatformIds = Object.keys(clientPlatformFiles) as ClientPlatformId[]
export function isClientPlatformId(value: string): value is ClientPlatformId {
  return Object.hasOwn(clientPlatformFiles, value)
}

export function isClientInstallMaterial(release: { componentId: string; clientInstall?: unknown; type?: unknown; hostApi?: unknown }): boolean {
  return isClientPlatformId(release.componentId) || release.clientInstall !== undefined || release.type === 'skill' && release.hostApi === 'skill-v1'
}

export function checkedClientPlatformBom(value: unknown): PlatformBom {
  const bom = value as Partial<PlatformBom> | null
  if (!bom || bom.product !== 'icode-teams-client' || typeof bom.version !== 'string' || !Array.isArray(bom.components)
    || bom.components.length !== clientPlatformIds.length
    || clientPlatformIds.some(id => bom.components!.filter(item => item?.componentId === id).length !== 1)) {
    throw new Error('client BOM must contain each independent platform component exactly once')
  }
  compareReleaseVersions(bom.version, bom.version)
  for (const component of bom.components) {
    if (!component || !isClientPlatformId(component.componentId) || typeof component.version !== 'string') throw new Error('invalid client BOM component')
    compareReleaseVersions(component.version, component.version)
  }
  return bom as PlatformBom
}

const componentRoots: Record<ClientPlatformId, string> = {
  'client-core': 'core', 'client-daemon': 'daemon', 'client-cli': 'cli',
  'client-installer': 'deploy', 'client-ui': 'ui', 'client-web-gateway': 'ui',
}

export function checkedClientPlatformArtifactPaths(componentId: ClientPlatformId, files: Record<string, unknown>) {
  const names = Object.keys(files)
  const seen = new Set<string>()
  if (!names.length) throw new Error('platform component artifact file ownership mismatch')
  for (const name of names) {
    const parts = name.split('/')
    const folded = name.toLowerCase()
    const gatewayPath = folded === 'ui/server.js' || folded === 'ui/server' || folded.startsWith('ui/server/')
    if (name.length > 240 || parts.length < 2 || parts[0] !== componentRoots[componentId]
      || parts.some(part => !part || part === '.' || part === '..' || /[\\:<>"|?*\x00-\x1f]/.test(part)
        || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
      || (componentId === 'client-ui' && gatewayPath)
      || (componentId === 'client-web-gateway' && !gatewayPath)
      || seen.has(folded)) throw new Error('platform component artifact file ownership mismatch')
    seen.add(folded)
  }
  for (const name of seen) {
    const parts = name.split('/')
    for (let index = 1; index < parts.length; index++) {
      if (seen.has(parts.slice(0, index).join('/'))) throw new Error('platform component artifact file ownership mismatch')
    }
  }
}
