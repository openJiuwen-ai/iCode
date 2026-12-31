// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { formatPluginCliOutput, registerPluginCommands } from './plugin-commands.js'
import type { PluginCliOutput, PluginCliResult } from '../../../shared/plugin-contracts/cli-contribution.js'
import { createMarketRequest, writePluginAuthFile, publishPluginTarball } from './plugin-market.js'
import { registerLocalPluginCommands } from './local-plugins.js'
import { registerHooksDeliver } from './hooks-deliver.js'
import { registerHooksHandler } from './hooks-handler.js'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { loadInstallation, parseClientEnvironment } from '../../installation/src/management/installation.js'
import { CliRegistry, CliUsageError } from './registry.js'
import { registerManagementCommands } from './management/commands.js'
import { requestJson } from '../../../shared/http/http.js'
import { urls } from '../../shared/urls/urls.js'
import { normalizeLocalState, type LocalState } from '../../shared/local-state/local-state.js'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { context, trace } from '@opentelemetry/api'
import { clientPaths } from '../../application/src/paths.js'
import { operationJournal } from '../../../../observability/telemetry/src/operation-journal.js'
import { incomingContext, setupTelemetry, traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { formatDelegatedOfflineMessage, isDelegatedOfflineError, requestCoreOverSocket, resolveRemoteCoreSocket } from './core-transport.js'

export async function readLocalState(coreUrl = urls.core, credential = process.env.ICODE_LOCAL_CREDENTIAL ?? process.env.ICODE_REMOTE_CORE_TOKEN, options: { journalDirectory?: string; socketPath?: string } = {}): Promise<LocalState> {
  const socketPath = options.socketPath ?? resolveRemoteCoreSocket()
  const journal = operationJournal(options.journalDirectory ?? join(clientPaths().logDir, 'cli-operations'))
  const telemetry = setupTelemetry({
    record: record => journal.record(record),
    serviceName: 'cli', nodeId: process.env.ICODE_NODE_ID ?? 'local', version: process.env.ICODE_COMPONENT_VERSION ?? '2.0.0',
    ...(!socketPath && credential ? { otlp: { tracesUrl: new URL('/api/otlp/v1/traces', coreUrl).href, logsUrl: new URL('/api/otlp/v1/logs', coreUrl).href,
      headers: { authorization: `Bearer ${credential}` } } } : {}),
  })
  try {
    return await telemetry.observe.run('cli.local_state', {}, async operation => {
      if (!credential) {
        operation.event('cli.local_state.rejected', { reason: 'missing-credential' })
        throw new Error('ICODE_LOCAL_CREDENTIAL is required')
      }
      const headers = { accept: 'application/json', authorization: `Bearer ${credential}` }
      traceHeaders(headers)
      let raw: unknown
      if (socketPath) {
        const response = await requestCoreOverSocket(socketPath, { method: 'GET', path: '/api/local-state', headers, timeoutMs: 30_000 })
        const parsed = JSON.parse(response.bodyText) as { error?: string; code?: string }
        if (response.status < 200 || response.status >= 300) {
          const message = parsed.error ?? `Core local-state request failed (${response.status})`
          throw new Error(isDelegatedOfflineError(parsed.code, message) ? formatDelegatedOfflineMessage(message) : message)
        }
        raw = parsed
      } else {
        raw = await requestJson(`${coreUrl}/api/local-state`, { headers })
      }
      const state = normalizeLocalState(raw)
      operation.event('cli.local_state.read', { connected: state.connected, components: state.components.length })
      return state
    })
  } finally {
    await Promise.all([telemetry.shutdown(), journal.close()])
  }
}

export function assertBusinessSessionBinding(_argv: readonly string[], _env: NodeJS.ProcessEnv = process.env): void {
}

async function executeCli(argv: string[]): Promise<void> {
  const bound = argv[0] === '--installation'
  let root: string | undefined
  let profile: string | undefined
  if (bound) {
    root = argv[1]
    profile = argv[2]
    if (!root || !['prod', 'test'].includes(profile)) throw new CliUsageError('invalid installation launcher')
    argv = argv.slice(3)
  }
  if (!bound && !argv.length && !process.env.ICODE_PLUGIN_CLI_BINDING) { console.log(JSON.stringify(await readLocalState(), null, 2)); return }
  const registry = new CliRegistry()
  registry.registerDirectory({ path: ['business'], description: 'Discover commands from the currently installed business plugins' })
  if (process.env.ICODE_PLUGIN_CLI_BINDING && argv[0] === 'hooks' && (argv[1] === 'deliver' || argv[1] === 'handler')) {
    if (argv[1] === 'deliver') registerHooksDeliver(registry, { root, profile, defaultCoreUrl: urls.core })
    else registerHooksHandler(registry, { root, profile, defaultCoreUrl: urls.core })
    const result = await registry.run(argv, 'icode-teams')
    if (result.value !== undefined) console.log(result.json || typeof result.value !== 'string' ? JSON.stringify(result.value, null, 2) : result.value)
    process.exitCode = result.exitCode
    return
  }
  if (process.env.ICODE_PLUGIN_CLI_BINDING) {
    if (!argv.length || argv.every(value => ['--help', '--json'].includes(value))) argv = ['business', ...(argv.length ? argv : ['--help'])]
    if (argv[0] !== 'business') {
      const hint = argv[0].startsWith('-') || argv.includes('business')
        ? '; put "business <subcommand> ..." first and options like --context/--json after the command path (e.g. business workflow shared authoring read --json)'
        : ''
      throw new CliUsageError(`This session exposes only its bound business commands${hint}`)
    }
    assertBusinessSessionBinding(argv)
    let outputHint: PluginCliOutput | undefined
    await registerPluginCommands(registry, createMarketRequest(root, profile, urls.core), hint => { outputHint = hint })
    const result = await registry.run(argv, 'icode-teams')
    if (result.value !== undefined) {
      if (!result.json && outputHint && result.value && typeof result.value === 'object' && 'status' in result.value) {
        console.log(formatPluginCliOutput(result.value as PluginCliResult, outputHint))
      } else {
        console.log(result.json || typeof result.value !== 'string' ? JSON.stringify(result.value, null, 2) : result.value)
      }
    }
    process.exitCode = result.exitCode
    return
  }
  if (root && profile) registerManagementCommands(registry, root, profile)
  registry.register({ definition: { path: ['local-state'], description: 'Read Core local state' }, async execute() {
    if (root && profile) {
      const installation = await loadInstallation(root, profile)
      const env = parseClientEnvironment(await readFile(join(root, 'state/client.env'), 'utf8'))
      return { exitCode: 0, value: await readLocalState(`http://127.0.0.1:${installation.ports.core}`, env.ICODE_LOCAL_CREDENTIAL, { journalDirectory: join(root, 'logs/operations') }) }
    }
    return { exitCode: 0, value: await readLocalState() }
  } })
  registry.register({ definition: { path: ['version'], description: 'Show the running client product version (--version)' }, async execute() {
    const result = await registry.run(['local-state'], 'icode-teams')
    const product = (result.value as LocalState).productVersion
    if (!product?.version) throw new Error('Client product version is not confirmed')
    return { exitCode: 0, value: product.version + (product.status === 'modified' ? ' · 组件有差异' : '') }
  } })
  if (argv[0] === '--version') argv = ['version', ...argv.slice(1)]
  const marketRequest = createMarketRequest(root, profile, urls.core)
  registry.register({
    definition: {
      path: ['update-retry'],
      description: 'Retry the latest failed or rolled-back pushed client update',
      options: [
        { name: 'target-id', type: 'string', description: 'Optional exact failed targetId (64-character hex) to retry' },
      ],
    },
    async execute(values) {
      const targetId = values['target-id']
      if (targetId !== undefined && (typeof targetId !== 'string' || !/^[a-f0-9]{64}$/.test(targetId))) {
        throw new CliUsageError('target-id must be a 64-character hex string')
      }
      return {
        exitCode: 0,
        value: await marketRequest('/api/updates/retry', targetId ? { targetId } : {}),
      }
    },
  })
  registry.register({ definition: { path: ['plugin-list'], description: 'List available npm plugins and registry' }, async execute() {
    return { exitCode: 0, value: await marketRequest('/api/plugin-market') }
  } })
  registry.register({ definition: { path: ['plugin-auth-file'], description: 'Create a private npm userconfig for standard npm publish; remove it after publishing',
    arguments: [{ name: 'output', type: 'string', required: true, description: 'New absolute .npmrc file path' }],
  }, async execute(values) {
    const output = String(values.output)
    if (!isAbsolute(output)) throw new CliUsageError('npm auth file path must be absolute')
    return { exitCode: 0, value: await writePluginAuthFile(marketRequest, output) }
  } })
  registry.register({ definition: { path: ['plugin-install'], description: 'Install a pinned npm package through Core and activate its Native plugin',
    arguments: [{ name: 'name', type: 'string', required: true, description: 'Scoped package name' }, { name: 'version', type: 'string', required: true, description: 'Exact npm version' }],
    options: [{ name: 'registry', type: 'string', required: true, description: 'Configured npm registry URL' }],
  }, async execute(values) {
    return { exitCode: 0, value: await marketRequest('/api/plugin-market/install', { name: values.name, version: values.version, registry: values.registry }) }
  } })
  registry.register({ definition: { path: ['plugin-publish'], description: 'Publish an npm pack tarball through the configured Registry; market registration is separate',
    arguments: [{ name: 'tarball', type: 'string', required: true, description: 'Path to a standard npm pack .tgz file' }],
    options: [{ name: 'registry', type: 'string', required: true, description: 'Configured npm registry URL' }],
  }, async execute(values) {
    return { exitCode: 0, value: await publishPluginTarball(marketRequest, values.registry, String(values.tarball)) }
  } })
  registry.register({ definition: { path: ['plugin-register'], description: 'Register a published npm version and explicit market audience',
    arguments: [{ name: 'name', type: 'string', required: true, description: 'Scoped package' }, { name: 'version', type: 'string', required: true, description: 'Published version' }],
    options: [{ name: 'audience', type: 'string', required: true, description: 'all or group' }, { name: 'group-id', type: 'string', description: 'One group UUID' }, { name: 'description', type: 'string', description: 'Market description' }],
  }, async execute(values) {
    return { exitCode: 0, value: await marketRequest('/api/plugin-market/register', { name: values.name, version: values.version, audience: values.audience,
      description: values.description ?? '', ...(values['group-id'] ? { groupId: values['group-id'] } : {}) }) }
  } })
  registerLocalPluginCommands(registry, marketRequest)
  registerHooksDeliver(registry, { root, profile, defaultCoreUrl: urls.core })
  registerHooksHandler(registry, { root, profile, defaultCoreUrl: urls.core })
  let outputHint: PluginCliOutput | undefined
  if (argv[0] === 'business') {
    assertBusinessSessionBinding(argv)
    await registerPluginCommands(registry, createMarketRequest(root, profile, urls.core), hint => { outputHint = hint })
  }
  const result = await registry.run(bound && !argv.length ? ['open'] : argv, profile === 'test' ? 'icode-teams-test' : 'icode-teams')
  if (result.value !== undefined) {
    if (!result.json && outputHint && result.value && typeof result.value === 'object' && 'status' in result.value) {
      console.log(formatPluginCliOutput(result.value as PluginCliResult, outputHint))
    } else {
      console.log(result.json || typeof result.value !== 'string' ? JSON.stringify(result.value, null, 2) : result.value)
    }
  }
  process.exitCode = result.exitCode
}

class CliTraceFailure extends Error {
  constructor(readonly original: unknown) { super('client command failed') }
}

export async function runCli(argv: string[]): Promise<void> {
  const root = argv[0] === '--installation' ? argv[1] : undefined
  const profile = argv[2]
  if (!root || !isAbsolute(root) || !['prod', 'test'].includes(profile)) return executeCli(argv)
  const journal = operationJournal(join(root, 'logs/operations'))
  const telemetry = setupTelemetry({ serviceName: 'cli', emit: record => journal.record(record) })
  const action = ['open', 'start', 'stop', 'restart', 'status', 'local-state', 'share', 'hooks', 'business', '--version', 'version', 'update-retry',
    'plugin-list', 'plugin-auth-file', 'plugin-install', 'plugin-publish', 'plugin-register',
    'plugin-install-local', 'plugin-local-list', 'plugin-local-reload', 'plugin-local-uninstall'].includes(argv[3]) ? argv[3]
    : argv.length === 3 ? 'open' : argv.slice(3).some(value => value === '--help') ? 'help' : 'unknown'
  try {
    await context.with(trace.getSpan(context.active()) ? context.active() : incomingContext({ traceparent: process.env.ICODE_INSTALL_TRACEPARENT }), () =>
      telemetry.observe.run('client.cli.command', { action, profile }, async operation => {
        try {
          await executeCli(argv)
          const exitCode = Number(process.exitCode ?? 0)
          operation.event('client.cli.result', { action, profile, exitCode })
          operation.result({ exitCode })
        } catch (error) {
          const exitCode = error instanceof CliUsageError ? 2 : 1
          operation.event('client.cli.rejected', { action, profile, exitCode })
          throw new CliTraceFailure(error)
        }
      }))
  } catch (error) {
    if (error instanceof CliTraceFailure) throw error.original
    throw error
  } finally {
    try { await telemetry.shutdown() }
    finally { await journal.close() }
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  await runCli(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    process.exitCode = error instanceof CliUsageError ? 2 : 1
  })
}
