// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import type { SkillMarketPackage } from '../contract.js'
import { unzipEntries } from './zip.js'

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0

export function mapSkillPackage(detail: Record<string, unknown>, artifact: Buffer): SkillMarketPackage {
  if (!text(detail.name)) throw new Error('市场详情缺少名称')
  const version = [detail.version, detail.latestVersion].find(text)
  if (!version) throw new Error('市场详情缺少版本')
  const entries = unzipEntries(artifact)
  for (const entry of entries) {
    if (entry.path.startsWith('/') || entry.path.split('/').includes('..')) throw new Error('该条目制品包含非法路径，暂不支持订阅')
  }
  let mapped = entries
  if (!entries.some(entry => entry.path === 'SKILL.md')) {
    const roots = [...new Set(entries.map(entry => entry.path.split('/')[0]))]
    const prefix = roots.length === 1 && entries.some(entry => entry.path === `${roots[0]}/SKILL.md`) ? `${roots[0]}/` : undefined
    if (!prefix) throw new Error(roots.length > 1 ? '该条目制品含多个顶层目录且缺少根级 SKILL.md，暂不支持订阅' : '该条目制品缺少根级 SKILL.md，暂不支持订阅')
    mapped = entries.map(entry => ({ ...entry, path: entry.path.slice(prefix.length) }))
  }
  const skillMd = mapped.find(entry => entry.path === 'SKILL.md')
  if (!skillMd) throw new Error('该条目制品缺少根级 SKILL.md，暂不支持订阅')
  const content = skillMd.content.toString('utf8')
  const metadata = skillFrontmatter(content)
  if (metadata.error || !metadata.name) throw new Error(`该条目 SKILL.md 元数据无效：${metadata.error ?? '缺少 name'}`)
  const files = mapped.map(entry => ({ path: entry.path, content: entry.content.toString('base64'), sha256: createHash('sha256').update(entry.content).digest('hex') }))
  const bundle: ResourcePackage = {
    definition: {
      category: 'skill',
      name: metadata.name,
      ...(text(detail.description) ? { description: detail.description } : text(detail.latestDescription) ? { description: detail.latestDescription } : {}),
      toolType: null,
      payload: { kind: 'skill', directory: 'bundle:/', content },
    },
    files,
    dependencies: [],
  }
  return { bundle, version }
}

export function embeddedSkillArtifact(detail: Record<string, unknown>): { kind: 'body'; bytes: Buffer } | { kind: 'url'; url: string } | undefined {
  const content = detail.configContent
  const source = content && typeof content === 'object' && !Array.isArray(content) ? { ...detail, ...(content as Record<string, unknown>) } : detail
  if (typeof source.artifactBody === 'string' && source.artifactBody.length > 0) {
    const bytes = Buffer.from(source.artifactBody, 'base64')
    if (bytes.toString('base64') !== source.artifactBody || bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) throw new Error('市场条目 artifactBody 不是有效的 zip 数据')
    return { kind: 'body', bytes }
  }
  const url = [source.downloadUrl, source.archive_url].find((value): value is string => typeof value === 'string' && value.length > 0)
  if (url) return { kind: 'url', url }
  return undefined
}
