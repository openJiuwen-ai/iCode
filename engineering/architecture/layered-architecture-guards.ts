// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile } from 'node:fs/promises'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { authoredRuntimeManifests } from '../release/source-declarations.js'
import sdkNode from './sdk-node-policy.json' with { type: 'json' }
import { isPublicSourceContract, scannerImportGuidance, sourceReferences, stringLiteralValue } from './source-boundaries.js'

export interface LayeredPluginManifest {
  path: string
  area: 'foundation' | 'domain'
  pluginId: string
  raw: unknown
}

export interface ExtensionPointDeclaration {
  point: string
  version: number
}

export interface ExtensionImplementationDeclaration {
  point: string
  version: number
  id?: string
}

export interface RuntimeExtensionsBlock {
  defines?: ExtensionPointDeclaration[]
  implements?: ExtensionImplementationDeclaration[]
}

export interface LayeredManifestOptions {
  allowedDomainClusters?: readonly ReadonlySet<string>[]
}

export const DEFAULT_DOMAIN_CLUSTERS: readonly ReadonlySet<string>[] = [
  new Set(['team-collaboration', 'collaboration-workflow']),
]

const DRIVER_PLUGIN_PATTERN = /^(?:agent-adapter-|hook-writer-|connector-)/
const ALLOWED_FOUNDATION_PLATFORM_HOSTS = new Set([
  'client-core',
  'client-cli',
  'business-host',
])
const FORBIDDEN_SDK_PURE_IMPORTS = new Set([
  'react',
  'react-dom',
  'antd',
  'child_process',
  'node:child_process',
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
])

function isForbiddenPureImport(specifier: string): boolean {
  if (FORBIDDEN_SDK_PURE_IMPORTS.has(specifier)) return true
  if (specifier.startsWith('react/') || specifier.startsWith('react-dom/') || specifier.startsWith('antd/') || specifier.startsWith('@ant-design/')) {
    return true
  }
  return false
}

function parseRuntimeExtensions(raw: unknown): RuntimeExtensionsBlock | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const ext = (raw as { extensions?: unknown }).extensions
  if (!ext || typeof ext !== 'object' || Array.isArray(ext)) return undefined
  const record = ext as Record<string, unknown>
  const defines = Array.isArray(record.defines)
    ? record.defines
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .filter(item => typeof item.point === 'string' && typeof item.version === 'number')
        .map(item => ({ point: item.point as string, version: item.version as number }))
    : undefined
  const impls = Array.isArray(record.implements)
    ? record.implements
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
        .filter(item => typeof item.point === 'string' && typeof item.version === 'number')
        .map(item => ({
          point: item.point as string,
          version: item.version as number,
          ...(typeof item.id === 'string' ? { id: item.id } : {}),
        }))
    : undefined
  return {
    ...(defines ? { defines } : {}),
    ...(impls ? { implements: impls } : {}),
  }
}

function sameCluster(a: string, b: string, clusters: readonly ReadonlySet<string>[]): boolean {
  return clusters.some(cluster => cluster.has(a) && cluster.has(b))
}

export async function collectLayeredPluginManifests(root: string): Promise<LayeredPluginManifest[]> {
  const result: LayeredPluginManifest[] = []
  for (const area of ['foundation', 'domain'] as const) {
    const base = resolve(root, 'business', area)
    let entries
    try {
      entries = await readdir(base, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const manifestPath = `business/${area}/${entry.name}/manifest.json`
      try {
        const raw = JSON.parse(await readFile(resolve(root, manifestPath), 'utf8'))
        result.push({ path: manifestPath, area, pluginId: entry.name, raw })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
  }
  return result
}

export async function collectSdkSources(root: string): Promise<Map<string, string>> {
  const sources = new Map<string, string>()
  const sdkRoot = resolve(root, 'packages/plugin-sdk')
  const visit = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'tests') continue
      const rel = posix.join(prefix, entry.name)
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await visit(full, rel)
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') || entry.name === 'package.json') {
        sources.set(rel, await readFile(full, 'utf8'))
      }
    }
  }
  await visit(sdkRoot, 'packages/plugin-sdk')
  return sources
}

