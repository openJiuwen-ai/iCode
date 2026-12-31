// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })
const parse = text => {
  const file = ts.createSourceFile('version-reader.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  if (file.parseDiagnostics.length) throw new Error('Invalid release version reader syntax')
  return file
}
const print = node => {
  const file = parse(printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()))
  const tokens = []
  const visit = node => {
    const children = node.getChildren(file)
    if (children.length) children.forEach(visit)
    else tokens.push([node.kind, ts.isStringLiteral(node) ? node.text : node.getText(file)])
  }
  visit(file)
  const closing = new Set([ts.SyntaxKind.CloseBraceToken, ts.SyntaxKind.CloseBracketToken, ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.GreaterThanToken])
  return JSON.stringify(tokens.filter(([kind], index) => kind !== ts.SyntaxKind.CommaToken || !closing.has(tokens[index + 1]?.[0])))
}

export function referencedVersionKeys(text) {
  const file = parse(text), versions = []
  const visit = node => {
    if (ts.isStringLiteral(node) && /(?:^|\/)versions\.json$/.test(node.text)) versions.push(node)
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (!versions.length) return undefined
  if (versions.length !== 1) return null
  let reader = versions[0].parent
  while (reader && !ts.isFunctionDeclaration(reader)) reader = reader.parent
  if (!reader?.body || !reader.name) return null
  const skills = []
  const skillPaths = node => {
    if (ts.isStringLiteral(node) && /\/\.agents\/skills\/[a-z0-9-]+\/SKILL\.md$/.test(node.text)) skills.push(node.text)
    ts.forEachChild(node, skillPaths)
  }
  skillPaths(reader.body)
  if (skills.length !== 1) return null
  const skill = skills[0].split('/').at(-2)
  const prelude = [
    'const declared = JSON.parse(await readFile(new URL(' + JSON.stringify(versions[0].text) + ", import.meta.url), 'utf8')) as { components: Record<string, string> };",
    'const selected = process.env.ICODE_BUILTIN_SKILL_VERSIONS ? JSON.parse(process.env.ICODE_BUILTIN_SKILL_VERSIONS) as Record<string, string> : declared.components;',
  ]
  const reference = "return builtinSkillReference(name, selected[`skill-${name}`]!, createHash('sha256').update(text).digest('hex'));"
  const privateBody = [...prelude,
    'const text = await readFile(new URL(' + JSON.stringify(skills[0]) + ", import.meta.url), 'utf8');", reference]
  const guardedBody = [...prelude,
    'const inputs: Record<string, URL> = {' + JSON.stringify(skill) + ': new URL(' + JSON.stringify(skills[0]) + ', import.meta.url)};',
    "if (!inputs[name]) throw new Error('unknown collaboration Skill reference');",
    "const text = await readFile(inputs[name], 'utf8');", reference]
  const body = statements => print(parse('async function reader(name: string) {' + statements.join('\n') + '}').statements[0].body)
  const guarded = print(reader.body) === body(guardedBody)
  if (!guarded && (print(reader.body) !== body(privateBody) || reader.modifiers?.some(node => node.kind === ts.SyntaxKind.ExportKeyword))) return null
  let literalCalls = true
  const consumers = node => {
    if (node === reader) return
    if (ts.isIdentifier(node) && node.text === reader.name.text) {
      const call = node.parent
      if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 1
        || !ts.isStringLiteral(call.arguments[0]) || call.arguments[0].text !== skill) literalCalls = false
    }
    ts.forEachChild(node, consumers)
  }
  if (!guarded) consumers(file)
  return literalCalls ? ['skill-' + skill] : null
}

function runtimePackageName(specifier) {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:') || specifier.startsWith('#')) {
    return null
  }
  const parts = specifier.split('/')
  if (specifier.startsWith('@')) return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null
  return parts[0] || null
}

function literalSpecifier(node) {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function runtimeBareImports(filePath, text) {
  const file = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false, scriptKindFor(filePath))
  const found = new Set()
  const record = specifier => {
    const pkg = runtimePackageName(specifier)
    if (pkg) found.add(pkg)
  }
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      let typeOnly = false
      if (clause) {
        if (clause.isTypeOnly) typeOnly = true
        else if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(el => el.isTypeOnly)) {
          typeOnly = true
        }
      }
      if (!typeOnly) record(literalSpecifier(node.moduleSpecifier))
      return
    }
    if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier) {
        const typeOnlyNamed = Boolean(node.exportClause && ts.isNamedExports(node.exportClause)
          && node.exportClause.elements.length > 0 && node.exportClause.elements.every(el => el.isTypeOnly))
        if (!typeOnlyNamed) record(literalSpecifier(node.moduleSpecifier))
      }
      return
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
        record(literalSpecifier(node.moduleReference.expression))
      }
      return
    }
    if (ts.isImportTypeNode(node)) return
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = node.expression
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require'
      const isRequireResolve = ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression) && callee.expression.text === 'require' && callee.name.text === 'resolve'
      if (isDynamicImport || isRequire || isRequireResolve) record(literalSpecifier(node.arguments[0]))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...found].sort()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === '--version-keys') {
    const readers = JSON.parse(process.argv[4]).map(path => referencedVersionKeys(readFileSync(resolve(process.argv[3], path), 'utf8')))
      .filter(keys => keys !== undefined)
    console.log(JSON.stringify(readers.length && readers.every(keys => keys !== null) ? [...new Set(readers.flat())].sort() : null))
  } else if (process.argv[2] === '--bare-imports') {
    const sourceRoot = process.argv[3]
    const rawList = process.argv[4] ?? readFileSync(0, 'utf8')
    const paths = JSON.parse(rawList)
    const result = {}
    for (const path of paths) result[path] = runtimeBareImports(path, readFileSync(resolve(sourceRoot, path), 'utf8'))
    console.log(JSON.stringify(result))
  } else {
    throw new Error('usage: node engineering/release/dispatcher-input.mjs (--version-keys SOURCE_ROOT READERS_JSON | --bare-imports SOURCE_ROOT [PATHS_JSON])')
  }
}
