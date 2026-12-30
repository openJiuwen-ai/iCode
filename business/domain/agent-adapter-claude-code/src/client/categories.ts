// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { runtimeContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { unverifiedVersionReadOnlyReason } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedClaudeCodeVersion } from '../shared/verified-version.js'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import {
  CLAUDE_AGENT_NAME_PATTERN,
  claudeCodeCategories,
  isSensitiveKey,
  redactClaudeSettingsContent,
  redactSensitiveRecord,
  validateClaudeAgentContent,
  validateClaudeMcpJsonContent,
  validateClaudeSettingsContent,
  validateClaudeSkillContent,
  type ClaudeCodeCategory,
  type ClaudeCodeConfiguration,
  type ClaudeCodeConfigurationDocument,
  type ClaudeCodeHookEntry,
  type ClaudeCodeLayer,
} from './configuration-contract.js'
import { inspectRegularDirectory, type ClaudeCodeRuntimeInspection } from './runtime.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const CLAUDE_CONFIG_MAX_BYTES = 256 * 1024
const CLAUDE_JSON_MAX_BYTES = 16 * 1024 * 1024

async function readBoundedTextFile(path: string, maxBytes: number): Promise<string | undefined> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw new Error(`配置文件不是普通文件或超过 ${Math.round(maxBytes / 1024)} KiB 上限：${path}`)
  }
  const handle = await open(path, 'r')
  try {
    const actual = await handle.stat()
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size > maxBytes) {
      throw new Error(`配置文件在打开期间发生变化或超过上限：${path}`)
    }
    const buf = Buffer.alloc(actual.size + 1)
    let size = 0
    while (size < buf.length) {
      const read = await handle.read(buf, size, buf.length - size, size)
      if (!read.bytesRead) break
      size += read.bytesRead
    }
    if (size > maxBytes) {
      throw new Error(`配置文件超过 ${Math.round(maxBytes / 1024)} KiB 上限：${path}`)
    }
    const after = await handle.stat()
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs) {
      throw new Error(`配置文件在读取期间发生变化：${path}`)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, size))
  } finally {
    await handle.close()
  }
}

const SKILL_READONLY_REASON = 'Claude Code 原生读取 ~/.claude/skills/；受管 Skill 统一安装在 ~/.agents/skills/，不会双写。如需共享可由用户手动将 ~/.agents/skills/ 软链接到 ~/.claude/skills/。'
const PROJECT_READONLY_REASON = '项目级配置在当前适配器中为只读展示，请在项目仓库中直接维护。'
const HOOK_READONLY_REASON = 'Claude Code Hook 仅支持只读静态扫描，不会执行脚本。'
const PLUGIN_READONLY_REASON = 'Claude Code Plugin 仅支持只读扫描；请使用 Claude Code 原生命令管理插件。'

export const configurationBinding = (runtime: ClaudeCodeRuntimeInspection) =>
  runtimeContextDigest({ adapterId: 'claude-code', entry: runtime.entry, target: runtime.target, launchBinding: runtime.launchBinding, configRoot: runtime.configRoot, configFiles: [runtime.mcpFile], version: runtime.version })

export interface ClaudeCodeSource {
  document: ClaudeCodeConfigurationDocument
  full: string | undefined
  unreadableReason?: string
}

function parseHooksFromSettings(
  parsed: Record<string, unknown>,
  sourcePath: string,
  scopeLabel: string,
): ClaudeCodeHookEntry[] {
  const entries: ClaudeCodeHookEntry[] = []
  if (!object(parsed.hooks)) return entries
  for (const [eventName, groups] of Object.entries(parsed.hooks)) {
    if (!Array.isArray(groups)) continue
    groups.forEach((groupItem, groupIdx) => {
      if (!object(groupItem)) return
      const matcher = typeof groupItem.matcher === 'string' && groupItem.matcher.trim() ? groupItem.matcher.trim() : undefined
      const handlers = Array.isArray(groupItem.hooks) ? groupItem.hooks : [groupItem]
      handlers.forEach((handler, handlerIdx) => {
        if (!object(handler)) return
        const typeLabel = typeof handler.type === 'string' ? handler.type : 'command'
        const action = typeof handler.command === 'string'
          ? handler.command
          : typeof handler.prompt === 'string'
            ? `[${typeLabel}] ${handler.prompt.slice(0, 120)}`
            : `[${typeLabel}]`
        entries.push({
          id: hash([sourcePath, eventName, groupIdx, handlerIdx, action]).slice(0, 24),
          name: matcher ? `${eventName} (${matcher})` : eventName,
          event: eventName,
          action,
          source: sourcePath,
          state: 'configured',
          details: {
            scope: scopeLabel,
            type: typeLabel,
            ...(matcher ? { matcher } : {}),
            sourcePath,
          },
        })
      })
    })
  }
  return entries
}