export async function collectInternalPackageSources(root: string): Promise<Map<string, string>> {
  const sources = new Map<string, string>()
  const packagesRoot = resolve(root, 'packages')
  let pkgDirs
  try {
    pkgDirs = await readdir(packagesRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return sources
    throw error
  }
  const visit = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'tests') continue
      const rel = posix.join(prefix, entry.name)
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await visit(full, rel)
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        sources.set(rel, await readFile(full, 'utf8'))
      }
    }
  }
  for (const dir of pkgDirs.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!dir.isDirectory() || !dir.name.startsWith('internal-')) continue
    const srcDir = resolve(packagesRoot, dir.name, 'src')
    try {
      await visit(srcDir, posix.join('packages', dir.name, 'src'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return sources
}

export function foundationAndDomainManifestViolations(
  manifests: readonly LayeredPluginManifest[],
  options: LayeredManifestOptions = {},
): string[] {
  const clusters = options.allowedDomainClusters ?? DEFAULT_DOMAIN_CLUSTERS
  const componentOwners = new Map<string, { area: 'foundation' | 'domain'; pluginId: string; isDriver: boolean }>()
  const parsed = manifests.map(item => {
    const runtimes = authoredRuntimeManifests(item.path, item.raw)
    const implementsFoundationPoint = runtimes.some(runtime => {
      const ext = parseRuntimeExtensions(runtime)
      return (ext?.implements?.length ?? 0) > 0
    })
    const isDriver = DRIVER_PLUGIN_PATTERN.test(item.pluginId) || implementsFoundationPoint
    for (const runtime of runtimes) {
      const componentId = runtime.componentId ?? runtime.id
      if (typeof componentId === 'string') {
        componentOwners.set(componentId, { area: item.area, pluginId: item.pluginId, isDriver })
      }
    }
    return { ...item, runtimes, isDriver }
  })

  const violations: string[] = []
  for (const plugin of parsed) {
    for (const runtime of plugin.runtimes) {
      const declarer = runtime.componentId ?? runtime.id ?? plugin.pluginId
      if (!Array.isArray(runtime.dependencies)) continue
      for (const rawDep of runtime.dependencies) {
        if (!rawDep || typeof rawDep !== 'object' || Array.isArray(rawDep)) continue
        const dep = rawDep as { componentId?: unknown; optional?: unknown }
        if (typeof dep.componentId !== 'string') continue
        const target = componentOwners.get(dep.componentId)
        if (target && target.pluginId === plugin.pluginId) continue

        if (plugin.area === 'foundation') {
          if (DRIVER_PLUGIN_PATTERN.test(dep.componentId)) {
            violations.push(
              `${plugin.path} (${declarer}): foundation plugin must not depend on domain or driver component ${dep.componentId}`,
            )
          } else if (!target) {
            if (!ALLOWED_FOUNDATION_PLATFORM_HOSTS.has(dep.componentId)) {
              violations.push(
                `${plugin.path} (${declarer}): foundation plugin must only depend on foundation or platform host components, not ${dep.componentId}`,
              )
            }
          } else if (target.area !== 'foundation' || target.isDriver) {
            violations.push(
              `${plugin.path} (${declarer}): foundation plugin must not depend on domain or driver component ${dep.componentId} (owned by ${target.area}/${target.pluginId})`,
            )
          }
          continue
        }

        if (!target) continue
        if (plugin.area === 'domain' && target.area === 'domain') {
          if (dep.optional !== true && !sameCluster(plugin.pluginId, target.pluginId, clusters)) {
            violations.push(
              `${plugin.path} (${declarer}): domain plugin must not declare required cross-cluster dependency on ${dep.componentId} (owned by domain/${target.pluginId})`,
            )
          }
        }
      }
    }
  }
  return violations
}

export function extensionSpiManifestViolations(manifests: readonly LayeredPluginManifest[]): string[] {
  const violations: string[] = []
  const definedPoints = new Map<string, { version: number; ownerComponent: string; ownerPlugin: string; area: 'foundation' | 'domain'; path: string }>()
  const implementersByPoint = new Map<string, Array<{ componentId: string; pluginId: string; path: string; version: number }>>()
  const parsed = manifests.map(item => ({ ...item, runtimes: authoredRuntimeManifests(item.path, item.raw) }))

  for (const plugin of parsed) {
    for (const runtime of plugin.runtimes) {
      const componentId = runtime.componentId ?? runtime.id ?? plugin.pluginId
      const ext = parseRuntimeExtensions(runtime)
      if (!ext) continue
      for (const def of ext.defines ?? []) {
        const key = `${def.point}@${def.version}`
        const existing = definedPoints.get(key)
        if (existing && existing.ownerComponent !== componentId) {
          violations.push(
            `${plugin.path} (${componentId}): duplicate extension point definition ${key} (already defined by ${existing.ownerComponent})`,
          )
        } else {
          definedPoints.set(key, {
            version: def.version,
            ownerComponent: componentId,
            ownerPlugin: plugin.pluginId,
            area: plugin.area,
            path: plugin.path,
          })
        }
      }
      for (const impl of ext.implements ?? []) {
        const list = implementersByPoint.get(impl.point) ?? []
        list.push({ componentId, pluginId: plugin.pluginId, path: plugin.path, version: impl.version })
        implementersByPoint.set(impl.point, list)
      }
    }
  }

  const foundationImplementerComponents = new Set<string>()
  for (const [point, impls] of implementersByPoint) {
    for (const impl of impls) {
      const exactKey = `${point}@${impl.version}`
      const def = definedPoints.get(exactKey)
      if (!def) {
        const otherVersions = [...definedPoints.entries()]
          .filter(([key]) => key.startsWith(`${point}@`))
          .map(([, val]) => val.version)
        const detail = otherVersions.length
          ? `version mismatch (defined versions: ${otherVersions.join(', ')})`
          : 'no matching extensions.defines found'
        violations.push(
          `${impl.path} (${impl.componentId}): extensions.implements ${exactKey} has ${detail}`,
        )
      } else if (def.area === 'foundation') {
        foundationImplementerComponents.add(impl.componentId)
      }
    }
  }

  for (const plugin of parsed) {
    for (const runtime of plugin.runtimes) {
      const declarer = runtime.componentId ?? runtime.id ?? plugin.pluginId
      const ext = parseRuntimeExtensions(runtime)
      const ownedPoints = new Set((ext?.defines ?? []).map(def => def.point))
      if (!Array.isArray(runtime.dependencies)) continue
      for (const rawDep of runtime.dependencies) {
        if (!rawDep || typeof rawDep !== 'object' || Array.isArray(rawDep)) continue
        const dep = rawDep as { componentId?: unknown; optional?: unknown }
        if (typeof dep.componentId !== 'string') continue

        for (const ownedPoint of ownedPoints) {
          const impls = implementersByPoint.get(ownedPoint) ?? []
          if (impls.some(impl => impl.componentId === dep.componentId)) {
            violations.push(
              `${plugin.path} (${declarer}): extension point definer for ${ownedPoint} must not list implementer ${dep.componentId} in dependencies`,
            )
          }
        }

        if (foundationImplementerComponents.has(dep.componentId) && dep.optional !== true) {
          violations.push(
            `${plugin.path} (${declarer}): plugin must not declare required dependency on SPI driver ${dep.componentId}`,
          )
        }
      }
    }
  }

  return violations
}

export function pluginSdkImportViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = []
  for (const [file, source] of sources) {
    const match = /^business\/(domain|foundation)\/([^/]+)\//.exec(file)
    if (!match) continue
    const area = match[1]!
    const pluginId = match[2]!
    for (const { specifier } of sourceReferences(file, source)) {
      if (!specifier.startsWith('.')) continue
      const target = posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.[cm]?jsx?$/, '.ts')
      if (target.startsWith('business/shared/')) {
        violations.push(`${file} -> ${target}: retired business/shared import must move to @icode-teams/plugin-sdk or plugin-local source`)
      } else if (target === sdkNode.scannerImplementation) {
        violations.push(`${file} -> ${target}: ${scannerImportGuidance(file)}`)
      } else if (target.startsWith('framework/')) {
        violations.push(`${file} -> ${target}: business plugin must import host/UI contracts via @icode-teams/plugin-sdk/* instead of relative framework/ paths`)
      } else if (area === 'domain' && target.startsWith('business/foundation/')) {
        violations.push(`${file} -> ${target}: domain plugin must import foundation contracts via @icode-teams/plugin-sdk/foundation instead of relative business/foundation/ paths`)
      } else if (area === 'foundation' && target.startsWith('business/foundation/')) {
        const targetPlugin = /^business\/foundation\/([^/]+)\//.exec(target)?.[1]
        if (targetPlugin && targetPlugin !== pluginId && !isPublicSourceContract(target)) {
          violations.push(`${file} -> ${target}: cross-foundation import must consume public contract or @icode-teams/plugin-sdk/foundation`)
        }
      }
    }
  }
  return violations
}

