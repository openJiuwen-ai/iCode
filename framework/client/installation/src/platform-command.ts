// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute,join,resolve } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import { clientPlatformFiles } from '../../../../engineering/release/contracts/client-platform.js'
import { observeLocal } from '../../../../observability/telemetry/src/observe-local.js'
import { activePlatformComponent,platformComponentByDigest } from './platform-component-store.js'

const [root, componentId, entry, ...args] = process.argv.slice(2)
const entries: Record<string, readonly string[]> = {
  'client-cli': ['cli/index.js'],
  'client-installer': ['deploy/client-install.js', 'deploy/client-update.js', 'deploy/management-install.js', 'deploy/component-runner.js', 'deploy/client-desktop.js'],
}
const pin = componentId === 'client-installer' && entry === '--pin' && !args.length
const nativePath = componentId === 'client-installer' && entry === '--path' && args.length === 1
  && clientPlatformFiles['client-installer'].some(file => file === args[0] && /\.(sh|ps1)$/.test(file))
if (!root || !isAbsolute(root)) throw new Error('invalid installed platform command')
process.env.ICODE_INSTALL_ROOT = resolve(root)
const dataDir = join(resolve(root), 'state')
process.env.ICODE_DATA_DIR = dataDir
const verifiedInstallerSymbol = Symbol.for('icode.platformCommand.verifiedInstaller')
type VerifiedInstaller = Awaited<ReturnType<typeof activePlatformComponent>>
const handoff = (globalThis as Record<symbol, { dataDir: string; dispatcher: string; installer: VerifiedInstaller } | undefined>)[verifiedInstallerSymbol]
const reuseVerifiedInstaller = componentId === 'client-cli'
  && handoff !== undefined
  && handoff.dataDir === dataDir
  && handoff.dispatcher === fileURLToPath(import.meta.url)
  && handoff.installer.sha256 === process.env.ICODE_INSTALLER_SHA256
if (reuseVerifiedInstaller) delete (globalThis as Record<symbol, unknown>)[verifiedInstallerSymbol]

const installer = reuseVerifiedInstaller
  ? handoff!.installer
  : await observeLocal(root, 'client.platform.resolve', {
    component: Object.hasOwn(entries, componentId) ? componentId : 'unknown',
    entry: pin ? '--pin' : nativePath ? '--path' : entries[componentId]?.includes(entry) ? entry : 'unknown',
  }, async () => {
    if (!pin && !nativePath && !entries[componentId]?.includes(entry)) throw new Error('invalid installed platform command')
    return process.env.ICODE_INSTALLER_SHA256
      ? platformComponentByDigest(dataDir, 'client-installer', process.env.ICODE_INSTALLER_SHA256)
      : activePlatformComponent(dataDir, 'client-installer')
  })
const dispatcher = join(installer.directory, 'deploy/platform-command.js')
process.env.ICODE_INSTALLER_SHA256 = installer.sha256
if (!nativePath && fileURLToPath(import.meta.url) !== dispatcher) {
  if (componentId === 'client-cli') {
    (globalThis as Record<symbol, unknown>)[verifiedInstallerSymbol] = { dataDir, dispatcher, installer }
  }
  await import(pathToFileURL(dispatcher).href)
} else {
  class CommandExit extends Error {}
  try {
    await observeLocal(root, 'client.platform.invoke', { component: componentId, entry }, async operation => {
      const selected = componentId === 'client-installer'
        ? installer
        : await activePlatformComponent(dataDir, componentId as 'client-cli' | 'client-installer')
      operation.event('client.platform.selected', { component: componentId, entry, version: selected.version, digest: selected.sha256 })
      if (pin) {
        console.log(selected.sha256)
      } else if (nativePath) {
        console.log(join(selected.directory, args[0]))
      } else {
        process.env.ICODE_COMPONENT_VERSION = selected.version
        if (process.platform === 'win32') {
          for (const key of Object.keys(process.env)) {
            if (key.toUpperCase() === 'ICODE_FILE_LOCK_HELPER') delete process.env[key]
          }
          process.env.ICODE_FILE_LOCK_HELPER = join(installer.directory, 'deploy/win32-x64/control-pipe.exe')
        }
        if (componentId === 'client-installer') {
          if (entry === 'deploy/component-runner.js') delete process.env.ICODE_INSTALLER_SHA256
          else process.env.ICODE_INSTALLER_SHA256 = selected.sha256
        }
        const file = join(selected.directory, entry)
        process.argv = [process.execPath, file, ...args]
        await import(pathToFileURL(file).href)
      }
      const exitCode = Number(process.exitCode ?? 0)
      operation.event('client.platform.result', { component: componentId, entry, exitCode, version: selected.version })
      operation.result({ exitCode, version: selected.version })
      if (exitCode !== 0) throw new CommandExit('installed command returned a nonzero exit code')
    })
  } catch (error) {
    if (!(error instanceof CommandExit)) throw error
  }
}
