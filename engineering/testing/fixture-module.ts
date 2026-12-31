// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import ts from 'typescript'

export async function importFixtureModule(url: string): Promise<any> {
  const parsed = new URL(url)
  let source: string
  if (parsed.protocol === 'file:') source = await readFile(parsed, 'utf8')
  else if (url.startsWith('data:text/javascript;base64,')) source = Buffer.from(url.slice('data:text/javascript;base64,'.length), 'base64').toString('utf8')
  else throw new Error('fixture module must be a local file or base64 JavaScript')
  const tree = ts.createSourceFile('fixture.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const walk = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) && node.moduleSpecifier
      || ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(tree) === 'require')) {
      const module = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : (node as ts.CallExpression).arguments[0]
      if (!module || !ts.isStringLiteral(module) || !module.text.startsWith('node:') || /^node:(assert|test)(\/|$)/.test(module.text)) throw new Error('generated fixture module may only import non-assertion Node builtins')
    }
    ts.forEachChild(node, walk)
  }
  walk(tree)
  return import(url)
}