const RETIRED_SDK_BUSINESS_PATTERNS: readonly RegExp[] = [
  /^packages\/plugin-sdk\/src\/foundation\/quality-testing(?:\/|$)/,
  /^packages\/plugin-sdk\/src\/foundation\/workspace-domain-sharing\.ts$/,
  /^packages\/plugin-sdk\/src\/foundation\/(?:codex-rollout|session-sharing|agent-resources|workflow-layout)\.ts$/,
  /^packages\/plugin-sdk\/src\/foundation\/agent-runtime\/(?:chrys-|icode-hooks)/,
  /^packages\/plugin-sdk\/src\/node\/(?:blueprint-yaml|configuration-session|git|sql|icode-session|hook-registration|journal|repository-discovery|call-channel|cli)\.ts$/,
  /^packages\/plugin-sdk\/src\/ui\/(?:session-records\/|workflow\/|status-page\.ts$)/,
]

export function pluginSdkPurityViolations(sdkSources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = []
  const pkgRaw = sdkSources.get('packages/plugin-sdk/package.json')
  if (!pkgRaw) {
    violations.push('packages/plugin-sdk/package.json: @icode-teams/plugin-sdk package is missing')
    return violations
  }
  try {
    const pkg = JSON.parse(pkgRaw) as { name?: string; exports?: Record<string, unknown> }
    if (pkg.name !== '@icode-teams/plugin-sdk') {
      violations.push(`packages/plugin-sdk/package.json: expected name @icode-teams/plugin-sdk, got ${String(pkg.name)}`)
    }
    const exportsObj = pkg.exports ?? {}
    for (const subpath of ['./host', './ui', './foundation']) {
      if (!Object.hasOwn(exportsObj, subpath)) {
        violations.push(`packages/plugin-sdk/package.json: missing required subpath export ${subpath}`)
      }
    }
  } catch (error) {
    violations.push(`packages/plugin-sdk/package.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
  }

  for (const [file, source] of sdkSources) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue
    if (RETIRED_SDK_BUSINESS_PATTERNS.some(pattern => pattern.test(file))) {
      violations.push(`${file}: domain-private or plugin-owned business module must not be placed in @icode-teams/plugin-sdk`)
    }
    const isPureSubpath = file.startsWith('packages/plugin-sdk/src/host/') || file.startsWith('packages/plugin-sdk/src/foundation/')
    for (const { specifier } of sourceReferences(file, source)) {
      if (isPureSubpath && isForbiddenPureImport(specifier)) {
        violations.push(`${file}: pure SDK subpath must not import ${specifier}`)
      }
      if (specifier.startsWith('@icode-teams/internal-')) {
        violations.push(`${file}: @icode-teams/plugin-sdk must not depend on internal domain package ${specifier}`)
      }
      if (specifier.startsWith('.')) {
        const target = posix.normalize(posix.join(posix.dirname(file), specifier))
        if (target.startsWith('business/domain/')) {
          violations.push(`${file} -> ${target}: @icode-teams/plugin-sdk must not import business/domain implementation`)
        }
        if (target.startsWith('packages/internal-')) {
          violations.push(`${file} -> ${target}: @icode-teams/plugin-sdk must not import internal domain package`)
        }
      }
    }
  }
  return violations
}

export function antiReworkSeamViolations(
  sdkSources: ReadonlyMap<string, string>,
  allSources?: ReadonlyMap<string, string>,
): string[] {
  const violations: string[] = []
  const foundationFiles = [...sdkSources.entries()].filter(
    ([file]) => file.startsWith('packages/plugin-sdk/src/foundation/') && /\.[cm]?tsx?$/.test(file),
  )
  if (foundationFiles.length === 0) {
    violations.push('packages/plugin-sdk/src/foundation/: foundation SDK contracts are missing')
    return violations
  }

  const filesToInspect = new Map<string, string>(foundationFiles)
  if (allSources) {
    const queue = foundationFiles.map(([file]) => file)
    const seen = new Set(queue)
    while (queue.length > 0) {
      const file = queue.shift()!
      const source = filesToInspect.get(file)
      if (!source) continue
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
      for (const stmt of sf.statements) {
        if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
        const spec = stmt.moduleSpecifier.text
        if (!spec.startsWith('.')) continue
        const resolved = posix.normalize(posix.join(posix.dirname(file), spec)).replace(/\.js$/, '.ts')
        if (seen.has(resolved)) continue
        const targetSource = sdkSources.get(resolved) ?? allSources.get(resolved)
        if (targetSource !== undefined) {
          seen.add(resolved)
          filesToInspect.set(resolved, targetSource)
          queue.push(resolved)
        }
      }
    }
  }

  let foundWorkInvocation = false
  let workInvocationHasExecutionTarget = false
  let foundWorkspaceContainerCore = false

  for (const [file, source] of filesToInspect) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node)) {
        const name = node.name.text
        if (name === 'WorkInvocationContext' || name === 'WorkInvocation') {
          foundWorkInvocation = true
          for (const member of node.members) {
            if (!ts.isPropertySignature(member) || !member.name) continue
            const propName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : undefined
            if (propName === 'executionTarget') {
              workInvocationHasExecutionTarget = true
              if (!member.questionToken) {
                violations.push(`${file}: ${name}.executionTarget must be optional (defaulting to 'local')`)
              }
            }
            if (propName === 'scope' && member.type) {
              const scopeText = member.type.getText(sf)
              for (const forbidden of ['projectId', 'taskId', 'nodeId']) {
                if (new RegExp(`\\b${forbidden}\\b`).test(scopeText)) {
                  violations.push(`${file}: ${name}.scope must be an opaque payload without hardcoded '${forbidden}'`)
                }
              }
            }
          }
        }
        if (name === 'WorkspaceContainerCore' || name === 'WorkspaceContainerDefinition') {
          foundWorkspaceContainerCore = true
          for (const member of node.members) {
            if (!ts.isPropertySignature(member) || !member.name) continue
            const propName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : undefined
            if (propName === 'repositories' && !member.questionToken) {
              violations.push(`${file}: ${name}.repositories must be optional or separated into a repository extension interface`)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  if (!foundWorkInvocation) {
    violations.push('packages/plugin-sdk/src/foundation/: missing WorkInvocation or WorkInvocationContext contract')
  } else if (!workInvocationHasExecutionTarget) {
    violations.push('packages/plugin-sdk/src/foundation/: WorkInvocation must declare optional executionTarget for future RuntimeProvider SPI')
  }
  if (!foundWorkspaceContainerCore) {
    violations.push('packages/plugin-sdk/src/foundation/: missing WorkspaceContainerCore or WorkspaceContainerDefinition contract separating optional repositories')
  }

  return violations
}

function hasPeerPluginCallForTarget(node: ts.Node, target: string): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(child)) {
      const callee = child.expression
      const isHasPeer =
        (ts.isIdentifier(callee) && callee.text === 'hasPeerPlugin')
        || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'hasPeerPlugin')
      if (isHasPeer && child.arguments.length >= 1) {
        const arg = stringLiteralValue(child.arguments[0])
        if (arg === target) {
          found = true
          return
        }
      }
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function collectsHasPeerGuardNames(root: ts.Node, target: string): Set<string> {
  const names = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (hasPeerPluginCallForTarget(node.initializer, target)) {
        names.add(node.name.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return names
}

function expressionReferencesAny(node: ts.Node, names: ReadonlySet<string>): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (ts.isIdentifier(child) && names.has(child.text)) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function isCallGuardedByHasPeer(callNode: ts.CallExpression, target: string): boolean {
  let fnRoot: ts.Node = callNode
  while (fnRoot.parent && !ts.isSourceFile(fnRoot.parent)) {
    if (ts.isFunctionLike(fnRoot)) break
    fnRoot = fnRoot.parent
  }
  const guardVars = collectsHasPeerGuardNames(fnRoot, target)
  const exprHasGuard = (expr: ts.Node): boolean =>
    hasPeerPluginCallForTarget(expr, target) || (guardVars.size > 0 && expressionReferencesAny(expr, guardVars))

  let current: ts.Node = callNode
  while (current.parent) {
    const parent = current.parent
    if (ts.isIfStatement(parent) && exprHasGuard(parent.expression)) {
      return true
    }
    if (ts.isConditionalExpression(parent) && exprHasGuard(parent.condition)) {
      return true
    }
    if (ts.isBinaryExpression(parent) && (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      if (parent.right === current && exprHasGuard(parent.left)) {
        return true
      }
    }
    if (ts.isBlock(parent)) {
      const idx = parent.statements.indexOf(current as ts.Statement)
      if (idx > 0) {
        for (let i = 0; i < idx; i++) {
          const stmt = parent.statements[i]!
          if (ts.isIfStatement(stmt) && exprHasGuard(stmt.expression)) {
            const thenText = stmt.thenStatement.getText()
            if (/\b(?:return|throw|continue|break)\b/.test(thenText)) {
              return true
            }
          }
        }
      }
    }
    current = parent
  }
  return false
}

function isPeerCallCallee(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) {
    return expr.text === 'callPeer' || expr.text === 'callPlugin' || expr.text === 'peer'
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const name = expr.name.text
    return name === 'callPeer' || name === 'callPlugin' || name === 'peer'
  }
  return false
}

function isMatchingRegionProbeCall(
  node: ts.Node,
  sf: ts.SourceFile,
  targetLiteral: string | undefined,
  targetExprText: string | undefined,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  const method = node.expression.name.text
  if (method !== 'has' && method !== 'observe') return false
  if (!/\bregions\b/.test(node.expression.expression.getText(sf))) return false
  if (node.arguments.length < 1) return false
  const arg0 = node.arguments[0]!
  const argLit = stringLiteralValue(arg0) ?? (ts.isIdentifier(arg0) ? constStrings.get(arg0.text) : undefined)
  if (targetLiteral !== undefined) {
    if (argLit !== undefined) return argLit === targetLiteral
    return targetExprText !== undefined && arg0.getText(sf) === targetExprText
  }
  if (targetExprText !== undefined) {
    if (argLit !== undefined) return false
    return arg0.getText(sf) === targetExprText
  }
  return false
}

function expressionHasRegionProbe(
  node: ts.Node,
  sf: ts.SourceFile,
  targetLiteral: string | undefined,
  targetExprText: string | undefined,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (isMatchingRegionProbeCall(child, sf, targetLiteral, targetExprText, constStrings)) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function collectRegionProbeGuardVars(
  scopeRoot: ts.Node,
  sf: ts.SourceFile,
  targetLiteral: string | undefined,
  targetExprText: string | undefined,
  constStrings: ReadonlyMap<string, string>,
): Set<string> {
  const names = new Set<string>()
  const stateSetters = new Map<string, string>()

  const varInitializers: Array<{ name: string; initializer: ts.Expression }> = []

  const collectDeclarations = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        varInitializers.push({ name: node.name.text, initializer: node.initializer })
        if (expressionHasRegionProbe(node.initializer, sf, targetLiteral, targetExprText, constStrings)) {
          names.add(node.name.text)
        }
      } else if (ts.isArrayBindingPattern(node.name) && node.name.elements.length >= 2) {
        const first = node.name.elements[0]!
        const second = node.name.elements[1]!
        if (
          ts.isBindingElement(first) && ts.isIdentifier(first.name)
          && ts.isBindingElement(second) && ts.isIdentifier(second.name)
        ) {
          stateSetters.set(second.name.text, first.name.text)
          varInitializers.push({ name: first.name.text, initializer: node.initializer })
          if (expressionHasRegionProbe(node.initializer, sf, targetLiteral, targetExprText, constStrings)) {
            names.add(first.name.text)
          }
        }
      }
    }
    ts.forEachChild(node, collectDeclarations)
  }
  collectDeclarations(scopeRoot)

  const collectObserveCallbacks = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'observe'
      && isMatchingRegionProbeCall(node, sf, targetLiteral, targetExprText, constStrings)
      && node.arguments.length >= 2
    ) {
      const cb = node.arguments[1]!
      const visitCb = (child: ts.Node): void => {
        if (ts.isIdentifier(child)) {
          const stateName = stateSetters.get(child.text)
          if (stateName) names.add(stateName)
        } else if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(child.left)) {
          names.add(child.left.text)
        }
        ts.forEachChild(child, visitCb)
      }
      visitCb(cb)
    }
    ts.forEachChild(node, collectObserveCallbacks)
  }
  collectObserveCallbacks(scopeRoot)

  let changed = true
  while (changed && names.size > 0) {
    changed = false
    for (const entry of varInitializers) {
      if (!names.has(entry.name) && expressionReferencesAny(entry.initializer, names)) {
        names.add(entry.name)
        changed = true
      }
    }
  }

  return names
}

function collectRegionFilteredCollections(scopeRoot: ts.Node, sf: ts.SourceFile): Set<string> {
  const collections = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let hasRegionsHas = false
      const scan = (child: ts.Node): void => {
        if (hasRegionsHas) return
        if (
          ts.isCallExpression(child)
          && ts.isPropertyAccessExpression(child.expression)
          && (child.expression.name.text === 'has' || child.expression.name.text === 'observe')
          && /\bregions\b/.test(child.expression.expression.getText(sf))
        ) {
          hasRegionsHas = true
          return
        }
        ts.forEachChild(child, scan)
      }
      scan(node.initializer)
      if (hasRegionsHas) collections.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(scopeRoot)
  return collections
}

function findEnclosingComponentScope(node: ts.Node): ts.Node {
  let scope: ts.Node = node
  let current: ts.Node | undefined = node.parent
  while (current && !ts.isSourceFile(current)) {
    if (ts.isFunctionLike(current)) scope = current
    current = current.parent
  }
  return scope
}

function isRegionMountGuarded(
  callNode: ts.CallExpression,
  sf: ts.SourceFile,
  targetLiteral: string | undefined,
  targetExprText: string | undefined,
  constStrings: ReadonlyMap<string, string>,
): boolean {
  const scopeRoot = findEnclosingComponentScope(callNode)
  const guardVars = collectRegionProbeGuardVars(scopeRoot, sf, targetLiteral, targetExprText, constStrings)
  const filteredCollections = targetLiteral === undefined ? collectRegionFilteredCollections(scopeRoot, sf) : new Set<string>()

  const exprHasGuard = (expr: ts.Node): boolean =>
    expressionHasRegionProbe(expr, sf, targetLiteral, targetExprText, constStrings)
    || (guardVars.size > 0 && expressionReferencesAny(expr, guardVars))

  let current: ts.Node = callNode
  while (current.parent) {
    const parent = current.parent
    if (ts.isIfStatement(parent) && exprHasGuard(parent.expression)) {
      return true
    }
    if (ts.isConditionalExpression(parent) && exprHasGuard(parent.condition)) {
      return true
    }
    if (
      ts.isBinaryExpression(parent)
      && (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      if (parent.right === current && exprHasGuard(parent.left)) {
        return true
      }
    }
    if (
      ts.isCallExpression(parent)
      && ts.isPropertyAccessExpression(parent.expression)
      && parent.expression.name.text === 'observe'
      && isMatchingRegionProbeCall(parent, sf, targetLiteral, targetExprText, constStrings)
    ) {
      return true
    }
    if (filteredCollections.size > 0) {
      if (ts.isForOfStatement(parent) && expressionReferencesAny(parent.expression, filteredCollections)) {
        return true
      }
      if (
        ts.isCallExpression(parent)
        && ts.isPropertyAccessExpression(parent.expression)
        && ['map', 'forEach', 'flatMap'].includes(parent.expression.name.text)
        && expressionReferencesAny(parent.expression.expression, filteredCollections)
      ) {
        return true
      }
    }
    if (ts.isBlock(parent)) {
      const idx = parent.statements.indexOf(current as ts.Statement)
      if (idx > 0) {
        for (let i = 0; i < idx; i++) {
          const stmt = parent.statements[i]!
          if (ts.isIfStatement(stmt) && exprHasGuard(stmt.expression)) {
            const thenText = stmt.thenStatement.getText(sf)
            if (/\b(?:return|throw|continue|break)\b/.test(thenText)) {
              return true
            }
          }
        }
      }
    }
    current = parent
  }
  return false
}

export function optionalDependencyGuardViolations(
  manifests: readonly LayeredPluginManifest[],
  sources: ReadonlyMap<string, string>,
): string[] {
  const violations: string[] = []
  const optionalServiceDepsByPlugin = new Map<string, Set<string>>()
  const ownedRegionTargetsByPlugin = new Map<string, Set<string>>()
  const allRegionOwners = new Map<string, string>()

  for (const manifest of manifests) {
    const runtimes = authoredRuntimeManifests(manifest.path, manifest.raw)
    const rawObj = manifest.raw as {
      client?: { contributions?: Array<{ slot?: string; target?: string }> }
      service?: { dependencies?: Array<{ componentId?: string; optional?: unknown }> }
    }
    if (Array.isArray(rawObj.service?.dependencies)) {
      const optionalSet = new Set<string>()
      for (const dep of rawObj.service.dependencies) {
        if (dep && typeof dep.componentId === 'string' && dep.optional === true) {
          optionalSet.add(dep.componentId)
        }
      }
      if (optionalSet.size > 0) {
        optionalServiceDepsByPlugin.set(manifest.pluginId, optionalSet)
      }
    }
    if (Array.isArray(rawObj.client?.contributions)) {
      const targets = new Set<string>()
      for (const contrib of rawObj.client.contributions) {
        if (contrib?.slot === 'region' && typeof contrib.target === 'string') {
          targets.add(contrib.target)
          allRegionOwners.set(contrib.target, manifest.pluginId)
        }
      }
      ownedRegionTargetsByPlugin.set(manifest.pluginId, targets)
    }
    void runtimes
  }

  for (const [file, source] of sources) {
    const serviceMatch = /^business\/(?:domain|foundation)\/([^/]+)\/src\/service\//.exec(file)
    if (serviceMatch && /\.[cm]?ts$/.test(file)) {
      const pluginId = serviceMatch[1]!
      const optionalDeps = optionalServiceDepsByPlugin.get(pluginId)
      if (optionalDeps && optionalDeps.size > 0) {
        const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
        const constStringBindings = new Map<string, string>()
        const collectConsts = (node: ts.Node): void => {
          if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            const lit = stringLiteralValue(node.initializer)
            if (lit !== undefined) constStringBindings.set(node.name.text, lit)
          }
          ts.forEachChild(node, collectConsts)
        }
        collectConsts(sf)

        const visit = (node: ts.Node): void => {
          if (ts.isCallExpression(node) && isPeerCallCallee(node.expression) && node.arguments.length >= 1) {
            const arg0 = node.arguments[0]!
            const target = stringLiteralValue(arg0) ?? (ts.isIdentifier(arg0) ? constStringBindings.get(arg0.text) : undefined)
            if (target && optionalDeps.has(target) && !isCallGuardedByHasPeer(node, target)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
              violations.push(`${file}:${line}: call to optional service peer '${target}' must be guarded by hasPeerPlugin('${target}')`)
            }
          }
          ts.forEachChild(node, visit)
        }
        visit(sf)
      }
    }

    const uiMatch = /^business\/(?:domain|foundation)\/([^/]+)\/src\/client\/ui\//.exec(file)
    const isSdkUi = file.startsWith('packages/plugin-sdk/src/ui/') || /^packages\/internal-[^/]+\/src\//.test(file)
    if ((uiMatch || isSdkUi) && /\.[cm]?tsx?$/.test(file)) {
      const ownTargets = uiMatch ? (ownedRegionTargetsByPlugin.get(uiMatch[1]!) ?? new Set<string>()) : new Set<string>()
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
      const constStringBindings = new Map<string, string>()
      const collectConsts = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const lit = stringLiteralValue(node.initializer)
          if (lit !== undefined) constStringBindings.set(node.name.text, lit)
        }
        ts.forEachChild(node, collectConsts)
      }
      collectConsts(sf)

      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node)
          && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === 'mount'
          && /\bregions\b/.test(node.expression.expression.getText(sf))
        ) {
          let targetNode: ts.Expression | undefined
          const arg1 = node.arguments[1]
          if (arg1 && ts.isObjectLiteralExpression(arg1)) {
            for (const prop of arg1.properties) {
              if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'target') {
                targetNode = prop.initializer
              } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'target') {
                targetNode = prop.name
              }
            }
          } else if (node.arguments[0]) {
            targetNode = node.arguments[0]
          }
          const targetLiteral = stringLiteralValue(targetNode)
            ?? (targetNode && ts.isIdentifier(targetNode) ? constStringBindings.get(targetNode.text) : undefined)
          const targetExprText = targetNode?.getText(sf)
          const isExternal = targetLiteral !== undefined
            ? !ownTargets.has(targetLiteral)
            : true
          if (isExternal && !isRegionMountGuarded(node, sf, targetLiteral, targetExprText, constStringBindings)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
            const label = targetLiteral ? `'${targetLiteral}'` : (targetExprText ? `<${targetExprText}>` : '<dynamic>')
            violations.push(`${file}:${line}: regions.mount(${label}) for external slot must be guarded by regions.has or regions.observe`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }

  return violations
}

function isAllowedSingleRepoPackImport(file: string, target: string): boolean {
  const isPackEntry = /^business\/(?:domain|foundation)\/[^/]+(?:\/src\/(?:client|service))?\/pack\.ts$/.test(target)
  if (!isPackEntry) return false
  return file.startsWith('engineering/release/build/')
    || file.startsWith('engineering/development/')
}

export function platformReverseImportViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = []
  for (const [file, source] of sources) {
    const owner = /^(framework|console|engineering|operations)\//.exec(file)?.[1]
    if (!owner) continue
    for (const { specifier, typeOnly } of sourceReferences(file, source)) {
      if (!specifier.startsWith('.')) continue
      const target = posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.[cm]?jsx?$/, '.ts')
      if (!target.startsWith('business/')) continue

      if (owner === 'framework' || owner === 'operations') {
        violations.push(`${file} -> ${target}: ${owner}/ must not import business/ source`)
      } else if (owner === 'console') {
        const isFoundation = target.startsWith('business/foundation/')
        const isFoundationPublicType = isFoundation && typeOnly && isPublicSourceContract(target)
        const isAssemblyManagement = file.startsWith('console/src/assembly/') && /^business\/foundation\/[^/]+\/src\/management\//.test(target)
        if (!isFoundationPublicType && !isAssemblyManagement) {
          violations.push(`${file} -> ${target}: console/ must not import business domain/shared or private foundation source`)
        }
      } else if (owner === 'engineering') {
        const isFoundationPublicType = target.startsWith('business/foundation/') && typeOnly && isPublicSourceContract(target)
        if (!isFoundationPublicType && !isAllowedSingleRepoPackImport(file, target)) {
          violations.push(`${file} -> ${target}: engineering/ must not reverse-import business domain or shared source`)
        }
      }
    }
  }
  return violations
}
