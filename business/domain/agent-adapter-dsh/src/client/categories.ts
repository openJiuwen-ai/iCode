// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { configurationWrite } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { createHash, randomUUID } from 'node:crypto'
import { runtimeContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedDshVersion } from '../shared/verified-version.js'
import { assertNativeFileSize, checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import {
  AGENT_PRESET_PLUGIN,
  declaredMcpNames,
  declaredProviderIds,
  dshCategories,
  extractDshPatchRows,
  HOOKS_CLAUDE_CODE_PLUGIN,
  HOOKS_CODEX_PLUGIN,
  isDshJsExpression,
  MCP_SERVER_ROW_PLUGIN,
  PI_AI_PROVIDER_ROW_PLUGIN,
  skillMetadata,
  validateDshPatchContent,
  type DshCategory,
  type DshConfiguration,
  type DshConfigurationDocument,
  type DshHookEntry,
} from './configuration-contract.js'
import { inspectRegularDirectory, type DshRuntimeInspection } from './runtime.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const DESKTOP_READONLY_REASON = 'desktop Profile 由 DeepSeek Harness Desktop 独占管理，仅支持只读查看'

export const configurationBinding = (runtime: DshRuntimeInspection) =>
  runtimeContextDigest({ adapterId: 'dsh', entry: runtime.entry, target: runtime.target, launchBinding: runtime.launchBinding, configRoot: runtime.root, version: runtime.version })

export interface DshSource {
  document: DshConfigurationDocument
  full: string | undefined
}

interface PatchFileEntry {
  path: string
  label: string
  layer: 'home' | 'profile'
  profile?: string
  full: string | undefined
  readOnly?: boolean
  readOnlyReason?: string
}

async function listInitializedProfiles(dshHome: string, requireComplete: boolean): Promise<{ profiles: string[]; diagnostics: string[] }> {
  const diagnostics: string[] = []
  const profilesRoot = join(dshHome, 'profiles')
  if (await inspectRegularDirectory(profilesRoot) === 'absent') return { profiles: [], diagnostics }
  const entries = await readdir(profilesRoot, { withFileTypes: true })
  const profiles: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue
    if (entry.isSymbolicLink()) {
      if (requireComplete) throw new Error(`Profile「${entry.name}」目录是符号链接`)
      diagnostics.push(`已跳过符号链接 Profile 目录：${join(profilesRoot, entry.name)}`)
      continue
    }
    if (entry.isDirectory()) profiles.push(entry.name)
  }
  return { profiles, diagnostics }
}

