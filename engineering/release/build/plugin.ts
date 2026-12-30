// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkContentStreamHostDeclaration } from '../../../framework/shared/plugin-contracts/content-stream.js'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BundleArtifact } from '../../../framework/shared/plugin-contracts/declarations.js'
import { checkedActivationPolicy, checkedDependencyDeclarations, checkPluginScope, checkedPeerActions, checkedHostDispatch, checkedDispatchActions, checkedHostIdentity, checkedHostOnlyActions, checkedPluginCapabilities, checkedRemoteDelegatedActions, checkedRemoteDelegation, checkedScheduleDeclarations, checkedStartupPolicy } from '../../../framework/shared/plugin-validation/declarations.js'
import { pluginSourceKind } from './plugin-source.js'
import { checkObjectStorageHostDeclaration } from '../../../framework/shared/plugin-validation/object-storage.js'
import { isSupportedUiApi } from '../../../framework/client/ui/src/contracts/ui.js'
import { validateUiContribution } from '../../../framework/client/ui/src/contracts/ui-contributions.js'
import { validateUiExtensions } from '../../../framework/client/ui/src/contracts/ui-state.js'

export interface PluginPackInput { module: string; exportName: string }
type PackedPlugin = { componentId: string; version: string; file: string } & (
  { role: 'client'; artifact: BundleArtifact } |
  { role: 'server'; artifact: { componentId: string; version: string; hostApi: string; files: Record<string, string> } }
)

export function pluginPackInput(args: string[]): PluginPackInput {
  const value = (name: string) => args[args.indexOf(name) + 1]
  if (!args.includes('--plugin') || !args.includes('--export') || !value('--plugin') || value('--plugin').startsWith('--') || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value('--export') ?? '')) throw new Error('plugin input requires --plugin PACK_MODULE --export FUNCTION')
  return { module: resolve(value('--plugin')), exportName: value('--export') }
}

export async function packPlugin(input: PluginPackInput, version: string, output: string, ...packArgs: unknown[]): Promise<PackedPlugin> {
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('plugin build requires an exact semantic version')
  if (!(await lstat(input.module)).isFile()) throw new Error('plugin pack module must be a file')
  const url = pathToFileURL(input.module)
  url.searchParams.set('build', randomUUID())
  const pack = (await import(url.href))[input.exportName] as unknown
  if (typeof pack !== 'function') throw new Error(`plugin pack export is not a function: ${input.exportName}`)
  const file = resolve(output)
  await mkdir(dirname(file), { recursive: true })
  await pack(version, file, ...packArgs)
  const result = await validatePluginArtifact(await readFile(file, 'utf8'), version, file, () => pluginSourceKind(input.module))
  await writeFile(file, JSON.stringify(result.artifact))
  return result
}

export async function validatePluginArtifact(contents: string, version: string | undefined, file: string, resolveKind: () => Promise<'teams' | 'third-party'>): Promise<PackedPlugin> {
  const artifact = JSON.parse(contents)
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw new Error('plugin pack did not produce a bundle artifact')
  const native = artifact.manifest !== undefined
  const manifest = native ? artifact.manifest : artifact
  const componentId = native ? manifest?.id : manifest?.componentId
  version ??= manifest?.version
  if (typeof version !== 'string') throw new Error('plugin artifact version is missing')
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId ?? '') || manifest.version !== version
    || !(native ? ['2', '3', '4', '5', '6'] : ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5']).includes(manifest.hostApi)
    || !artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error('plugin artifact identity does not match the requested build')
  if (Object.entries(artifact.files).some(([name, contents]) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name.includes('..') || name === 'manifest.json' || typeof contents !== 'string')) throw new Error('plugin artifact files must be named text files inside the artifact directory')
  for (const entry of native ? [manifest.business, manifest.contract, ...(manifest.ui !== undefined ? [manifest.ui] : [])] : [manifest.entry, manifest.contract]) {
    if (typeof entry !== 'string' || !Object.hasOwn(artifact.files, entry)) throw new Error('plugin artifact entry is missing')
  }
  checkPluginScope(manifest.pluginScope)
  checkContentStreamHostDeclaration(manifest)
  checkObjectStorageHostDeclaration(manifest)
  if (native) {
    checkedStartupPolicy(manifest.startup)
    checkedActivationPolicy(manifest.activation)
    checkedScheduleDeclarations(manifest.schedules)
    validateUiExtensions(componentId, manifest.uiApi, manifest.uiExtensions)
    if (manifest.ui !== undefined ? !isSupportedUiApi(manifest.uiApi) : manifest.uiApi !== undefined || (manifest.contributions !== undefined && (!Array.isArray(manifest.contributions) || manifest.contributions.length > 0))) throw new Error('invalid plugin UI API declaration')
    if (manifest.contributions !== undefined) {
      if (!Array.isArray(manifest.contributions)) throw new Error('plugin contributions must be an array')
      const ids = new Set<string>()
      for (const item of manifest.contributions) {
        validateUiContribution(item, manifest.uiApi)
        if (ids.has(item.id)) throw new Error(`duplicate plugin contribution: ${item.id}`)
        ids.add(item.id)
      }
    }
  }
  checkedPeerActions(manifest.peerActions)
  checkedHostDispatch(manifest.hostDispatch)
  checkedDispatchActions(manifest.dispatchActions)
  const hostOnlyActions = checkedHostOnlyActions(manifest.hostOnlyActions)
  checkedPluginCapabilities(manifest.capabilities)
  checkedDependencyDeclarations(manifest.dependencies, componentId)
  if (manifest.sourceKind !== undefined) throw new Error('plugin pack must not set sourceKind; the build tool assigns it')
  manifest.sourceKind = await resolveKind()
  checkedRemoteDelegatedActions(manifest.remoteDelegatedActions, { sourceKind: manifest.sourceKind, pluginScope: manifest.pluginScope })
  checkedHostIdentity(manifest.hostIdentity, { sourceKind: manifest.sourceKind, pluginScope: manifest.pluginScope, hostOnlyActions })
  checkedRemoteDelegation(manifest.remoteDelegation, { sourceKind: manifest.sourceKind, pluginScope: manifest.pluginScope })
  return native ? { componentId, version, role: 'client', file, artifact } : { componentId, version, role: 'server', file, artifact }
}

export async function runPluginBuild(args: string[]) {
  const keys = ['--plugin', '--export', '--version', '--out']
  if (args.length !== keys.length * 2 || args.some((arg, index) => index % 2 === 0 && !keys.includes(arg)) || keys.some(key => args.filter(arg => arg === key).length !== 1)) throw new Error('usage: npm run package -- --plugin PACK_MODULE --export FUNCTION --version SEMVER --out ARTIFACT')
  const input = pluginPackInput(args)
  const result = await packPlugin(input, args[args.indexOf('--version') + 1], args[args.indexOf('--out') + 1])
  console.log(JSON.stringify({ ok: true, componentId: result.componentId, version: result.version, role: result.role, output: result.file }))
}
