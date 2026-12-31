// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { isVerifiedClaudeCodeVersion } from '../shared/verified-version.js'
import {
  claudeCategorySources,
  configurationBinding,
  createClaudeAgentFile,
  deleteClaudeAgentFile,
  saveClaudeDocument,
} from './categories.js'
import { claudeCodeCategories, type ClaudeCodeCategory } from './configuration-contract.js'
import { inspectClaudeRuntime, inspectRegularDirectory } from './runtime.js'

const writeActions = new Set(['configuration.save', 'configuration.create-agent', 'configuration.delete-agent'])

export async function handleClaudeConfiguration(
  command: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const action = String(command.action)
  const expectedKeys = action === 'configuration.list'
    ? ['action']
    : action === 'configuration.read'
      ? ['action', 'binding', 'key']
      : action === 'configuration.save'
        ? ['action', 'binding', 'key', 'content', 'expectedRevision']
        : action === 'configuration.create-agent'
          ? ['action', 'binding', 'name', 'content']
          : action === 'configuration.delete-agent'
            ? ['action', 'binding', 'key', 'expectedRevision']
            : []
  if (command.category !== undefined) {
    if (!(claudeCodeCategories as readonly string[]).includes(String(command.category))) {
      throw new Error('Invalid Claude Code configuration category')
    }
    expectedKeys.push('category')
  }
  if (command.cwd !== undefined) {
    if (typeof command.cwd !== 'string' || !isAbsolute(command.cwd)) {
      throw new Error('Invalid Claude Code working directory')
    }
    expectedKeys.push('cwd')
  }
  if (!expectedKeys.length || Object.keys(command).sort().join(',') !== expectedKeys.sort().join(',')) {
    throw new Error('Invalid Claude Code configuration command')
  }

  const isWrite = writeActions.has(action)
  const initial = await inspectClaudeRuntime(environment)
  if (isWrite) {
    if (!isVerifiedClaudeCodeVersion(initial.version)) {
      throw new Error('Claude Code 原生配置当前为只读：此 CLI 版本尚未完成验证')
    }
    if (await inspectRegularDirectory(initial.configRoot) === 'absent') {
      await mkdir(initial.configRoot, { recursive: true, mode: 0o700 })
    }
  }

  const release = isWrite
    ? await acquireFileLock(join(initial.configRoot, '.teams-configuration.lock'))
    : undefined
  try {
    const runtime = isWrite ? await inspectClaudeRuntime(environment) : initial
    if (
      runtime.configRoot !== initial.configRoot
      || runtime.mcpFile !== initial.mcpFile
      || runtime.entry !== initial.entry
      || runtime.target !== initial.target
      || runtime.launchBinding !== initial.launchBinding
      || runtime.version !== initial.version
    ) {
      throw new Error('Claude Code installation changed during configuration inspection')
    }
    const cwd = typeof command.cwd === 'string' ? command.cwd : undefined
    const binding = configurationBinding(runtime)
    const category = command.category as ClaudeCodeCategory | undefined
    const state = await claudeCategorySources(runtime, category, cwd ? { cwd } : undefined)

    if (action === 'configuration.list') {
      return {
        configuration: {
          binding,
          root: runtime.configRoot,
          mcpFile: runtime.mcpFile,
          version: runtime.version,
          ...(state.readOnly ? { readOnly: true, readOnlyReason: state.readOnlyReason } : {}),
          files: state.files,
          resources: state.resources,
          hooks: state.hooks,
          diagnostics: state.diagnostics,
          ...(category ? { category } : {}),
        },
      }
    }

    if (command.binding !== binding) {
      throw new Error('Claude Code 安装或配置目录已变化，当前草稿已保留')
    }

    const assertUnchanged = async () => {
      const latest = await inspectClaudeRuntime(environment)
      if (configurationBinding(latest) !== binding) {
        throw new Error('Claude Code installation changed before configuration save')
      }
    }

    if (action === 'configuration.create-agent') {
      if (typeof command.name !== 'string' || typeof command.content !== 'string') {
        throw new Error('Invalid Claude Code Agent creation payload')
      }
      return await createClaudeAgentFile(runtime, command.name, command.content, assertUnchanged)
    }

    if (typeof command.key !== 'string' || !/^[a-f0-9]{32}$/.test(command.key)) {
      throw new Error('Invalid Claude Code configuration key')
    }
    const source = state.sources.find(item => item.document.key === command.key)
    if (!source) throw new Error('所选 Claude Code 配置文件已不存在，请重新读取')

    if (action === 'configuration.read') {
      return { document: source.document }
    }

    if (action === 'configuration.delete-agent') {
      if (typeof command.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(command.expectedRevision)) {
        throw new Error('Invalid Claude Code Agent delete payload')
      }
      return await deleteClaudeAgentFile(source, command.expectedRevision, assertUnchanged)
    }

    if (typeof command.content !== 'string' || typeof command.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(command.expectedRevision)) {
      throw new Error('Invalid Claude Code configuration save payload')
    }
    const { content, expectedRevision } = command
    const save = () => saveClaudeDocument(source, content, expectedRevision, assertUnchanged)
    return source.document.path === runtime.mcpFile
      ? await withMcpNativeWrite('claude-code', source.document.path, acquireFileLock, save, content)
      : await save()
  } finally {
    await release?.()
  }
}
