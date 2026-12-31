// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { posix } from 'node:path'
import ts from 'typescript'
import { inspectSdkExports, matchWildcard } from '../../packages/plugin-sdk/scripts/sdk-exports.js'
import policy from './sdk-node-policy.json' with { type: 'json' }
import { restrictedSdkTarget, sourceReferences } from './source-boundaries.js'

const sdk = 'packages/plugin-sdk/'
const scannerEntries = new Map([
  ...policy.aggregateImports.map(name => [name, policy.aggregateFile] as const),
  [policy.scannerImport, policy.scannerFile] as const,
])
const scannerFiles = new Set(scannerEntries.values())

type Paths = Record<string, string[]>

function pathCandidates(rules: Paths, files: readonly string[]) {
  const names = new Set(scannerEntries.keys())
  const probes = new Set<string>()
  for (const [pattern, targets] of Object.entries(rules)) {
    if (!pattern.includes('*')) {
      names.add(pattern)
      continue
    }
    for (const target of targets) {
      const path = posix.normalize(target)
      for (const file of files) {
        const part = matchWildcard(path, path.endsWith('.js') ? file.replace(/\.tsx?$/, '.js') : file)
        if (part === undefined) continue
        const name = pattern.replace('*', () => part)
        if (part) names.add(name)
        else if (!name.endsWith('/')) probes.add(name)
      }
    }
  }
  return { names, probes }
}

function publicPaths(sources: ReadonlyMap<string, string>, paths: Paths, errors: string[]) {
  const manifest = sources.get(sdk + 'package.json')
  if (!manifest) throw new Error(`缺少 ${sdk}package.json，无法核对 SDK 导出。`)
  const pkg: { name: string; exports: unknown } = JSON.parse(manifest)
  const entries = new Map<string, Set<string>>()
  const files = [...sources.keys()]
  const plan = inspectSdkExports(pkg.exports, files.filter(file => file.startsWith(sdk + 'src/')).map(file => './' + file.slice(sdk.length)))
  errors.push(...plan.errors)
  const published = new Map<string, string>()
  const index = (config: string, names: Set<string>, probes: Set<string>, packageExports?: Record<string, string>) => {
    const consumer = packageExports ? '/' + sdk + 'src/index.ts' : '/consumer.ts'
    const options: ts.CompilerOptions = {
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      ...(!packageExports && { paths, baseUrl: '/' }),
    }
    const json = JSON.stringify({ name: pkg.name, exports: packageExports })
    const host: ts.ModuleResolutionHost = {
      fileExists: file => sources.has(file.slice(1)),
      readFile: file => file === '/' + sdk + 'package.json' ? json : sources.get(file.slice(1)),
    }
    for (const name of new Set([...names, ...probes])) {
      const resolution = ts.resolveModuleName(name, consumer, options, host, undefined, undefined, ts.ModuleKind.ESNext)
      const file = resolution.resolvedModule?.resolvedFileName.slice(1)
      if (!file) {
        if (names.has(name) && (packageExports || scannerEntries.has(name) || name.startsWith(pkg.name + '/'))) {
          errors.push(`${config}: 无法解析 ${name}，请检查 SDK 导出映射。`)
        }
        continue
      }
      if (packageExports) published.set(name, file)
      else if (published.has(name) && published.get(name) !== file) {
        errors.push(`${config}: ${name} -> ${file} 与 package.json exports 指向的 ${published.get(name)} 不一致。`)
      }
      if (scannerEntries.get(name) !== file && (scannerEntries.has(name) || scannerFiles.has(file) || file === policy.scannerImplementation)) {
        errors.push(`${config}: ${name} -> ${file} 改变了受限入口，请核对 SDK 的 Node 导出。`)
      }
      const aliases = entries.get(file) ?? new Set<string>()
      aliases.add(name)
      entries.set(file, aliases)
    }
  }
  const specifier = (key: string) => pkg.name + key.slice(1)
  const names = new Set([...scannerEntries.keys(), ...[...plan.names].map(specifier)])
  const probes = new Set([...plan.probes].map(specifier))
  index('package.json exports.default', names, probes, plan.runtime)
  if (plan.errors.length) index('package.json exports.types', names, probes, plan.types)
  const aliases = pathCandidates(paths, files)
  for (const name of published.keys()) {
    if (Object.keys(paths).some(key => key === name || matchWildcard(key, name) !== undefined)) aliases.probes.add(name)
  }
  index('tsconfig.json paths', aliases.names, aliases.probes)
  return entries
}

function sdkProgram(sources: ReadonlyMap<string, string>, paths: Paths, roots: string[]) {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths, baseUrl: '/', noLib: true, types: [], jsx: ts.JsxEmit.ReactJSX, noEmit: true,
  }
  const host = ts.createCompilerHost(options)
  host.getCurrentDirectory = () => '/'
  host.directoryExists = () => true
  host.realpath = file => file
  host.fileExists = file => sources.has(file.slice(1))
  host.readFile = file => sources.get(file.slice(1))
  return ts.createProgram(roots.map(name => '/' + name), options, host)
}