async function discoverPatchFiles(runtime: DshRuntimeInspection, requiredLayer?: PatchFileEntry['layer']): Promise<{ files: PatchFileEntry[]; profiles: string[]; diagnostics: string[] }> {
  const diagnostics: string[] = []
  const versionReadOnly = !isVerifiedDshVersion(runtime.version)
  const homeState = await inspectRegularDirectory(runtime.root)
  const homePath = join(runtime.root, 'cordis.patch.yml')
  const files: PatchFileEntry[] = []
  if (requiredLayer !== 'profile') {
    try {
      const full = homeState === 'directory' ? await readBoundedFile(homePath) : undefined
      files.push({
        path: homePath, label: 'Home 全局补丁 · cordis.patch.yml', layer: 'home', full,
        ...(versionReadOnly ? { readOnly: true, readOnlyReason: unverifiedVersionReadOnlyReason } : {}),
      })
    } catch (cause) {
      if (requiredLayer === 'home') throw new Error('无法读取 Home 全局配置，无法核对 MCP 或模型服务商是否重名。请检查全局配置后重试。', { cause })
      diagnostics.push(`${homePath}：Home 补丁未能读取`)
    }
  }
  if (requiredLayer === 'home' || homeState === 'absent') return { files, profiles: [], diagnostics }
  let discovered: Awaited<ReturnType<typeof listInitializedProfiles>>
  try { discovered = await listInitializedProfiles(runtime.root, requiredLayer === 'profile') }
  catch (cause) {
    if (requiredLayer === 'profile') throw new Error('无法读取 profiles 目录，无法核对 MCP 或模型服务商是否重名。请检查目录后重试。', { cause })
    diagnostics.push(`${join(runtime.root, 'profiles')}：Profile 目录未能读取`)
    return { files, profiles: [], diagnostics }
  }
  diagnostics.push(...discovered.diagnostics)
  for (const profile of discovered.profiles) {
    const patchPath = join(runtime.root, 'profiles', profile, 'cordis.patch.yml')
    let full: string | undefined
    try { full = await readBoundedFile(patchPath) }
    catch (error) {
      if (requiredLayer === 'profile') throw new Error(`无法读取 Profile「${profile}」配置，无法核对 MCP 或模型服务商是否重名。请检查该配置后重试。`, { cause: error })
      diagnostics.push(`读取 Profile「${profile}」补丁失败：${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (full === undefined) continue
    const isDesktop = profile.toLowerCase() === 'desktop'
    const readOnly = versionReadOnly || isDesktop
    const readOnlyReason = isDesktop ? DESKTOP_READONLY_REASON : versionReadOnly ? unverifiedVersionReadOnlyReason : undefined
    files.push({
      path: patchPath,
      label: `Profile「${profile}」· cordis.patch.yml`,
      layer: 'profile',
      profile,
      full,
      ...(readOnly ? { readOnly: true, readOnlyReason } : {}),
    })
  }
  return { files, profiles: discovered.profiles, diagnostics }
}

async function readBridgeHooks(
  pluginName: string,
  patchPath: string,
  rowId: string | undefined,
  config: Record<string, unknown>,
  disabled: boolean,
  layerLabel: string,
): Promise<{ entries: DshHookEntry[]; diagnostics: string[] }> {
  const entries: DshHookEntry[] = []
  const diagnostics: string[] = []
  const bridgeKind = pluginName === HOOKS_CLAUDE_CODE_PLUGIN ? 'claude-code' : 'codex'
  const rawPath = config.configPath
  const state = disabled ? 'disabled' : 'configured'
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    entries.push({
      id: hash([patchPath, rowId ?? pluginName, 'no-path']).slice(0, 24),
      name: `${bridgeKind} Hook 桥接`,
      event: 'bridge',
      action: pluginName,
      source: patchPath,
      state,
      details: { layer: layerLabel, plugin: pluginName, configPath: rawPath ?? '' },
    })
    return { entries, diagnostics }
  }
  const resolvedPath = isAbsolute(rawPath) ? rawPath : resolve(dirname(patchPath), rawPath)
  let rawJson: string | undefined
  try {
    rawJson = await readBoundedFile(resolvedPath)
  } catch (error) {
    diagnostics.push(`读取 ${bridgeKind} Hook 配置失败（${resolvedPath}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (rawJson === undefined) {
    entries.push({
      id: hash([patchPath, rowId ?? pluginName, resolvedPath]).slice(0, 24),
      name: `${bridgeKind} Hook 桥接 · ${basename(resolvedPath)}`,
      event: 'bridge',
      action: rawPath,
      source: patchPath,
      state: `${state}（未读到目标文件）`,
      details: { layer: layerLabel, plugin: pluginName, configPath: resolvedPath },
    })
    return { entries, diagnostics }
  }
  try {
    const parsed: unknown = JSON.parse(rawJson)
    const hookMap = object(parsed) && object(parsed.hooks) ? parsed.hooks : object(parsed) ? parsed : undefined
    if (!hookMap) throw new Error('Hook JSON 必须是对象')
    let count = 0
    for (const [eventName, groups] of Object.entries(hookMap)) {
      if (!Array.isArray(groups)) continue
      groups.forEach((groupItem, groupIdx) => {
        if (!object(groupItem)) return
        const matcher = typeof groupItem.matcher === 'string' ? groupItem.matcher : undefined
        const handlers = Array.isArray(groupItem.hooks) ? groupItem.hooks : [groupItem]
        handlers.forEach((handler, handlerIdx) => {
          if (!object(handler)) return
          const command = typeof handler.command === 'string' ? handler.command : typeof handler.action === 'string' ? handler.action : JSON.stringify(handler)
          count++
          entries.push({
            id: hash([resolvedPath, eventName, groupIdx, handlerIdx, command]).slice(0, 24),
            name: matcher ? `${eventName} (${matcher})` : eventName,
            event: eventName,
            action: command,
            source: resolvedPath,
            state,
            details: { layer: layerLabel, plugin: pluginName, ...(matcher ? { matcher } : {}), configPath: resolvedPath },
          })
        })
      })
    }
    if (count === 0) {
      entries.push({
        id: hash([patchPath, resolvedPath, 'empty']).slice(0, 24),
        name: `${bridgeKind} Hook 桥接（空规则）`,
        event: 'bridge',
        action: resolvedPath,
        source: patchPath,
        state,
        details: { layer: layerLabel, plugin: pluginName, configPath: resolvedPath },
      })
    }
  } catch (error) {
    diagnostics.push(`解析 ${bridgeKind} Hook JSON 失败（${resolvedPath}）：${error instanceof Error ? error.message : String(error)}`)
    entries.push({
      id: hash([patchPath, resolvedPath, 'invalid']).slice(0, 24),
      name: `${bridgeKind} Hook 桥接（JSON 无效）`,
      event: 'bridge',
      action: resolvedPath,
      source: patchPath,
      state: 'invalid',
      details: { layer: layerLabel, plugin: pluginName, configPath: resolvedPath },
    })
  }
  return { entries, diagnostics }
}

export async function dshCategorySources(runtime: DshRuntimeInspection, requested?: DshCategory) {
  const versionReadOnly = !isVerifiedDshVersion(runtime.version)
  const sources: DshSource[] = []
  const files: DshConfiguration['files'] = []
  const resources: DshConfiguration['resources'] = { agent: [], model: [], skill: [], mcp: [], hook: [], plugin: [] }
  const hooks: DshHookEntry[] = []
  const { files: patchFiles, profiles, diagnostics } = requested==='skill' ? {files:[],profiles:[],diagnostics:[] as string[]} : await discoverPatchFiles(runtime)

  const addSource = (
    path: string,
    full: string | undefined,
    content: string,
    category: DshCategory,
    label: string,
    format: DshConfigurationDocument['format'],
    layer: DshConfigurationDocument['layer'],
    options: { profile?: string; readOnly?: boolean; readOnlyReason?: string } = {},
  ) => {
    const key = hash([path, category]).slice(0, 32)
    const document: DshConfigurationDocument = {
      key,
      path,
      label,
      content,
      revision: hash([path, full ?? null]),
      format,
      layer,
      ...(options.profile ? { profile: options.profile } : {}),
      ...(full === undefined ? { newFile: true } : {}),
      ...(options.readOnly ? { readOnly: true, readOnlyReason: options.readOnlyReason } : {}),
    }
    sources.push({ document, full })
    files.push({
      key,
      label,
      path,
      category,
      layer,
      ...(options.profile ? { profile: options.profile } : {}),
      ...(document.newFile ? { newFile: true } : {}),
      ...(document.readOnly ? { readOnly: true, readOnlyReason: document.readOnlyReason } : {}),
    })
    return document
  }

  const wanted = (category: DshCategory) => !requested || requested === category

  for (const file of patchFiles) {
    const content = file.full ?? '[]\n'
    let rows: ReturnType<typeof extractDshPatchRows> = []
    let parseFailed: string | undefined
    try {
      rows = extractDshPatchRows(content)
    } catch (error) {
      parseFailed = `${file.label} 解析失败：${error instanceof Error ? error.message : String(error)}`
      diagnostics.push(parseFailed)
    }
    const layerLabel = file.layer === 'home' ? 'Home 全局层（跨 Profile 生效）' : `Profile「${file.profile}」层`
    const readOnlyCategory = (category: DshCategory) => category === 'agent' || category === 'plugin' || category === 'hook' || file.readOnly === true
    const readOnlyReasonFor = (category: DshCategory) =>
      file.readOnly ? file.readOnlyReason : category === 'agent' ? 'Agent Preset 仅支持只读查看' : category === 'plugin' ? 'Plugin 列表仅支持只读查看；安装卸载请使用 dsh plugin' : category === 'hook' ? 'Hook 仅支持只读诊断扫描' : undefined

    for (const category of (['model', 'mcp', 'agent', 'plugin'] as const)) {
      if (!wanted(category)) continue
      const doc = addSource(file.path, file.full, content, category, file.label, 'yaml', file.layer, {
        profile: file.profile,
        readOnly: readOnlyCategory(category),
        readOnlyReason: readOnlyReasonFor(category),
      })
      if (parseFailed){doc.issue={code:'format',scope:'document',path:doc.path,resourceId:doc.key,message:parseFailed};files.at(-1)!.issue=doc.issue;continue}
      if (category === 'model') {
        for (const row of rows) {
          const cfg = object(row.config) ? row.config : undefined
          if (row.name === PI_AI_PROVIDER_ROW_PLUGIN && cfg && typeof cfg.provider === 'string') {
            const models = Array.isArray(cfg.models) ? cfg.models.filter(item => object(item) && typeof item.id === 'string').map(item => String((item as Record<string, unknown>).id)) : []
            const apiLabel = typeof cfg.api === 'string' ? cfg.api : '内置目录'
            resources.model.push({
              id: `${doc.key}/provider/${encodeURIComponent(cfg.provider)}`,
              name: typeof cfg.displayName === 'string' && cfg.displayName ? `${cfg.displayName} (${cfg.provider})` : cfg.provider,
              description: `${apiLabel} · ${row.disabled === true ? '已停用' : '独立行'}${models.length ? ` · ${models.join('、')}` : ''}`,
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: doc.readOnly,
              readOnlyReason: doc.readOnlyReason,
            })
          } else if (row.id === 'llm-pi-ai' && cfg && object(cfg.providers)) {
            for (const [providerId, provider] of Object.entries(cfg.providers)) {
              if (!object(provider)) continue
              const models = Array.isArray(provider.models) ? provider.models.filter(item => object(item) && typeof item.id === 'string').map(item => String((item as Record<string, unknown>).id)) : []
              resources.model.push({
                id: `${doc.key}/providers/${encodeURIComponent(providerId)}`,
                name: providerId,
                description: `${typeof provider.api === 'string' ? provider.api : '内置目录'}${models.length ? ` · ${models.join('、')}` : ''}`,
                scope: layerLabel,
                path: file.path,
                key: doc.key,
                layer: file.layer,
                profile: file.profile,
                readOnly: doc.readOnly,
                readOnlyReason: doc.readOnlyReason,
              })
            }
          } else if (row.id === 'agent-default-model' && cfg) {
            const provider = typeof cfg.provider === 'string' ? cfg.provider : ''
            const model = typeof cfg.model === 'string' ? cfg.model : ''
            resources.model.push({
              id: `${doc.key}/default-model`,
              name: '默认模型',
              description: [provider, model].filter(Boolean).join(' / ') || '未指定',
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: doc.readOnly,
              readOnlyReason: doc.readOnlyReason,
            })
          } else if ((row.id === 'llm-deepseek' || row.id === 'llm-deepseek-api-key' || row.id === 'llm-deepseek-account') && cfg) {
            resources.model.push({
              id: `${doc.key}/deepseek/${encodeURIComponent(row.id)}`,
              name: row.id,
              description: 'DeepSeek 官方路由配置覆盖',
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: doc.readOnly,
              readOnlyReason: doc.readOnlyReason,
            })
          }
        }
      } else if (category === 'mcp') {
        for (const row of rows) {
          const cfg = object(row.config) && !isDshJsExpression(row.config) ? row.config : undefined
          if (isDshJsExpression(row.raw.name) || isDshJsExpression(row.raw.id) || row.name === MCP_SERVER_ROW_PLUGIN && (!cfg || typeof cfg.serverName !== 'string') || row.id === 'mcp-manager' && (!cfg || !object(cfg.servers) || isDshJsExpression(cfg.servers))) diagnostics.push('MCP 补丁存在动态或无法枚举的声明，不能确认完整清单')
          if (row.name === MCP_SERVER_ROW_PLUGIN && cfg && typeof cfg.serverName === 'string') {
            resources.mcp.push({
              id: `${doc.key}/mcp-row/${encodeURIComponent(cfg.serverName)}`,
              name: cfg.serverName,
              description: `${String(cfg.transport ?? 'unknown')} · ${row.disabled === true ? '已停用' : '独立行启用'}（未探测连接）`,
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: doc.readOnly,
              readOnlyReason: doc.readOnlyReason,
            })
          } else if (row.id === 'mcp-manager' && cfg && object(cfg.servers)) {
            for (const [serverName, server] of Object.entries(cfg.servers)) {
              if (!object(server) || isDshJsExpression(server)) { diagnostics.push('MCP 字典条目无法完整核对'); continue }
              resources.mcp.push({
                id: `${doc.key}/mcp-map/${encodeURIComponent(serverName)}`,
                name: serverName,
                description: `${String(server.transport ?? 'unknown')} · ${server.enabled === false ? '配置停用' : '配置启用'}（未探测连接）`,
                scope: layerLabel,
                path: file.path,
                key: doc.key,
                layer: file.layer,
                profile: file.profile,
                readOnly: doc.readOnly,
                readOnlyReason: doc.readOnlyReason,
              })
            }
          }
        }
      } else if (category === 'agent') {
        for (const row of rows) {
          const cfg = object(row.config) ? row.config : undefined
          if (row.name === AGENT_PRESET_PLUGIN && cfg && typeof cfg.id === 'string') {
            const count = Array.isArray(cfg.plugins) ? cfg.plugins.length : 0
            resources.agent.push({
              id: `${doc.key}/preset/${encodeURIComponent(cfg.id)}`,
              name: typeof cfg.name === 'string' && cfg.name ? `${cfg.name} (${cfg.id})` : cfg.id,
              description: `${typeof cfg.description === 'string' && cfg.description ? cfg.description + ' · ' : ''}${count} 个子插件（只读）`,
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: true,
              readOnlyReason: 'Agent Preset 仅支持只读查看',
            })
          } else if (row.id === 'agent-preset-registry' && cfg && typeof cfg.default === 'string') {
            resources.agent.push({
              id: `${doc.key}/preset-default`,
              name: `默认 Preset · ${cfg.default}`,
              description: 'agent-preset-registry 默认选择（只读）',
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: true,
              readOnlyReason: 'Agent Preset 仅支持只读查看',
            })
          }
        }
      } else if (category === 'plugin') {
        for (const row of rows) {
          if (row.inserted && row.name) {
            resources.plugin.push({
              id: `${doc.key}/insert/${encodeURIComponent(row.id ?? `${row.name}:${row.rowIndex}`)}`,
              name: row.name,
              description: `insert 行${row.id ? ` (${row.id})` : ''} · ${row.disabled === true ? '已停用' : isDshJsExpression(row.disabled) ? '条件启用 (!!js)' : '启用'}`,
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: true,
              readOnlyReason: 'Plugin 列表仅支持只读查看；安装卸载请使用 dsh plugin',
            })
          } else if (!row.inserted && row.id && row.disabled !== undefined) {
            resources.plugin.push({
              id: `${doc.key}/override/${encodeURIComponent(row.id)}`,
              name: row.id,
              description: `开关覆盖 · ${row.disabled === true ? 'disabled: true' : row.disabled === false ? 'disabled: false' : 'disabled: !!js'}`,
              scope: layerLabel,
              path: file.path,
              key: doc.key,
              layer: file.layer,
              profile: file.profile,
              readOnly: true,
              readOnlyReason: 'Plugin 列表仅支持只读查看；安装卸载请使用 dsh plugin',
            })
          }
        }
      }
    }

    if (wanted('hook') && !parseFailed) {
      for (const row of rows) {
        if (row.name !== HOOKS_CLAUDE_CODE_PLUGIN && row.name !== HOOKS_CODEX_PLUGIN) continue
        const cfg = object(row.config) ? row.config : {}
        const result = await readBridgeHooks(row.name, file.path, row.id, cfg, row.disabled === true, layerLabel)
        hooks.push(...result.entries)
        diagnostics.push(...result.diagnostics)
      }
    }
  }

  if (wanted('plugin')) {
    for (const profile of profiles) {
      const pkgPath = join(runtime.root, 'profiles', profile, 'package.json')
      let raw: string | undefined
      try { raw = await readBoundedFile(pkgPath) }
      catch (error) {
        diagnostics.push(`读取 Profile「${profile}」package.json 失败：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (raw === undefined) continue
      const doc = addSource(pkgPath, raw, raw, 'plugin', `Profile「${profile}」· package.json`, 'json', 'plugin', {
        profile,
        readOnly: true,
        readOnlyReason: 'Profile 包清单仅支持只读查看；请使用 dsh plugin 管理',
      })
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!object(parsed)) continue
        const dshField = object(parsed.dsh) && object(parsed.dsh.profile) ? parsed.dsh.profile : undefined
        const bundles = Array.isArray(dshField?.bundles) ? dshField.bundles.filter((item): item is string => typeof item === 'string') : []
        for (const bundle of bundles) {
          resources.plugin.push({
            id: `${doc.key}/bundle/${encodeURIComponent(bundle)}`,
            name: bundle,
            description: 'Profile Bundle 声明（dsh.profile.bundles）',
            scope: `Profile「${profile}」`,
            path: pkgPath,
            key: doc.key,
            layer: 'plugin',
            profile,
            readOnly: true,
            readOnlyReason: '请使用 dsh plugin 管理插件包',
          })
        }
        const dependencies = object(parsed.dependencies) ? parsed.dependencies : {}
        for (const [pkgName, range] of Object.entries(dependencies)) {
          if (typeof range !== 'string') continue
          resources.plugin.push({
            id: `${doc.key}/dep/${encodeURIComponent(pkgName)}`,
            name: `${pkgName}@${range}`,
            description: 'Profile 已安装依赖（package.json）',
            scope: `Profile「${profile}」`,
            path: pkgPath,
            key: doc.key,
            layer: 'plugin',
            profile,
            readOnly: true,
            readOnlyReason: '请使用 dsh plugin 管理插件包',
          })
        }
      } catch (error) {
        diagnostics.push(`解析 Profile「${profile}」package.json 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  if (wanted('skill')) {
    const skillRoots = [
      { dir: join(runtime.root, 'skills'), label: 'DSH 用户目录 ($DSH_HOME/skills · 优先级 400)', skipSystem: true },
      { dir: join(runtime.agentsHome, 'skills'), label: '跨 Agent 共享目录 (~/.agents/skills · 优先级 500)', skipSystem: false },
    ]
    const seenPaths = new Set<string>()
    for (const rootInfo of skillRoots) {
      let entries
      try { if (!await checkedDirectory(rootInfo.dir)) continue; entries = await readdir(rootInfo.dir, { withFileTypes: true }) }
      catch (error) {
        diagnostics.push(`读取 Skill 目录失败（${rootInfo.dir}）：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (rootInfo.skipSystem && entry.name === '.system') continue
        if (entry.isSymbolicLink()) {
          diagnostics.push(`已跳过符号链接 Skill 条目：${join(rootInfo.dir, entry.name)}`)
          continue
        }
        let skillPath: string | undefined
        let fallbackName: string | undefined
        if (entry.isDirectory()) {
          const candidate = join(rootInfo.dir, entry.name, 'SKILL.md')
          try {
            const info = await lstat(candidate)
            if (info.isSymbolicLink() || !info.isFile()) {
              diagnostics.push(`已跳过非普通文件 Skill 入口：${candidate}`)
              continue
            }
            skillPath = candidate
            fallbackName = entry.name
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
            diagnostics.push(`读取 Skill 入口失败（${candidate}）：${error instanceof Error ? error.message : String(error)}`)
            continue
          }
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          skillPath = join(rootInfo.dir, entry.name)
          fallbackName = entry.name.slice(0, -3)
        }
        if (!skillPath || seenPaths.has(skillPath)) continue
        seenPaths.add(skillPath)
        let content: string | undefined
        try { content = await readBoundedFile(skillPath) }
        catch (error) {
          diagnostics.push(`读取 Skill 文件失败（${skillPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (content === undefined) continue
        let metadata: Record<string, unknown>
        try { metadata = skillMetadata(content) }
        catch (error) {
          diagnostics.push(`解析 Skill frontmatter 失败（${skillPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const name = typeof metadata.name === 'string' && metadata.name.trim() ? metadata.name.trim() : fallbackName!
        const doc = addSource(skillPath, content, content, 'skill', `${name} · Skill Markdown`, 'markdown', 'skill', {
          readOnly: true,
          readOnlyReason: 'Skill 文件在当前适配器中为只读展示；受管应用请走「我的资源」跨 Agent 共享目录',
        })
        resources.skill.push({
          id: doc.key,
          name,
          description: typeof metadata.description === 'string' && metadata.description ? metadata.description : '本地发现的 Skill 文件',
          scope: rootInfo.label,
          path: skillPath,
          key: doc.key,
          layer: 'skill',
          readOnly: true,
          readOnlyReason: doc.readOnlyReason,
        })
      }
    }
  }

  for (const hook of hooks) {
    resources.hook.push({
      id: hook.id,
      name: hook.name,
      description: `${hook.event} · ${hook.action} (${hook.state})`,
      scope: String(hook.details.layer ?? '只读线索'),
      path: hook.source,
      readOnly: true,
      readOnlyReason: 'Hook 仅支持只读诊断扫描',
    })
  }

  return {
    sources,
    profiles,
    files,
    resources,
    hooks,
    diagnostics,
    ...(versionReadOnly ? { readOnly: true as const, readOnlyReason: unverifiedVersionReadOnlyReason } : {}),
  }
}

export async function assertNoCrossLayerConflicts(
  runtime: DshRuntimeInspection,
  targetLayer: 'home' | 'profile',
  targetProfile: string | undefined,
  candidateContent: string,
): Promise<void> {
  const candidateMcp = new Set(declaredMcpNames(candidateContent))
  const candidateProviders = new Set(declaredProviderIds(candidateContent))
  if (!candidateMcp.size && !candidateProviders.size) return

  const { files } = await discoverPatchFiles(runtime, targetLayer === 'home' ? 'profile' : 'home')
  for (const other of files) {
    if (other.full === undefined) continue
    if (targetLayer === 'home' && other.layer === 'home') continue
    if (targetLayer === 'profile' && other.layer === 'profile' && other.profile === targetProfile) continue
    if (targetLayer === 'profile' && other.layer !== 'home') continue
    const otherMcp = declaredMcpNames(other.full)
    for (const name of otherMcp) {
      if (candidateMcp.has(name)) {
        const where = other.layer === 'home' ? 'Home 全局补丁' : `Profile「${other.profile}」`
        throw new Error(`MCP「${name}」与 ${where} 的配置存在同名冲突，请先清理冲突项后再保存，避免跨层静默遮蔽`)
      }
    }
    const otherProviders = declaredProviderIds(other.full)
    for (const id of otherProviders) {
      if (candidateProviders.has(id)) {
        const where = other.layer === 'home' ? 'Home 全局补丁' : `Profile「${other.profile}」`
        throw new Error(`Model Provider「${id}」与 ${where} 的配置存在同名冲突，请先清理冲突项后再保存，避免跨层静默遮蔽`)
      }
    }
  }
}

export async function saveDshPatchDocument(
  runtime: DshRuntimeInspection,
  source: DshSource,
  content: string,
  expectedRevision: string,
  assertUnchanged: () => Promise<void>,
): Promise<{ saved: true; document: DshConfigurationDocument }> {
  return configurationWrite(async committing => {
  const doc = source.document
  if (doc.readOnly) throw new Error(doc.readOnlyReason ?? '该 DeepSeek Harness 配置为只读，不能保存')
  if (doc.format !== 'yaml' || (doc.layer !== 'home' && doc.layer !== 'profile')) {
    throw new Error('仅支持保存 DeepSeek Harness 的 cordis.patch.yml 配置文件')
  }
  if (doc.layer === 'profile' && doc.profile?.toLowerCase() === 'desktop') {
    throw new Error(DESKTOP_READONLY_REASON)
  }
  if (doc.revision !== expectedRevision) {
    throw new Error('配置文件已被其他操作修改（修订版本不匹配），请重新读取后再保存')
  }
  assertNativeFileSize(content)
  validateDshPatchContent(content)
  await assertNoCrossLayerConflicts(runtime, doc.layer, doc.profile, content)
  await assertUnchanged()

  const parentDir = dirname(doc.path)
  if (await inspectRegularDirectory(parentDir) === 'absent') {
    await mkdir(parentDir, { recursive: true, mode: 0o700 })
  }
  try {
    const info = await lstat(doc.path)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('目标配置文件必须是普通文件，不支持符号链接')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const staged = `${doc.path}.teams-${randomUUID()}`
  try {
    const handle = await open(staged, 'wx', 0o600)
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    committing()
    await rename(staged, doc.path)
  } finally {
    await rm(staged, { force: true })
  }

  const reread = await readBoundedFile(doc.path)
  if (reread === undefined) throw new Error('保存后回读配置文件失败')
  return {
    saved: true,
    document: {
      ...doc,
      content: reread,
      revision: hash([doc.path, reread]),
      newFile: undefined,
    },
  }
  })
}

export const dshCategoryOrder = dshCategories
