// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parse } from '@babel/parser'
import { tokenize, tokenTypes } from 'css-tree/tokenizer'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function cssComments(source, offset = 0) {
  const comments = []
  tokenize(source, (type, start, end) => {
    if (type === tokenTypes.Comment) comments.push({
      start: offset + start, end: offset + end, value: source.slice(start + 2, end - 2),
    })
  })
  return comments
}

function embeddedStyles(node, source, comments) {
  if (!node || typeof node !== 'object') return
  const template = node.type === 'VariableDeclarator' && /(?:styles?|css)$/i.test(node.id.name) ? node.init
    : node.type === 'AssignmentExpression' && node.left.object?.name === 'style' && node.left.property?.name === 'textContent' ? node.right
    : undefined
  if (template?.type === 'TemplateLiteral') {
    for (const part of template.quasis) comments.push(...cssComments(source.slice(part.start, part.end), part.start))
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) embeddedStyles(item, source, comments)
    } else if (child?.type) embeddedStyles(child, source, comments)
  }
}

export function sourceComments(path, source) {
  if (path.endsWith('.css')) return cssComments(source)
  const plugins = []
  if (/\.[cm]?tsx?$/.test(path)) plugins.push(['typescript', { dts: /\.d\.[cm]?ts$/.test(path) }])
  if (path.endsWith('x')) plugins.push('jsx')
  const { program, comments } = parse(source, { sourceType: 'unambiguous', plugins, attachComment: false })
  if (source.includes('/*')) embeddedStyles(program, source, comments)
  return comments
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const path of JSON.parse(readFileSync(0, 'utf8'))) {
    const source = readFileSync(path, 'utf8')
    for (const comment of sourceComments(path, source)) {
      const line = comment.loc?.start.line ?? source.slice(0, comment.start).split('\n').length
      console.log(JSON.stringify([path, line, comment.value.trim()]))
    }
  }
}
