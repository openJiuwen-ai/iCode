// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { watch } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { MarketRequest } from './plugin-market.js'
import { CliUsageError, type CliRegistry } from './registry.js'

const pluginIdPattern = /^[a-z0-9][a-z0-9-]*$/

function checkedPluginId(value: unknown): string {
  const id = String(value ?? '')
  if (!pluginIdPattern.test(id)) throw new CliUsageError(`invalid plugin id: ${id}`)
  return id
}

function checkedLocalPath(value: unknown): string {
  const raw = String(value ?? '')
  if (!raw.trim() || raw.includes('\0')) throw new CliUsageError('local plugin path must be a non-empty file or directory path')
  return resolve(raw)
}

function ignoredWatchPath(filename: string | Buffer | null): boolean {
  if (!filename) return false
  const parts = String(filename).replace(/\\/g, '/').split('/')
  return parts.some(part => part === '.git' || part === 'node_modules')
}

interface LocalPluginResult {
  component?: { id?: string; version?: string; installation?: { digest?: string } }
  local?: { path?: string }
}

async function watchLocalDirectory(request: MarketRequest, initial: LocalPluginResult): Promise<number> {
  const id = checkedPluginId(initial.component?.id)
  const directory = checkedLocalPath(initial.local?.path)
  console.log(JSON.stringify({
    ok: true,
    watching: directory,
    id,
    version: initial.component?.version,
    digest: initial.component?.installation?.digest,
  }))
  let running: Promise<void> | undefined
  let pending = false
  let stopping = false
  let lastReloadFailed = false
  let timer: NodeJS.Timeout | undefined

  const trigger = () => {
    pending = true
    if (running) return
    running = (async () => {
      do {
        pending = false
        try {
          const response = await request(`/api/local-plugins/${id}/reload`, { watchedPath: directory }) as { plugins: LocalPluginResult[] }
          const result = response.plugins.find(plugin => plugin.component?.id === id)
          if (!result) throw new Error(`watched local plugin is no longer installed: ${id}`)
          lastReloadFailed = false
          process.exitCode = 0
          console.log(JSON.stringify({
            ok: true,
            id: result.component?.id,
            version: result.component?.version,
            digest: result.component?.installation?.digest,
          }))
        } catch (error) {
          lastReloadFailed = true
          process.exitCode = 1
          console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
      } while (pending && !stopping)
    })().finally(() => { running = undefined })
  }

  await new Promise<void>((resolveWatch, rejectWatch) => {
    const watcher = watch(directory, { recursive: true }, (_event, filename) => {
      if (stopping || ignoredWatchPath(filename)) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { trigger() }, 150)
    })
    const stop = () => {
      stopping = true
      if (timer) clearTimeout(timer)
      watcher.close()
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      void (running ?? Promise.resolve()).finally(resolveWatch)
    }
    watcher.once('error', error => {
      stopping = true
      if (timer) clearTimeout(timer)
      watcher.close()
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      rejectWatch(error)
    })
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return lastReloadFailed ? 1 : 0
}

export function registerLocalPluginCommands(registry: CliRegistry, request: MarketRequest): void {
  registry.register({
    definition: {
      path: ['plugin-install-local'],
      description: 'Install or reload a local Host API 6 third-party Native plugin from a directory or npm pack .tgz',
      arguments: [{ name: 'path', type: 'string', required: true, description: 'Local plugin directory (with manifest.json or package.json) or .tgz package path' }],
      options: [{ name: 'watch', type: 'boolean', description: 'Watch a local plugin directory and reload automatically on changes' }],
    },
    async execute(values) {
      const target = checkedLocalPath(values.path)
      const watchMode = values.watch === true
      if (watchMode) {
        let info
        try { info = await stat(target) } catch (error) {
          throw new CliUsageError(error instanceof Error ? error.message : String(error))
        }
        if (!info.isDirectory()) throw new CliUsageError('--watch requires a local plugin directory, not a .tgz file')
      }
      const installed = await request('/api/local-plugins/install', { path: target }) as LocalPluginResult
      if (!watchMode) return { exitCode: 0, value: installed }
      const exitCode = await watchLocalDirectory(request, installed)
      return { exitCode, value: undefined }
    },
  })
  registry.register({
    definition: {
      path: ['plugin-local-list'],
      description: 'List locally installed third-party Native plugins',
    },
    async execute() {
      return { exitCode: 0, value: await request('/api/local-plugins') }
    },
  })
  registry.register({
    definition: {
      path: ['plugin-local-reload'],
      description: 'Reload a locally installed plugin from its recorded local source path',
      arguments: [{ name: 'id', type: 'string', required: true, description: 'Installed local plugin ID' }],
    },
    async execute(values) {
      const id = checkedPluginId(values.id)
      return { exitCode: 0, value: await request(`/api/local-plugins/${id}/reload`, {}) }
    },
  })
  registry.register({
    definition: {
      path: ['plugin-local-uninstall'],
      description: 'Uninstall a locally installed plugin from this client',
      arguments: [{ name: 'id', type: 'string', required: true, description: 'Installed local plugin ID' }],
    },
    async execute(values) {
      const id = checkedPluginId(values.id)
      return { exitCode: 0, value: await request(`/api/local-plugins/${id}/uninstall`, {}) }
    },
  })
}