export async function claudeCategorySources(
  runtime: ClaudeCodeRuntimeInspection,
  requested?: ClaudeCodeCategory,
  options?: { cwd?: string },
) {
  const versionReadOnly = !isVerifiedClaudeCodeVersion(runtime.version)
  const sources: ClaudeCodeSource[] = []
  const files: ClaudeCodeConfiguration['files'] = []
  const resources: ClaudeCodeConfiguration['resources'] = { agent: [], model: [], skill: [], mcp: [], hook: [], plugin: [] }
  const hooks: ClaudeCodeHookEntry[] = []
  const diagnostics: string[] = []

  const addSource = (
    path: string,
    full: string | undefined,
    content: string,
    category: ClaudeCodeCategory,
    label: string,
    format: ClaudeCodeConfigurationDocument['format'],
    layer: ClaudeCodeLayer,
    opts: { readOnly?: boolean; readOnlyReason?: string; newFile?: boolean; revisionSeed?: unknown; unreadableReason?: string } = {},
  ) => {
    const key = hash([path, category]).slice(0, 32)
    const document: ClaudeCodeConfigurationDocument = {
      key,
      path,
      label,
      content,
      revision: hash(opts.revisionSeed ?? [path, full ?? null]),
      format,
      layer,
      category,
      ...(opts.newFile ? { newFile: true } : {}),
      ...(opts.readOnly ? { readOnly: true, readOnlyReason: opts.readOnlyReason } : {}),
    }
    sources.push({ document, full, ...(opts.unreadableReason ? { unreadableReason: opts.unreadableReason } : {}) })
    files.push({
      key,
      label,
      path,
      category,
      layer,
      ...(document.newFile ? { newFile: true } : {}),
      ...(document.readOnly ? { readOnly: true, readOnlyReason: document.readOnlyReason } : {}),
    })
    return document
  }

  const wanted = (category: ClaudeCodeCategory) => !requested || requested === category
  const settingsPath = join(runtime.configRoot, 'settings.json')
  let settingsFull: string | undefined
  let settingsParsed: Record<string, unknown> | undefined
  let settingsReadError: string | undefined

  if (wanted('model') || wanted('hook') || wanted('plugin')) {
    const configState = await inspectRegularDirectory(runtime.configRoot)
    if (configState === 'directory') {
      try {
        settingsFull = await readBoundedTextFile(settingsPath, CLAUDE_CONFIG_MAX_BYTES)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        settingsReadError = `读取 settings.json 失败：${message}`
        diagnostics.push(settingsReadError)
      }
    }
    if (settingsFull !== undefined) {
      try {
        settingsParsed = validateClaudeSettingsContent(settingsFull)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        settingsReadError = `解析 settings.json 失败：${message}`
        diagnostics.push(settingsReadError)
      }
    }
  }

  if (wanted('model')) {
    const settingsProtectionReason = settingsReadError ? `无法安全编辑 settings.json（只读保护）：${settingsReadError}` : undefined
    const doc = settingsProtectionReason
      ? addSource(settingsPath, settingsFull, settingsFull ?? '', 'model', '用户配置 · settings.json', 'json', 'user', {
          readOnly: true,
          readOnlyReason: settingsProtectionReason,
          newFile: false,
          revisionSeed: [settingsPath, 'unreadable', settingsReadError],
          unreadableReason: settingsProtectionReason,
        })
      : addSource(settingsPath, settingsFull, settingsFull ?? '{}\n', 'model', '用户配置 · settings.json', 'json', 'user', {
          readOnly: versionReadOnly,
          readOnlyReason: versionReadOnly ? unverifiedVersionReadOnlyReason : undefined,
          newFile: settingsFull === undefined,
        })
    const modelName = settingsParsed && typeof settingsParsed.model === 'string' && settingsParsed.model.trim()
      ? settingsParsed.model.trim()
      : '默认模型'
    resources.model.push({
      id: `${doc.key}/default-model`,
      name: '默认模型',
      description: settingsReadError ? 'settings.json 读取或解析异常（只读保护），请检查原文件' : modelName,
      scope: '用户全局配置 (~/.claude/settings.json)',
      path: settingsPath,
      key: doc.key,
      layer: 'user',
      readOnly: doc.readOnly,
      readOnlyReason: doc.readOnlyReason,
    })
    if (settingsParsed && object(settingsParsed.env)) {
      for (const [envKey, envValue] of Object.entries(settingsParsed.env)) {
        if (typeof envValue !== 'string') continue
        const sensitive = isSensitiveKey(envKey)
        resources.model.push({
          id: `${doc.key}/env/${encodeURIComponent(envKey)}`,
          name: envKey,
          description: sensitive ? '凭据环境变量（已隐藏）' : envValue,
          scope: '用户环境变量 (settings.json env)',
          path: settingsPath,
          key: doc.key,
          layer: 'user',
          readOnly: doc.readOnly || sensitive,
          readOnlyReason: sensitive ? '凭据类环境变量仅显示存在性，不透出明文值' : doc.readOnlyReason,
        })
      }
    }
  }

  if (wanted('mcp')) {
    let userMcpFull: string | undefined
    let userMcpParsed: Record<string, unknown> | undefined
    let userMcpReadError: string | undefined
    try {
      userMcpFull = await readBoundedTextFile(runtime.mcpFile, CLAUDE_JSON_MAX_BYTES)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      userMcpReadError = `读取 Claude Code MCP 配置失败（${runtime.mcpFile}）：${message}`
      diagnostics.push(userMcpReadError)
    }
    if (userMcpFull !== undefined) {
      try {
        userMcpParsed = validateClaudeMcpJsonContent(userMcpFull)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        userMcpReadError = `解析用户 MCP 配置失败（${runtime.mcpFile}）：${message}`
        diagnostics.push(userMcpReadError)
      }
    }
    const mcpProtectionReason = userMcpReadError ? `无法安全编辑 .claude.json（只读保护）：${userMcpReadError}` : undefined
    const userDoc = mcpProtectionReason
      ? addSource(runtime.mcpFile, userMcpFull, userMcpFull ?? '', 'mcp', '用户 MCP · .claude.json', 'json', 'user', {
          readOnly: true,
          readOnlyReason: mcpProtectionReason,
          newFile: false,
          revisionSeed: [runtime.mcpFile, 'unreadable', userMcpReadError],
          unreadableReason: mcpProtectionReason,
        })
      : addSource(runtime.mcpFile, userMcpFull, userMcpFull ?? '{\n  "mcpServers": {}\n}\n', 'mcp', '用户 MCP · .claude.json', 'json', 'user', {
          readOnly: versionReadOnly,
          readOnlyReason: versionReadOnly ? unverifiedVersionReadOnlyReason : undefined,
          newFile: userMcpFull === undefined,
        })
    if (userMcpParsed?.mcpServers !== undefined && !object(userMcpParsed.mcpServers)) diagnostics.push('mcpServers 结构无法完整枚举')
    if (object(userMcpParsed?.projects) && Object.values(userMcpParsed.projects).some(project => object(project) && Object.hasOwn(project, 'mcpServers'))) diagnostics.push('用户配置中的项目 MCP 声明尚未纳入全局核对')
    if (userMcpParsed && object(userMcpParsed.mcpServers)) {
      for (const [name, server] of Object.entries(userMcpParsed.mcpServers)) {
        if (!object(server)) { diagnostics.push('MCP 条目不是对象，无法完整核对'); continue }
        const isRemote = server.type === 'http' || server.type === 'sse' || server.type === 'streamable-http'
          || (server.type === undefined && typeof server.url === 'string' && server.command === undefined)
        const transport = isRemote ? String(server.type ?? 'http') : 'stdio'
        const targetDesc = isRemote ? String(server.url ?? '') : String(server.command ?? '')
        resources.mcp.push({
          id: `${userDoc.key}/mcp/${encodeURIComponent(name)}`,
          name,
          description: `${transport}${targetDesc ? ` · ${targetDesc}` : ''}（未探测连接）`,
          scope: '用户全局层 (~/.claude.json)',
          path: runtime.mcpFile,
          key: userDoc.key,
          layer: 'user',
          readOnly: userDoc.readOnly,
          readOnlyReason: userDoc.readOnlyReason,
        })
      }
    }
    if (options?.cwd) {
      const projectMcpPath = join(options.cwd, '.mcp.json')
      let projectMcpFull: string | undefined
      try {
        projectMcpFull = await readBoundedFile(projectMcpPath)
      } catch (error) {
        diagnostics.push(`读取项目 .mcp.json 失败（${projectMcpPath}）：${error instanceof Error ? error.message : String(error)}`)
      }
      if (projectMcpFull !== undefined) {
        let projectMcpContent = projectMcpFull
        let parsedProjectMcp: Record<string, unknown> | undefined
        try {
          const rawParsed: unknown = JSON.parse(projectMcpFull)
          if (object(rawParsed)) {
            projectMcpContent = JSON.stringify(redactSensitiveRecord(rawParsed), null, 2) + '\n'
          }
          parsedProjectMcp = validateClaudeMcpJsonContent(projectMcpFull)
        } catch (error) {
          diagnostics.push(`解析项目 .mcp.json 失败（${projectMcpPath}）：${error instanceof Error ? error.message : String(error)}`)
        }
        const projectDoc = addSource(projectMcpPath, projectMcpFull, projectMcpContent, 'mcp', '项目 MCP · .mcp.json', 'json', 'project', {
          readOnly: true,
          readOnlyReason: PROJECT_READONLY_REASON,
        })
        if (parsedProjectMcp && object(parsedProjectMcp.mcpServers)) {
          for (const [name, server] of Object.entries(parsedProjectMcp.mcpServers)) {
            if (!object(server)) { diagnostics.push('MCP 条目不是对象，无法完整核对'); continue }
            const isRemote = server.type === 'http' || server.type === 'sse' || server.type === 'streamable-http'
              || (server.type === undefined && typeof server.url === 'string' && server.command === undefined)
            const transport = isRemote ? String(server.type ?? 'http') : 'stdio'
            resources.mcp.push({
              id: `${projectDoc.key}/mcp/${encodeURIComponent(name)}`,
              name,
              description: `${transport} · 项目级声明（只读）`,
              scope: '项目层 (.mcp.json)',
              path: projectMcpPath,
              key: projectDoc.key,
              layer: 'project',
              readOnly: true,
              readOnlyReason: PROJECT_READONLY_REASON,
            })
          }
        }
      }
    }
  }

  if (wanted('agent')) {
    const agentLayers: Array<{ dir: string; layer: 'user' | 'project'; scope: string; readOnly: boolean; readOnlyReason?: string }> = [
      {
        dir: join(runtime.configRoot, 'agents'),
        layer: 'user',
        scope: '用户 Subagent (~/.claude/agents)',
        readOnly: versionReadOnly,
        readOnlyReason: versionReadOnly ? unverifiedVersionReadOnlyReason : undefined,
      },
      ...(options?.cwd
        ? [{
            dir: join(options.cwd, '.claude', 'agents'),
            layer: 'project' as const,
            scope: '项目 Subagent (.claude/agents)',
            readOnly: true,
            readOnlyReason: PROJECT_READONLY_REASON,
          }]
        : []),
    ]
    let totalAgents = 0
    for (const target of agentLayers) {
      let exists: boolean
      try { exists = await checkedDirectory(target.dir) }
      catch (error) {
        diagnostics.push(`检查 Agent 目录失败（${target.dir}）：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (!exists) continue
      let entries
      try { entries = await readdir(target.dir, { withFileTypes: true }) }
      catch (error) {
        diagnostics.push(`读取 Agent 目录失败（${target.dir}）：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink()) {
          diagnostics.push(`已跳过符号链接 Agent 文件：${join(target.dir, entry.name)}`)
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        if (++totalAgents > 200) {
          diagnostics.push('Agent 文件数量超过 200 上限，后续条目已截断')
          break
        }
        const filePath = join(target.dir, entry.name)
        let content: string | undefined
        try { content = await readBoundedFile(filePath) }
        catch (error) {
          diagnostics.push(`读取 Agent 文件失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (content === undefined) continue
        const fallbackName = entry.name.slice(0, -3)
        let meta: Record<string, unknown> = {}
        try { meta = validateClaudeAgentContent(content) }
        catch (error) {
          diagnostics.push(`解析 Agent frontmatter 失败（${filePath}）：${error instanceof Error ? error.message : String(error)}`)
        }
        const displayName = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : fallbackName
        const description = typeof meta.description === 'string' && meta.description.trim()
          ? meta.description.trim()
          : 'Claude Code Subagent Markdown 定义'
        const doc = addSource(filePath, content, content, 'agent', `${displayName} · ${entry.name}`, 'markdown', target.layer, {
          readOnly: target.readOnly,
          readOnlyReason: target.readOnlyReason,
        })
        resources.agent.push({
          id: doc.key,
          name: displayName,
          description,
          scope: target.scope,
          path: filePath,
          key: doc.key,
          layer: target.layer,
          readOnly: doc.readOnly,
          readOnlyReason: doc.readOnlyReason,
        })
      }
    }
  }

  if (wanted('skill')) {
    const skillRoots = [
      { dir: join(runtime.configRoot, 'skills'), label: 'Claude Code 用户目录 (~/.claude/skills · 只读)' },
      ...(options?.cwd ? [{ dir: join(options.cwd, '.claude', 'skills'), label: 'Claude Code 项目目录 (.claude/skills · 只读)' }] : []),
    ]
    const seenPaths = new Set<string>()
    for (const rootInfo of skillRoots) {
      let exists: boolean
      try { exists = await checkedDirectory(rootInfo.dir) }
      catch (error) {
        diagnostics.push(`检查 Skill 目录失败（${rootInfo.dir}）：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (!exists) continue
      let entries
      try { entries = await readdir(rootInfo.dir, { withFileTypes: true }) }
      catch (error) {
        diagnostics.push(`读取 Skill 目录失败（${rootInfo.dir}）：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.')) continue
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
        try { metadata = validateClaudeSkillContent(content) }
        catch (error) {
          diagnostics.push(`解析 Skill frontmatter 失败（${skillPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const name = typeof metadata.name === 'string' && metadata.name.trim() ? metadata.name.trim() : fallbackName!
        const doc = addSource(skillPath, content, content, 'skill', `${name} · Skill Markdown`, 'markdown', 'skill', {
          readOnly: true,
          readOnlyReason: SKILL_READONLY_REASON,
        })
        resources.skill.push({
          id: doc.key,
          name,
          description: typeof metadata.description === 'string' && metadata.description ? metadata.description : '本地发现的 Claude Code Skill',
          scope: rootInfo.label,
          path: skillPath,
          key: doc.key,
          layer: 'skill',
          readOnly: true,
          readOnlyReason: SKILL_READONLY_REASON,
        })
      }
    }
  }

  if (wanted('hook')) {
    if (settingsParsed) {
      hooks.push(...parseHooksFromSettings(settingsParsed, settingsPath, '用户 settings.json'))
    }
    if (options?.cwd) {
      for (const fileName of ['settings.json', 'settings.local.json'] as const) {
        const projectSettings = join(options.cwd, '.claude', fileName)
        let raw: string | undefined
        try { raw = await readBoundedFile(projectSettings) }
        catch (error) {
          diagnostics.push(`读取项目 ${fileName} 失败（${projectSettings}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (raw === undefined) continue
        try {
          const parsed = validateClaudeSettingsContent(raw)
          hooks.push(...parseHooksFromSettings(parsed, projectSettings, `项目 .claude/${fileName}`))
        } catch (error) {
          diagnostics.push(`解析项目 ${fileName} 失败（${projectSettings}）：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    for (const hook of hooks) {
      resources.hook.push({
        id: hook.id,
        name: hook.name,
        description: `${hook.event} · ${hook.action}`,
        scope: String(hook.details.scope ?? '只读线索'),
        path: hook.source,
        readOnly: true,
        readOnlyReason: HOOK_READONLY_REASON,
      })
    }
  }

  if (wanted('plugin')) {
    if (settingsFull !== undefined && settingsParsed !== undefined) {
      const redactedSettings = redactClaudeSettingsContent(settingsFull)
      const doc = addSource(settingsPath, settingsFull, redactedSettings, 'plugin', '用户插件开关 · settings.json', 'json', 'plugin', {
        readOnly: true,
        readOnlyReason: PLUGIN_READONLY_REASON,
        newFile: false,
      })
      if (object(settingsParsed.enabledPlugins)) {
        for (const [pluginName, enabled] of Object.entries(settingsParsed.enabledPlugins)) {
          if (typeof enabled !== 'boolean') continue
          resources.plugin.push({
            id: `${doc.key}/plugin/${encodeURIComponent(pluginName)}`,
            name: pluginName,
            description: enabled ? 'settings.json enabledPlugins · 已启用' : 'settings.json enabledPlugins · 已停用',
            scope: '用户配置 (settings.json)',
            path: settingsPath,
            key: doc.key,
            layer: 'plugin',
            readOnly: true,
            readOnlyReason: PLUGIN_READONLY_REASON,
          })
        }
      }
    }
    const pluginsDir = join(runtime.configRoot, 'plugins')
    let hasPluginsDir = false
    try { hasPluginsDir = await checkedDirectory(pluginsDir) }
    catch (error) {
      diagnostics.push(`检查 plugins 目录失败（${pluginsDir}）：${error instanceof Error ? error.message : String(error)}`)
    }
    if (hasPluginsDir) {
      try {
        const entries = await readdir(pluginsDir, { withFileTypes: true })
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.name.startsWith('.')) continue
          if (entry.isSymbolicLink()) {
            diagnostics.push(`已跳过符号链接插件条目：${join(pluginsDir, entry.name)}`)
            continue
          }
          const entryPath = join(pluginsDir, entry.name)
          resources.plugin.push({
            id: hash([entryPath, 'plugin-dir']).slice(0, 24),
            name: entry.name,
            description: entry.isDirectory() ? '本地插件目录（只读）' : '本地插件文件（只读）',
            scope: '用户插件目录 (~/.claude/plugins)',
            path: entryPath,
            layer: 'plugin',
            readOnly: true,
            readOnlyReason: PLUGIN_READONLY_REASON,
          })
        }
      } catch (error) {
        diagnostics.push(`读取 plugins 目录失败（${pluginsDir}）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  return {
    sources,
    files,
    resources,
    hooks,
    diagnostics,
    ...(versionReadOnly ? { readOnly: true as const, readOnlyReason: unverifiedVersionReadOnlyReason } : {}),
  }
}

async function atomicWriteRegularFile(targetPath: string, content: string, maxBytes = CLAUDE_CONFIG_MAX_BYTES): Promise<string> {
  const parentDir = dirname(targetPath)
  if (await inspectRegularDirectory(parentDir) === 'absent') {
    await mkdir(parentDir, { recursive: true, mode: 0o700 })
  }
  try {
    const info = await lstat(targetPath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('目标配置文件必须是普通文件，不支持符号链接')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const staged = `${targetPath}.teams-${randomUUID()}`
  try {
    const handle = await open(staged, 'wx', 0o600)
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(staged, targetPath)
  } finally {
    await rm(staged, { force: true })
  }
  const reread = await readBoundedTextFile(targetPath, maxBytes)
  if (reread === undefined) throw new Error('保存后回读配置文件失败')
  return reread
}

export async function saveClaudeDocument(
  source: ClaudeCodeSource,
  content: string,
  expectedRevision: string,
  assertUnchanged: () => Promise<void>,
): Promise<{ saved: true; document: ClaudeCodeConfigurationDocument }> {
  const doc = source.document
  if (source.unreadableReason) throw new Error(source.unreadableReason)
  if (doc.readOnly) throw new Error(doc.readOnlyReason ?? '该 Claude Code 配置为只读，不能保存')
  if (doc.layer !== 'user') throw new Error('仅支持保存用户级 Claude Code 配置文件')
  if (doc.revision !== expectedRevision) {
    throw new Error('配置文件已被其他操作修改（修订版本不匹配），请重新读取后再保存')
  }
  const maxBytes = doc.category === 'mcp' ? CLAUDE_JSON_MAX_BYTES : CLAUDE_CONFIG_MAX_BYTES
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    throw new Error(`配置文件内容超过 ${Math.round(maxBytes / 1024)} KiB 上限`)
  }
  if (doc.category === 'model') validateClaudeSettingsContent(content)
  else if (doc.category === 'mcp') validateClaudeMcpJsonContent(content)
  else if (doc.category === 'agent') validateClaudeAgentContent(content)
  else throw new Error('该配置类别仅支持只读查看')

  await assertUnchanged()
  const existingOnDisk = await readBoundedTextFile(doc.path, maxBytes)
  if (existingOnDisk !== source.full) {
    throw new Error('配置文件已被其他操作修改（修订版本不匹配），请重新读取后再保存')
  }
  if (existingOnDisk !== undefined) {
    if (doc.category === 'model') validateClaudeSettingsContent(existingOnDisk)
    else if (doc.category === 'mcp') validateClaudeMcpJsonContent(existingOnDisk)
  }

  const reread = await atomicWriteRegularFile(doc.path, content, maxBytes)
  return {
    saved: true,
    document: {
      ...doc,
      content: reread,
      revision: hash([doc.path, reread]),
      newFile: undefined,
    },
  }
}

export async function createClaudeAgentFile(
  runtime: ClaudeCodeRuntimeInspection,
  name: string,
  content: string,
  assertUnchanged: () => Promise<void>,
): Promise<{ saved: true; document: ClaudeCodeConfigurationDocument }> {
  if (!CLAUDE_AGENT_NAME_PATTERN.test(name)) {
    throw new Error('Agent 名称无效，须为 1-64 位字母/数字/点/下划线/连字符')
  }
  if (Buffer.byteLength(content, 'utf8') > 256 * 1024) {
    throw new Error('配置文件内容超过 256 KiB 上限')
  }
  validateClaudeAgentContent(content)
  await assertUnchanged()
  const agentsDir = join(runtime.configRoot, 'agents')
  if (await inspectRegularDirectory(agentsDir) === 'absent') {
    await mkdir(agentsDir, { recursive: true, mode: 0o700 })
  }
  const targetPath = join(agentsDir, `${name}.md`)
  try {
    await lstat(targetPath)
    throw new Error(`Agent「${name}」已存在，请直接编辑现有文件`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const reread = await atomicWriteRegularFile(targetPath, content)
  const key = hash([targetPath, 'agent']).slice(0, 32)
  return {
    saved: true,
    document: {
      key,
      path: targetPath,
      label: `${name} · ${name}.md`,
      content: reread,
      revision: hash([targetPath, reread]),
      format: 'markdown',
      layer: 'user',
      category: 'agent',
    },
  }
}

export async function deleteClaudeAgentFile(
  source: ClaudeCodeSource,
  expectedRevision: string,
  assertUnchanged: () => Promise<void>,
): Promise<{ deleted: true; key: string }> {
  const doc = source.document
  if (doc.category !== 'agent' || doc.layer !== 'user' || doc.readOnly) {
    throw new Error(doc.readOnlyReason ?? '仅支持删除用户级可编辑 Agent 文件')
  }
  if (doc.revision !== expectedRevision) {
    throw new Error('Agent 文件已被其他操作修改（修订版本不匹配），请重新读取后再删除')
  }
  await assertUnchanged()
  const info = await lstat(doc.path)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('目标 Agent 文件必须是普通文件，不支持符号链接')
  }
  await rm(doc.path)
  return { deleted: true, key: doc.key }
}

export const claudeCategoryOrder = claudeCodeCategories
