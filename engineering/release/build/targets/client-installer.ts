// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkDeliveryInputs } from '../delivery-check.js'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { WINDOWS_ENV_HELPER_PROTOCOL } from '../../contracts/client-host-contracts.js'
import { clientPlatformFiles } from '../../contracts/client-platform.js'
import { writeComponentArtifact } from '../component-artifact.js'
import type { PackageBuildContext } from '../context.js'
import { buildNodeArtifact } from '../node-artifact.js'
import { goRuntimeNotice, writeJavascriptNotices } from '../package-licenses.js'

const entries = {
  'deploy/platform-command': 'framework/client/installation/src/platform-command.ts',
  'deploy/client-install': 'framework/client/installation/src/client-install-cli.ts',
  'deploy/client-update': 'framework/client/installation/src/client-update-cli.ts',
  'deploy/plugin-worker': 'framework/shared/plugin-isolation/plugin-worker.ts',
  'deploy/bootstrap-client': 'framework/client/installation/src/bootstrap-client.ts',
  'deploy/management-install': 'framework/client/installation/src/management-install.ts',
  'deploy/client-desktop': 'framework/client/installation/src/desktop.ts',
  'deploy/component-runner': 'framework/client/installation/src/component-runner.ts',
  'deploy/user-supervisor': 'framework/client/installation/src/user-supervisor.ts',
} as const

const installerScripts = [
  'windows-job.ps1', 'windows-managed-service.ps1', 'windows-service.ps1', 'windows-start.ps1', 'windows-desktop.ps1',
  'install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1', 'posix-start.sh', 'posix-desktop.sh',
] as const

const darwinProcessRunnerInfoPlist =
  '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
  '<key>CFBundleIdentifier</key><string>ai.icode-teams.process-runner</string>' +
  '<key>CFBundleExecutable</key><string>process-runner</string><key>CFBundleName</key><string>Teams Process Runner</string>' +
  '<key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>'

export async function buildClientInstaller(context: PackageBuildContext): Promise<void> {
  if (!context.has('client-installer')) return
  const version = context.componentVersion('client-installer')
  await buildNodeArtifact(entries, 'dist', version, {}, {
    notices: { 'dist/deploy/client-install.js': [await goRuntimeNotice()] },
  })
  const startup = await build({
    metafile: true,
    entryPoints: ['framework/client/ui/src/startup-app.tsx'],
    outfile: 'dist/deploy/startup-ui.js',
    bundle: true,
    platform: 'browser',
    format: 'esm',
    minify: true,
  })
  await checkDeliveryInputs([startup.metafile])
  await writeJavascriptNotices(startup.metafile)
  await mkdir('dist/deploy', { recursive: true })
  for (const name of installerScripts) {
    await cp(`framework/client/installation/src/${name}`, `dist/deploy/${name}`)
  }
  for (const arch of ['arm64', 'x64']) {
    await writeFile(`dist/deploy/darwin-${arch}/ProcessRunner.app/Contents/Info.plist`, darwinProcessRunnerInfoPlist)
  }
  await writeComponentArtifact('client-installer', version, clientPlatformFiles['client-installer'], {
    supportedUiApis: [...SUPPORTED_UI_API_VERSIONS],
    windowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL,
  })
}
