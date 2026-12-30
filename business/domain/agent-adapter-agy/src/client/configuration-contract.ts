// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load as loadYaml } from 'js-yaml'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import {
  AGY_AGENT_UNAVAILABLE_REASON,
  AGY_READ_ONLY_REASON,
  agyCategories,
  type AgyCategory,
  type AgyConfiguration,
  type AgyConfigurationDocument,
  type AgyFileSummary,
  type AgyHookEntry,
  type AgyResourceItem,
} from '../contract.js'

export {
  AGY_AGENT_UNAVAILABLE_REASON,
  AGY_READ_ONLY_REASON,
  agyCategories,
  type AgyCategory,
  type AgyConfiguration,
  type AgyConfigurationDocument,
  type AgyFileSummary,
  type AgyHookEntry,
  type AgyResourceItem,
}

const SENSITIVE_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE)/i
const NON_SECRET_AUTH_KEYS = new Set(['selectedAuthType', 'authType', 'selectedType'])

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]'

export const isSensitiveKey = (key: string): boolean =>
  !NON_SECRET_AUTH_KEYS.has(key) && SENSITIVE_KEY_PATTERN.test(key)

function redactSensitiveValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => redactSensitiveValue(item))
  if (object(value)) return redactSensitiveRecord(value)
  return value
}

export function redactSensitiveRecord(record: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (isSensitiveKey(key) && typeof value === 'string') {
      redacted[key] = REDACTED_SECRET_PLACEHOLDER
    } else {
      redacted[key] = redactSensitiveValue(value)
    }
  }
  return redacted
}

export function parseAgyJsonObject(content: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    throw new Error(`Antigravity CLI ${label} 格式无效：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!object(parsed)) throw new Error(`Antigravity CLI ${label} 顶层必须是 JSON 对象`)
  return parsed
}

export function extractAgyModel(settings: Record<string, unknown>): { model?: string; selectedAuthType?: string } {
  let model: string | undefined
  if (typeof settings.model === 'string' && settings.model.trim()) {
    model = settings.model.trim()
  } else if (object(settings.model) && typeof settings.model.name === 'string' && settings.model.name.trim()) {
    model = settings.model.name.trim()
  } else if (typeof settings.defaultModel === 'string' && settings.defaultModel.trim()) {
    model = settings.defaultModel.trim()
  }
  let selectedAuthType: string | undefined
  if (typeof settings.selectedAuthType === 'string' && settings.selectedAuthType.trim()) {
    selectedAuthType = settings.selectedAuthType.trim()
  } else if (object(settings.security) && object(settings.security.auth) && typeof settings.security.auth.selectedType === 'string' && settings.security.auth.selectedType.trim()) {
    selectedAuthType = settings.security.auth.selectedType.trim()
  }
  return {
    ...(model ? { model } : {}),
    ...(selectedAuthType ? { selectedAuthType } : {}),
  }
}

export interface AgySettingsDefaults {
  model: string
  selectedAuthType?: string
  configRevision: string
}

export function skillMetadata(content: string): Record<string, unknown> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  const data = match ? loadYaml(match[1]!) : {}
  if (!object(data)) throw new Error('Skill YAML frontmatter 必须是对象')
  for (const key of ['name', 'description']) {
    if (data[key] !== undefined && typeof data[key] !== 'string') throw new Error(`Skill ${key} 必须是字符串`)
  }
  return data
}

export function extractAgyHooks(
  rawHooksContainer: Record<string, unknown>,
  sourcePath: string,
  scopeLabel: string,
): AgyHookEntry[] {
  const hooksRecord = object(rawHooksContainer.hooks) ? rawHooksContainer.hooks : rawHooksContainer
  const entries: AgyHookEntry[] = []
  for (const [eventName, groups] of Object.entries(hooksRecord)) {
    if (!Array.isArray(groups)) continue
    groups.forEach((groupItem, groupIdx) => {
      if (!object(groupItem)) return
      const matcher = typeof groupItem.matcher === 'string' && groupItem.matcher.trim() ? groupItem.matcher.trim() : undefined
      const handlers = Array.isArray(groupItem.hooks) ? groupItem.hooks : [groupItem]
      handlers.forEach((handler, handlerIdx) => {
        if (!object(handler)) return
        const command = typeof handler.command === 'string'
          ? handler.command
          : typeof handler.action === 'string'
            ? handler.action
            : typeof handler.type === 'string'
              ? handler.type
              : JSON.stringify(handler)
        const name = typeof handler.name === 'string' && handler.name.trim()
          ? handler.name.trim()
          : matcher
            ? `${eventName} (${matcher})`
            : eventName
        entries.push({
          id: `${sourcePath}#${eventName}#${groupIdx}#${handlerIdx}`,
          name,
          event: eventName,
          action: command,
          ...(matcher ? { matcher } : {}),
          source: sourcePath,
          state: handler.enabled === false ? 'disabled' : 'configured',
          details: {
            scope: scopeLabel,
            event: eventName,
            ...(matcher ? { matcher } : {}),
            ...(typeof handler.type === 'string' ? { type: handler.type } : {}),
            ...(typeof handler.description === 'string' ? { description: handler.description } : {}),
            source: sourcePath,
          },
        })
      })
    })
  }
  return entries
}
