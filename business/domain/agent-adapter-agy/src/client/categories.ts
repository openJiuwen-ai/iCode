// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import { checkedDirectory, readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import {
  AGY_AGENT_UNAVAILABLE_REASON,
  AGY_READ_ONLY_REASON,
  agyCategories,
  extractAgyHooks,
  extractAgyModel,
  parseAgyJsonObject,
  redactSensitiveRecord,
  skillMetadata,
  type AgyCategory,
  type AgyConfiguration,
  type AgyConfigurationDocument,
  type AgyHookEntry,
} from './configuration-contract.js'
import { inspectRegularDirectory, type AgyRuntimeInspection } from './runtime.js'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const MAX_SKILL_DEPTH = 4
const MAX_SKILL_ENTRIES = 500

export interface AgySource {
  document: AgyConfigurationDocument
  full?: string
}

export const configurationBinding = (runtime: AgyRuntimeInspection): string =>
  hash([runtime.entry, runtime.target, runtime.launchBinding, runtime.root, runtime.version])

export async function readAgySettingsDefaults(root: string): Promise<{ model: string; selectedAuthType?: string; configRevision: string }> {
  const settingsPath = join(root, 'settings.json')
  const raw = await readBoundedFile(settingsPath)
  if (raw === undefined) {
    return { model: 'auto', configRevision: hash([settingsPath, null]) }
  }
  const parsed = parseAgyJsonObject(raw, 'settings.json')
  const extracted = extractAgyModel(parsed)
  return {
    model: extracted.model ?? 'auto',
    ...(extracted.selectedAuthType ? { selectedAuthType: extracted.selectedAuthType } : {}),
    configRevision: hash([settingsPath, raw]),
  }
}

function formatRedactedJson(parsed: Record<string, unknown>): string {
  return JSON.stringify(redactSensitiveRecord(parsed), null, 2) + '\n'
}

