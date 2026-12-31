// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { basename } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { RootContent } from 'mdast'
import { createStreamingSecretScanner, scanTextForSecrets, type SecretFinding } from '../security/secret-scanner.js'
import { skillFrontmatter } from './skill-frontmatter.js'
export { skillFrontmatter } from './skill-frontmatter.js'
import { skillPathV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'

export const skillPrimaryMaximumBytes = 256 * 1024
export type SkillCredentialRisk = SecretFinding & { path: string }
export type SkillNotice = {
  code: 'missing-reference' | 'broken-link' | 'outside-reference' | 'invalid-reference'
  path: string
}

export const skillNoticeText = {
  'broken-link': '附件链接已失效',
  'missing-reference': '正文引用的文件不存在',
  'outside-reference': '正文引用了目录外的文件',
  'invalid-reference': '正文中的文件引用无效',
}

function scanBytesForSecrets(bytes: Uint8Array): SecretFinding | undefined {
  const scanner = createStreamingSecretScanner()
  const chunkSize = 64 * 1024
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const finding = scanner.push(bytes.subarray(offset, offset + chunkSize))
    if (finding) return finding
  }
  return scanner.finish()
}

export function skillCredentialRisk(path: string, content: Uint8Array | string): SkillCredentialRisk | undefined {
  const result = typeof content === 'string' ? scanTextForSecrets(content) : scanBytesForSecrets(content)
  if (result) return { path, ruleId: result.ruleId, label: result.label }
}

const markdown = unified().use(remarkParse)

function markdownLinks(body: string) {
  const definitions = new Map<string, string>()
  const references = new Set<string>(), urls = new Set<string>()
  const pending: RootContent[] = [...markdown.parse(body).children]
  while (pending.length) {
    const node = pending.pop()!
    if ('children' in node) pending.push(...node.children)
    if (node.type === 'link' || node.type === 'image') urls.add(node.url)
    if (node.type === 'definition') definitions.set(node.identifier, node.url)
    if (node.type === 'linkReference' || node.type === 'imageReference') references.add(node.identifier)
  }
  for (const reference of references) {
    const url = definitions.get(reference)
    if (url) urls.add(url)
  }
  return urls
}

function localReference(url: string) {
  const raw = url.split(/[?#]/, 1)[0]
  if (!raw) return
  if (/^(?:https?:\/\/|mailto:)/i.test(raw)) return
  if (/^(?:[a-z][a-z\d+.-]*:|[\\/]|~[\\/])/i.test(raw)) return 'outside-reference'
  const parts: string[] = []
  for (const rawPart of raw.split('/')) {
    let part
    try { part = decodeURIComponent(rawPart) } catch (error) {
      if (error instanceof URIError) return 'invalid-reference'
      throw error
    }
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.pop()) return 'outside-reference'
    } else {
      if (part.includes('/') || part.includes('\\')) return 'invalid-reference'
      parts.push(part)
    }
  }
  if (!parts.length) return
  const path = parts.join('/')
  return skillPathV2(path) ? { path } : 'invalid-reference'
}

export function skillDocumentReferences(body: string) {
  const paths = new Set<string>()
  const warnings = new Set<'outside-reference' | 'invalid-reference'>()
  for (const url of markdownLinks(body)) {
    const reference = localReference(url)
    if (typeof reference === 'string') warnings.add(reference)
    else if (reference) paths.add(reference.path)
  }
  return {
    paths: [...paths],
    notices: [...warnings].map(code => ({ code, path: 'SKILL.md' } satisfies SkillNotice)),
  }
}

export class SkillDocumentError extends Error {
  constructor(readonly issues: string[]) {
    super(issues.join('\n'))
  }
}

export function inspectSkillDocument(bytes: Buffer, realRoot: string, managedName?: string) {
  if (bytes.length > skillPrimaryMaximumBytes) throw new SkillDocumentError(['SKILL.md 超过 256 KiB，请缩小主文件后重试'])
  if (!isUtf8(bytes) || bytes.includes(0)) throw new SkillDocumentError(['请将 SKILL.md 保存为 UTF-8 文本'])
  const document = skillFrontmatter(bytes.toString('utf8'))
  if (document.error) throw new SkillDocumentError(['请在 SKILL.md 开头提供有效的 YAML 元数据'])
  const { name, description, extra, body } = document
  const issues: string[] = []
  if (!name || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    issues.push('SKILL.md 的 name 应为 1 至 64 个小写字母或数字，可用单个连字符连接')
  } else if (managedName !== undefined && name !== managedName) {
    issues.push('SKILL.md 中的名称与本机资源卡不一致，请先核对主文件')
  } else if (managedName === undefined && name !== basename(realRoot)) {
    const location = basename(realRoot)
    const sensitive = skillCredentialRisk('SKILL.md', name + '\n' + location)
    issues.push(sensitive ? 'SKILL.md 中的名称与所在文件夹不一致，请修改后重试'
      : 'SKILL.md 中的名称 ' + name + ' 与所在文件夹 ' + location + ' 不一致，请修改后重试')
  }
  if ((managedName === undefined || description !== undefined) && (!description?.trim() || [...description].length > 1024)) issues.push('SKILL.md 的 description 不能为空或超过 1024 个字符')
  const { compatibility, metadata } = extra
  if (compatibility !== undefined && (typeof compatibility !== 'string' || !compatibility.trim() || [...compatibility].length > 500)) {
    issues.push('SKILL.md 的 compatibility 应为 1 至 500 个字符')
  }
  if (metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
    || Object.getPrototypeOf(metadata) !== Object.prototype || Object.values(metadata).some(item => typeof item !== 'string'))) {
    issues.push('SKILL.md 的 metadata 应为字符串键值映射')
  }
  if (!body.trim()) issues.push('SKILL.md 缺少正文，请补充使用说明后重试')
  if (issues.length || !name) throw new SkillDocumentError(issues)
  const references = skillDocumentReferences(body)
  const risks = new Map<string, SkillCredentialRisk>()
  function mayDisplay(text: string) {
    const risk = skillCredentialRisk('SKILL.md', text)
    if (risk) risks.set(risk.ruleId, risk)
    return !risk
  }
  const visible = description && mayDisplay(description)
  references.paths = references.paths.filter(mayDisplay)
  return { name, ...(visible ? { description } : {}), references, risks: [...risks.values()] }
}
