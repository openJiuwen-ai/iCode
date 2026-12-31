// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage } from 'node:http'
import { jsonBody } from '../../../../../framework/shared/http/http.js'
import { checkedReinstallComponents, type ReinstallComponent } from '../../../../../framework/client/installation/src/install-plan.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { BundleArtifact } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { BuiltinSkillArtifact } from '../../../../../framework/shared/plugin-contracts/builtin-skills.js'
import type { InstallArtifact } from '../../../../../framework/client/installation/src/install-plan.js'
import { WINDOWS_ENV_HELPER_BUNDLE_MARKER, WINDOWS_ENV_HELPER_PROTOCOL, derivePluginHostContracts, type ClientHostContractVersion, type WindowsEnvHelperProtocol } from '../../../../../engineering/release/contracts/client-host-contracts.js'

const exec = promisify(execFile)

export async function platformInstallReinstallBaseline(request: IncomingMessage): Promise<string | undefined> {
  if (request.method === 'GET') return undefined
  if (request.method !== 'POST') throw new Error('unsupported native install planning method')
  const input = await jsonBody<{ components: ReinstallComponent[]; inventorySha256: string }>(request, 65_536)
  checkedReinstallComponents(input.components)
  if (!/^[a-f0-9]{64}$/.test(input.inventorySha256)) throw new Error('invalid native reinstall inventory baseline')
  return input.inventorySha256
}

export async function installationPlanFixture(directory: string, components: string, version: string, plugins: BundleArtifact[], options?: {
  skills?: BuiltinSkillArtifact[]
  publishers?: Record<string, string>
  appArchive?: 'app.zip' | 'app.tar.gz'
}) {
  const blobs = new Map<string, Buffer>()
  const archive = (bytes: Buffer) => {
    const digest = sha256(bytes)
    blobs.set(digest, bytes)
    return { sha256: digest, size: bytes.length }
  }
  const artifacts: Array<Omit<InstallArtifact, 'url'>> = []
  for (const componentId of clientPlatformIds) {
    const bytes = await readFile(join(components, 'components', componentId, 'artifact.json'))
    const artifact = JSON.parse(bytes.toString()) as { componentId: string; version: string; supportedUiApis?: string[]; clientHostContractVersion?: ClientHostContractVersion; windowsEnvHelperProtocol?: WindowsEnvHelperProtocol; requiresWindowsEnvHelperProtocol?: WindowsEnvHelperProtocol }
    if (artifact.componentId !== componentId) throw new Error('platform fixture artifact identity mismatch')
    artifacts.push({ componentId, version: artifact.version, type: 'platform', hostApi: 'component-v1', dependencies: [],
      ...(artifact.supportedUiApis === undefined ? {} : { supportedUiApis: artifact.supportedUiApis }),
      ...(artifact.clientHostContractVersion === undefined ? {} : { clientHostContractVersion: artifact.clientHostContractVersion }),
      ...(artifact.windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol }),
      ...(artifact.requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol }), ...archive(bytes) })
  }
  for (const bundle of plugins) {
    const bytes = Buffer.from(JSON.stringify(bundle))
    const hostContracts = derivePluginHostContracts(bundle.manifest)
    const businessBundle = typeof bundle.manifest.business === 'string' ? bundle.files[bundle.manifest.business] : undefined
    const requiresWindowsEnvHelperProtocol = typeof businessBundle === 'string' && businessBundle.includes(WINDOWS_ENV_HELPER_BUNDLE_MARKER)
      ? WINDOWS_ENV_HELPER_PROTOCOL
      : undefined
    artifacts.push({ componentId: bundle.manifest.id, version: bundle.manifest.version, publisher: options?.publishers?.[bundle.manifest.id] ?? 'icode-teams-official', type: 'feature', hostApi: bundle.manifest.hostApi,
      ...(bundle.manifest.uiApi === undefined ? {} : { uiApi: bundle.manifest.uiApi }), dependencies: bundle.manifest.dependencies ?? [],
      ...(bundle.manifest.startup === undefined ? {} : { startup: bundle.manifest.startup }),
      ...(bundle.manifest.sourceKind === undefined ? {} : { sourceKind: bundle.manifest.sourceKind }),
      ...(bundle.manifest.runtimePlatform === undefined ? {} : { runtimePlatform: bundle.manifest.runtimePlatform }),
      ...(hostContracts === undefined ? {} : { hostContracts }),
      ...(requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol }), ...archive(bytes) })
  }
  for (const skill of options?.skills ?? []) {
    const bytes = Buffer.from(JSON.stringify(skill))
    artifacts.push({ componentId: skill.componentId, version: skill.version, publisher: 'icode-teams-official', type: 'skill', hostApi: 'skill-v1',
      dependencies: skill.dependencies ?? [], ...archive(bytes) })
  }
  const engine = join(directory, 'engine-fixture')
  await mkdir(engine)
  if (process.platform === 'win32') {
    const source = join(engine, 'Fixture.cs')
    await writeFile(source, `using System; using System.IO;
public class Fixture {
 public static int Main(string[] args) {
  string root = Environment.GetEnvironmentVariable("PYAPP_INSTALL_DIR_CHRYS");
  if (String.IsNullOrEmpty(root) || args.Length != 1) return 2;
  string marker = Path.Combine(root, "fixture-version");
  if (args[0] == "--help") { Directory.CreateDirectory(root); File.WriteAllText(marker, "0.7.10"); return 0; }
  if (args[0] == "--version" && File.Exists(marker)) { Console.WriteLine(File.ReadAllText(marker)); return 0; }
  return 3;
 }
}`)
    const quote = (value: string) => value.replaceAll("'", "''")
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; Add-Type -Path '${quote(source)}' -OutputAssembly '${quote(join(engine, 'chrys.exe'))}' -OutputType ConsoleApplication`])
  } else {
    await writeFile(join(engine, 'chrys'), `#!/bin/sh
set -eu
case "$1" in
 --help) mkdir -p "$PYAPP_INSTALL_DIR_CHRYS"; printf '0.7.10\\n' > "$PYAPP_INSTALL_DIR_CHRYS/fixture-version" ;;
 --version) cat "$PYAPP_INSTALL_DIR_CHRYS/fixture-version" ;;
 *) exit 2 ;;
esac
`, { mode: 0o755 })
  }
  const engineArchive = join(directory, 'engine.tar')
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar'
  await exec(tar, ['-cf', engineArchive, '-C', engine, process.platform === 'win32' ? 'chrys.exe' : 'chrys'])
  artifacts.push({ componentId: 'chrys-engine', version: '0.7.10', type: 'runtime', dependencies: [], ...archive(await readFile(engineArchive)) })
  const appName = options?.appArchive ?? 'app.zip'
  const app = archive(await readFile(join(directory, appName)))
  const runtimeName = process.platform === 'win32' ? 'runtime.zip' : 'runtime.tar.gz'
  const node = archive(await readFile(join(directory, runtimeName)))
  return {
    blobs,
    plan(origin: string, environment: 'prod' | 'test', reinstallBaseline?: string) {
      const url = (digest: string) => `${origin}/client-artifacts/sha256/${digest}`
      const content = { schemaVersion: 2, environment, platform: `${process.platform}-${process.arch}`, version,
        artifacts: artifacts.map(artifact => ({ ...artifact, url: url(artifact.sha256) })),
        ...(reinstallBaseline ? { reinstallBaseline } : {}),
        transport: { app: { fileName: appName, ...app, url: url(app.sha256) },
          node: { fileName: runtimeName, version: process.versions.node, ...node, url: url(node.sha256) } } }
      return { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
    },
  }
}