export async function agyCategorySources(
  runtime: AgyRuntimeInspection,
  requested?: AgyCategory,
  discovery?: { cwd?: string },
): Promise<{
  sources: AgySource[]
  files: AgyConfiguration['files']
  resources: AgyConfiguration['resources']
  hooks: AgyHookEntry[]
  diagnostics: string[]
  readOnly: true
  readOnlyReason: string
}> {
  const sources: AgySource[] = []
  const files: AgyConfiguration['files'] = []
  const resources: AgyConfiguration['resources'] = { agent: [], model: [], skill: [], mcp: [], hook: [], plugin: [] }
  const hooks: AgyHookEntry[] = []
  const diagnostics: string[] = []

  const addSource = (
    path: string,
    full: string | undefined,
    content: string,
    category: AgyCategory,
    label: string,
    format: AgyConfigurationDocument['format'],
    layer: AgyConfigurationDocument['layer'],
    readOnlyReason = AGY_READ_ONLY_REASON,
  ) => {
    const key = hash([path, category]).slice(0, 32)
    const document: AgyConfigurationDocument = {
      key,
      path,
      label,
      content,
      revision: hash([path, full ?? null]),
      format,
      layer,
      readOnly: true,
      readOnlyReason,
    }
    sources.push({ document, full })
    files.push({
      key,
      label,
      path,
      category,
      layer,
      readOnly: true,
      readOnlyReason,
    })
    return document
  }

  const wanted = (category: AgyCategory) => !requested || requested === category
  const rootState = await inspectRegularDirectory(runtime.root)

  const readJsonConfig = async (filename: string): Promise<{ path: string; full?: string; parsed?: Record<string, unknown>; error?: string }> => {
    const filePath = join(runtime.root, filename)
    if (rootState !== 'directory') return { path: filePath }
    let full: string | undefined
    try {
      full = await readBoundedFile(filePath)
    } catch (error) {
      const msg = `读取 ${filename} 失败：${error instanceof Error ? error.message : String(error)}`
      diagnostics.push(msg)
      return { path: filePath, error: msg }
    }
    if (full === undefined) return { path: filePath }
    try {
      return { path: filePath, full, parsed: parseAgyJsonObject(full, filename) }
    } catch (error) {
      const msg = `解析 ${filename} 失败：${error instanceof Error ? error.message : String(error)}`
      diagnostics.push(msg)
      return { path: filePath, full, error: msg }
    }
  }

  const settingsFile = (wanted('model') || wanted('mcp') || wanted('hook'))
    ? await readJsonConfig('settings.json')
    : { path: join(runtime.root, 'settings.json') }

  if (wanted('model')) {
    const displayContent = settingsFile.parsed
      ? formatRedactedJson(settingsFile.parsed)
      : settingsFile.full ?? '{}\n'
    const doc = addSource(
      settingsFile.path,
      settingsFile.full,
      displayContent,
      'model',
      '用户全局配置 · settings.json',
      'json',
      'user',
    )
    const extracted = settingsFile.parsed ? extractAgyModel(settingsFile.parsed) : {}
    const descParts = settingsFile.error
      ? [settingsFile.error]
      : [
          extracted.model ? `模型：${extracted.model}` : '默认自动路由 (auto)',
          ...(extracted.selectedAuthType ? [`认证方式：${extracted.selectedAuthType}`] : []),
        ]
    resources.model.push({
      id: `${doc.key}/default-model`,
      name: extracted.model ?? '默认模型 (auto)',
      description: descParts.join(' · '),
      scope: '当前系统用户 (~/.gemini/antigravity-cli/settings.json)',
      path: settingsFile.path,
      key: doc.key,
      layer: 'user',
      readOnly: true,
      readOnlyReason: AGY_READ_ONLY_REASON,
    })
  }

  if (wanted('mcp')) {
    const mcpConfigFile = await readJsonConfig('mcp_config.json')
    if (mcpConfigFile.full !== undefined || mcpConfigFile.error !== undefined) {
      const displayContent = mcpConfigFile.parsed
        ? formatRedactedJson(mcpConfigFile.parsed)
        : mcpConfigFile.full ?? '{}\n'
      const mcpDoc = addSource(
        mcpConfigFile.path,
        mcpConfigFile.full,
        displayContent,
        'mcp',
        'MCP 配置 · mcp_config.json',
        'json',
        'mcp',
      )
      const servers = mcpConfigFile.parsed && object(mcpConfigFile.parsed.mcpServers)
        ? mcpConfigFile.parsed.mcpServers
        : undefined
      if (servers) {
        for (const [serverName, entry] of Object.entries(servers)) {
          if (!object(entry)) continue
          const isHttp = typeof entry.httpUrl === 'string' || typeof entry.url === 'string' || typeof entry.serverUrl === 'string'
          const transport = isHttp ? 'http' : 'stdio'
          const target = isHttp ? String(entry.httpUrl ?? entry.url ?? entry.serverUrl ?? '') : String(entry.command ?? '')
          resources.mcp.push({
            id: `${mcpDoc.key}/mcp/${encodeURIComponent(serverName)}`,
            name: serverName,
            description: `${transport} · ${target || '未指定'}（只读预览）`,
            scope: '当前系统用户 (mcp_config.json)',
            path: mcpConfigFile.path,
            key: mcpDoc.key,
            layer: 'mcp',
            readOnly: true,
            readOnlyReason: AGY_READ_ONLY_REASON,
          })
        }
      }
    }
    if (settingsFile.parsed && object(settingsFile.parsed.mcpServers)) {
      const settingsDoc = addSource(
        settingsFile.path,
        settingsFile.full,
        formatRedactedJson(settingsFile.parsed),
        'mcp',
        '用户全局配置 · settings.json',
        'json',
        'user',
      )
      for (const [serverName, entry] of Object.entries(settingsFile.parsed.mcpServers)) {
        if (!object(entry)) continue
        const isHttp = typeof entry.httpUrl === 'string' || typeof entry.url === 'string' || typeof entry.serverUrl === 'string'
        const transport = isHttp ? 'http' : 'stdio'
        const target = isHttp ? String(entry.httpUrl ?? entry.url ?? entry.serverUrl ?? '') : String(entry.command ?? '')
        resources.mcp.push({
          id: `${settingsDoc.key}/mcp/${encodeURIComponent(serverName)}`,
          name: serverName,
          description: `${transport} · ${target || '未指定'}（只读预览）`,
          scope: '当前系统用户 (settings.json)',
          path: settingsFile.path,
          key: settingsDoc.key,
          layer: 'user',
          readOnly: true,
          readOnlyReason: AGY_READ_ONLY_REASON,
        })
      }
    }
  }

  if (wanted('agent')) {
    diagnostics.push(AGY_AGENT_UNAVAILABLE_REASON)
  }

  if (wanted('hook')) {
    const hooksFile = await readJsonConfig('hooks.json')
    if (hooksFile.full !== undefined || hooksFile.error !== undefined) {
      const displayContent = hooksFile.parsed
        ? formatRedactedJson(hooksFile.parsed)
        : hooksFile.full ?? '{}\n'
      addSource(
        hooksFile.path,
        hooksFile.full,
        displayContent,
        'hook',
        'Hook 配置 · hooks.json',
        'json',
        'user',
      )
    }
    if (hooksFile.parsed) {
      hooks.push(...extractAgyHooks(hooksFile.parsed, hooksFile.path, '当前系统用户 (hooks.json)'))
    }
    if (settingsFile.parsed && object(settingsFile.parsed.hooks)) {
      hooks.push(...extractAgyHooks(settingsFile.parsed, settingsFile.path, '当前系统用户 (settings.json)'))
    }
    for (const hook of hooks) {
      resources.hook.push({
        id: hash([hook.id]).slice(0, 24),
        name: hook.name,
        description: `${hook.event} · ${hook.action} (${hook.state})`,
        scope: String(hook.details.scope ?? '只读扫描'),
        path: hook.source,
        readOnly: true,
        readOnlyReason: AGY_READ_ONLY_REASON,
      })
    }
  }

  if (wanted('skill')) {
    const skillRoots: Array<{ dir: string; label: string }> = [
      { dir: join(runtime.agentsHome, 'skills'), label: '跨 Agent 共享目录 (~/.agents/skills)' },
      { dir: join(runtime.root, 'skills'), label: 'Antigravity CLI 用户目录 (<configRoot>/skills)' },
    ]
    if (discovery?.cwd) {
      if (!isAbsolute(discovery.cwd)) throw new Error('Antigravity CLI Skill discovery cwd must be an absolute path')
      const projectAgentsDir = resolve(join(discovery.cwd, '.agents', 'skills'))
      if (projectAgentsDir !== resolve(join(runtime.agentsHome, 'skills'))) {
        skillRoots.push({ dir: projectAgentsDir, label: '当前项目共享目录 (.agents/skills)' })
      }
    }

    const seenCanonical = new Set<string>()
    let visited = 0

    const scanSkillDir = async (directory: string, base: string, rootInfo: typeof skillRoots[number], depth: number): Promise<void> => {
      if (depth > MAX_SKILL_DEPTH) {
        diagnostics.push(`已达到 Skill 扫描深度上限（${MAX_SKILL_DEPTH}）：${directory}`)
        return
      }
      let dirExists: boolean
      try { dirExists = await checkedDirectory(directory) }
      catch (error) {
        diagnostics.push(`跳过不可用或符号链接 Skill 目录（${directory}）：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      if (!dirExists) return

      let entries
      try { entries = await readdir(directory, { withFileTypes: true }) }
      catch (error) {
        diagnostics.push(`读取 Skill 目录失败（${directory}）：${error instanceof Error ? error.message : String(error)}`)
        return
      }

      const hasSkillMarker = entries.some(entry => entry.name === 'SKILL.md')
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (++visited > MAX_SKILL_ENTRIES) {
          diagnostics.push(`Skill 扫描条目数超过上限（${MAX_SKILL_ENTRIES}），已截断`)
          return
        }
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        if (hasSkillMarker && entry.name !== 'SKILL.md') continue
        const fullPath = join(directory, entry.name)
        if (entry.isSymbolicLink()) {
          diagnostics.push(`已跳过符号链接 Skill 条目：${fullPath}`)
          continue
        }
        if (entry.isDirectory()) {
          await scanSkillDir(fullPath, base, rootInfo, depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        const isSkillFile = entry.name === 'SKILL.md' || (directory === base && entry.name.endsWith('.md'))
        if (!isSkillFile) continue

        let fileInfo
        try { fileInfo = await lstat(fullPath) }
        catch (error) {
          diagnostics.push(`读取 Skill 文件信息失败（${fullPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
          diagnostics.push(`已跳过非普通文件 Skill 条目：${fullPath}`)
          continue
        }

        let actual: string
        try { actual = await realpath(fullPath) }
        catch (error) {
          diagnostics.push(`解析 Skill 规范路径失败（${fullPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const canonical = process.platform === 'win32' ? actual.toLowerCase() : actual
        if (seenCanonical.has(canonical)) continue
        seenCanonical.add(canonical)

        let content: string | undefined
        try { content = await readBoundedFile(fullPath) }
        catch (error) {
          diagnostics.push(`读取 Skill 文件失败（${fullPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (content === undefined) continue

        let metadata: Record<string, unknown>
        try { metadata = skillMetadata(content) }
        catch (error) {
          diagnostics.push(`解析 Skill frontmatter 失败（${fullPath}）：${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const fallbackName = entry.name === 'SKILL.md' ? basename(directory) : entry.name.slice(0, -3)
        const name = typeof metadata.name === 'string' && metadata.name.trim() ? metadata.name.trim() : fallbackName
        const doc = addSource(fullPath, content, content, 'skill', `${name} · Skill Markdown`, 'markdown', 'skill')
        resources.skill.push({
          id: doc.key,
          name,
          description: typeof metadata.description === 'string' && metadata.description.trim() ? metadata.description.trim() : '本地发现的 Skill 文件',
          scope: rootInfo.label,
          path: fullPath,
          key: doc.key,
          layer: 'skill',
          canonicalSourceId: actual,
          readOnly: true,
          readOnlyReason: AGY_READ_ONLY_REASON,
        })
      }
    }

    for (const rootInfo of skillRoots) {
      await scanSkillDir(rootInfo.dir, rootInfo.dir, rootInfo, 0)
    }
  }

  return {
    sources,
    files,
    resources,
    hooks,
    diagnostics,
    readOnly: true,
    readOnlyReason: AGY_READ_ONLY_REASON,
  }
}

export const agyCategoryOrder = agyCategories
