// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { build, type BuildOptions, type Plugin } from 'esbuild'

const repoRoot = resolve(import.meta.dirname, '../../../..')
const clientUpdateEntry = resolve(repoRoot, 'framework/client/installation/src/client-update-cli.ts')
const installationSource = resolve(repoRoot, 'framework/client/updates/src/installation.ts')

const ACTIVATION_ANCHOR = 'await activateFullInstallationAssets(binding, previous, migrateServiceManager)'
const AFTER_START_ANCHOR = "await executeManagement((await this.bound()).installation, 'start')"
const RECOVERY_ANCHOR = 'restarted = await restoreFullInstallationAssets(binding, previous, migrateServiceManager)'

export interface InstallerSourcePatch {
  label: string
  anchor: string
  injection: string
}

export type InstallerFaultMode =
  | 'windows-activation'
  | 'windows-after-start'
  | 'windows-recovery'
  | 'windows-interrupt'
  | 'macos-readiness'
  | 'macos-cutover'

const FAULT_PATCHES: Record<InstallerFaultMode, readonly InstallerSourcePatch[]> = {
  'windows-activation': [{
    label: 'windows activation',
    anchor: ACTIVATION_ANCHOR,
    injection: 'throw new Error("native-fixture-selected-failure")',
  }],
  'windows-after-start': [{
    label: 'windows after-start',
    anchor: AFTER_START_ANCHOR,
    injection: 'throw new Error("native-fixture-selected-failure")',
  }],
  'windows-recovery': [
    {
      label: 'windows activation',
      anchor: ACTIVATION_ANCHOR,
      injection: 'throw new Error("native-fixture-selected-failure")',
    },
    {
      label: 'windows recovery',
      anchor: RECOVERY_ANCHOR,
      injection: [
        "const fixtureFs = await import('node:fs/promises'), fixturePath = await import('node:path')",
        'try {',
        "  const marker = await fixtureFs.open(fixturePath.join(this.root, 'logs/fixture-recovery-interrupted'), 'wx')",
        "  await marker.close(); throw new Error('native-fixture-rollback-interruption')",
        "} catch (fixtureError) { if ((fixtureError as NodeJS.ErrnoException).code !== 'EEXIST') throw fixtureError }",
      ].join('\n'),
    },
  ],
  'windows-interrupt': [{
    label: 'windows interrupt',
    anchor: ACTIVATION_ANCHOR,
    injection: [
      "const fixtureFs = await import('node:fs/promises'), fixturePath = await import('node:path')",
      "await fixtureFs.writeFile(fixturePath.join(this.root, 'logs/fixture-migration-interrupted'), 'cutover')",
      "process.kill(process.pid, 'SIGKILL')",
    ].join('\n'),
  }],
  'macos-readiness': [{
    label: 'macOS readiness',
    anchor: AFTER_START_ANCHOR,
    injection: 'throw new Error("macOS fixture rejected the running Node candidate")',
  }],
  'macos-cutover': [{
    label: 'macOS cutover',
    anchor: ACTIVATION_ANCHOR,
    injection: [
      "const fixtureFs = await import('node:fs/promises'), fixturePath = await import('node:path')",
      "await fixtureFs.writeFile(fixturePath.join(this.root, 'logs/fixture-migration-interrupted'), record.target.id)",
      "process.kill(process.pid, 'SIGKILL')",
    ].join('\n'),
  }],
}

export const INSTALLER_FAULT_MODES = Object.keys(FAULT_PATCHES) as InstallerFaultMode[]

export function injectInstallerSourceFaults(source: string, patches: readonly InstallerSourcePatch[]): string {
  if (!patches.length) throw new Error('installer fault injection requires at least one source patch')
  let patched = source
  for (const patch of patches) {
    const matches = patched.split(patch.anchor).length - 1
    if (matches === 0) {
      throw new Error(`installer fault anchor not found (${patch.label}): ${patch.anchor}`)
    }
    if (matches > 1) {
      throw new Error(`installer fault anchor matched ${matches} times (${patch.label}): ${patch.anchor}`)
    }
    patched = patched.replace(patch.anchor, () => `${patch.anchor};\n${patch.injection}`)
  }
  return patched
}

function sameFilePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

export async function buildFaultInjectedClientUpdate(
  fault: InstallerFaultMode | readonly InstallerSourcePatch[],
  buildVersion: string,
): Promise<Buffer> {
  const patches = typeof fault === 'string' ? FAULT_PATCHES[fault] : fault
  if (!patches.length) throw new Error('installer fault injection requires at least one source patch')
  const targetRealPath = await realpath(installationSource)
  const outdir = await mkdtemp(join(tmpdir(), 'icode-installer-fault-'))
  let injected = false
  const plugin: Plugin = {
    name: 'installer-source-fault-injection',
    setup(buildPlugin) {
      buildPlugin.onLoad({ filter: /installation\.ts$/ }, async args => {
        if (!sameFilePath(await realpath(args.path), targetRealPath)) return undefined
        const source = await readFile(args.path, 'utf8')
        const contents = injectInstallerSourceFaults(source, patches)
        injected = true
        return { contents, loader: 'ts', resolveDir: dirname(args.path) }
      })
    },
  }
  const options: BuildOptions = {
    entryPoints: { 'deploy/client-update': clientUpdateEntry },
    outdir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: true,
    keepNames: true,
    external: ['esbuild'],
    define: { 'process.env.ICODE_BUILD_COMPONENT_VERSION': JSON.stringify(buildVersion) },
    sourcemap: true,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const __filename = import.meta.filename; const __dirname = import.meta.dirname;" },
    plugins: [plugin],
  }
  try {
    await build(options)
    if (!injected) {
      throw new Error(`installer fault injection plugin did not intercept ${installationSource}`)
    }
    return await readFile(join(outdir, 'deploy/client-update.js'))
  } finally {
    await rm(outdir, { recursive: true, force: true })
  }
}
