// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkImage } from '../components/document-images.js'
import { maxMarkdownBytes } from '../components/markdown-document.js'
import { MiB } from './content.js'

const code = new Map(Object.entries({
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript', json: 'json',
  yaml: 'yaml', yml: 'yaml', css: 'css', java: 'java', python: 'python', py: 'python', sql: 'sql',
  sh: 'bash', bash: 'bash', xml: 'xml', svg: 'xml', go: 'go', rs: 'rust', c: 'c', cpp: 'cpp',
}))
const plain = new Set(['txt', 'log', 'csv', 'ini', 'conf', 'toml', 'diff', 'patch'])
const images = new Map(Object.entries({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }))

export function identify(name: string, { bytes, meta }: { bytes: Uint8Array<ArrayBuffer>; meta: { contentType: string } }) {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : ''
  const generic = meta.contentType === 'application/octet-stream'
  const image = images.get(ext)
  if (image && (generic || meta.contentType === image)) {
    checkImage(bytes, image)
    return { kind: 'image', mime: image } as const
  }
  if (ext === 'pdf' && (generic || meta.contentType === 'application/pdf') &&
      String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-') return { kind: 'pdf', mime: 'application/pdf' } as const
  const html = ['htm', 'html'].includes(ext) && (generic || meta.contentType === 'text/html')
  const markdown = ['md', 'markdown'].includes(ext) && (generic || ['text/markdown', 'text/plain', 'text/x-markdown'].includes(meta.contentType))
  const language = code.get(ext)
  if (!html && !markdown && (!(plain.has(ext) || language) || !generic && !/^(text\/|application\/(json|javascript|x-yaml|yaml|toml|xml|x-sh)|image\/svg\+xml)/.test(meta.contentType))) {
    throw new Error('此格式暂不支持预览或文件类型不匹配')
  }
  if (bytes.length > (markdown ? maxMarkdownBytes : 5 * MiB)) throw new Error('文件超过在线阅读大小限制')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (text.includes('\0')) throw new Error('文件包含二进制内容')
  return { kind: html ? 'html' : markdown ? 'markdown' : 'text', text, language } as const
}