export function sdkNodeExportViolations(sources: ReadonlyMap<string, string>, sdkSources: ReadonlyMap<string, string>, paths: Paths): string[] {
  const errors: string[] = []
  const files = new Map([...sources, ...sdkSources])
  const entries = publicPaths(files, paths, errors)
  const sdkFiles = [...sdkSources.keys()].filter(file => file.startsWith(sdk + 'src/'))
  const program = sdkProgram(files, paths, [...new Set([...sdkFiles, ...entries.keys(), policy.scannerImplementation])])
  const checker = program.getTypeChecker()
  const scanner = program.getSourceFile('/' + policy.scannerImplementation)
  const scannerModule = scanner && checker.getSymbolAtLocation(scanner)
  if (!scannerModule) return [...errors, `${policy.scannerImplementation}: 无法读取扫描器声明。`]
  const originals = new Map(checker.getExportsOfModule(scannerModule).map(symbol => [symbol.name, symbol]))
  for (const name of [...policy.scannerValues, ...policy.scannerTypes]) {
    const symbol = originals.get(name)
    if (!symbol || policy.scannerValues.includes(name) !== Boolean(symbol.flags & ts.SymbolFlags.Value)) {
      errors.push(`${policy.scannerImplementation}: 请保留 ${name} 的原始导出及其类型或值类别。`)
    }
  }
  for (const file of sdkFiles) {
    for (const { specifier, reexport } of sourceReferences(file, sdkSources.get(file)!)) {
      const target = restrictedSdkTarget(file, specifier)
      if (scannerFiles.has(file) && reexport && target === policy.scannerImplementation) continue
      if (file === policy.scannerFile || target || entries.get(policy.scannerImplementation)?.has(specifier)) {
        errors.push(`${file}: ${specifier} 直接依赖受限模块。${policy.scannerMessage}`)
      }
    }
  }

  const originalSymbol = (symbol: ts.Symbol) => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  function checkExports(module: ts.Symbol, file: string, names: Set<string>, visited: Set<ts.Symbol>, prefix = '') {
    if (visited.has(module)) return
    visited.add(module)
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = originalSymbol(exported)
      if (file === policy.scannerFile && !prefix && originals.get(exported.name) !== symbol) {
        errors.push(`${file}: 专用入口额外导出了 ${exported.name}，仅允许原样转出扫描器。`)
      } else if (originals.get(symbol.name) === symbol && (prefix || exported.name !== symbol.name || !scannerFiles.has(file))) {
        errors.push(`${file}: ${[...names].join(', ')} 额外导出了 ${prefix}${exported.name}，请移除扫描器转出。`)
      }
      if (symbol.flags & ts.SymbolFlags.Module) checkExports(symbol, file, names, visited, prefix + exported.name + '.')
    }
  }

  for (const [file, names] of entries) {
    const source = program.getSourceFile('/' + file)
    const module = source && checker.getSymbolAtLocation(source)
    if (!source || !module) {
      errors.push(`${file}: 无法解析 SDK 入口 ${[...names].join(', ')}。`)
      continue
    }
    const reexports = source.statements.filter(ts.isExportDeclaration)
    for (const node of reexports) {
      const target = node.moduleSpecifier
      if (target && ts.isStringLiteralLike(target) && target.text.startsWith('.') && !checker.getSymbolAtLocation(target)) {
        errors.push(`${file}: 无法解析转出目标 ${target.text}，请核对 SDK 导出。`)
      }
    }
    if (scannerFiles.has(file)) {
      const exports = new Map(checker.getExportsOfModule(module).map(item => [item.name, item]))
      const direct = reexports.filter(node =>
        node.moduleSpecifier && checker.getSymbolAtLocation(node.moduleSpecifier) === scannerModule)
      if (file === policy.scannerFile && source.statements.some(node => !ts.isEmptyStatement(node) && !(ts.isExportDeclaration(node) && direct.includes(node)))) {
        errors.push(`${file}: 专用入口只能直接转出 ${policy.scannerImplementation} 的声明。`)
      }
      for (const original of originals.values()) {
        const value = Boolean(original.flags & ts.SymbolFlags.Value)
        const symbol = exports.get(original.name)
        const exposed = symbol && originalSymbol(symbol) === original && direct.some(node => {
          if (!node.exportClause) return symbol === original && (!value || !node.isTypeOnly)
          return ts.isNamedExports(node.exportClause) && node.exportClause.elements.some(item =>
            symbol.declarations?.includes(item) && (!value || !ts.isTypeOnlyExportDeclaration(item)))
        })
        if (!exposed) errors.push(`${file}: 需要保留扫描器${value ? '值' : '类型'}导出 ${original.name}。`)
      }
    }
    checkExports(module, file, names, new Set())
  }
  return errors
}
