// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { inspectSdkExports } from '../../packages/plugin-sdk/scripts/sdk-exports.js'
import { authoredRuntimeManifests } from '../release/source-declarations.js'
import type { LayeredPluginManifest } from './layered-architecture-guards.js'
import { isPublicSourceContract, sourceReferences } from './source-boundaries.js'
import { scanHardcodedWhitelists } from './whitelist-policy.js'

export type SdkContractViolationRule =
  | 'wildcard-export'
  | 'wildcard-exposed-subpath'
  | 'unowned-foundation-module'
  | 'unapproved-ui-module'
  | 'domain-identity-leak'
  | 'closed-extensible-contract'
  | 'database-sql-leak'
  | 'user-facing-prose'
  | 'non-thin-runtime-implementation'
  | 'imperative-dom-implementation'
  | 'foundation-internal-backdoor'

export interface SdkContractFinding {
  rule: SdkContractViolationRule
  file: string
  line?: number
  subject: string
  detail: string
}

export interface SdkContractPolicy {
  foundationOwners: Record<string, string[]>
  allowedUiPrimitives: string[]
  allowedFoundationReadFenceContracts?: string[]
  maxThinFoundationRuntimeStatements: number
}

export interface InternalPackagePolicyEntry {
  dir: string
  allowedConsumers: string[]
  contractSubpaths: string[]
}

export interface InternalPackagesPolicy {
  packages: Record<string, InternalPackagePolicyEntry>
}

export interface SdkContractBaseline {
  version: 1
  files: Record<string, Partial<Record<SdkContractViolationRule, number>>>
  runtimeStatements: Record<string, number>
  wildcardExports: string[]
  wildcardExposedSubpaths: string[]
  foundationInternalBackdoors: string[]
}

export interface SdkContractAnalysisInput {
  sdkSources: ReadonlyMap<string, string>
  reexportedSources?: ReadonlyMap<string, string>
  manifests: readonly LayeredPluginManifest[]
  policy: SdkContractPolicy
  internalPolicy?: InternalPackagesPolicy
  sdkRootPrefix?: string
}

export interface SdkConsumerAuditEntry {
  subpath: string
  mainConsumers: string[]
  externalConsumers: string[]
  classification: 'unused' | 'single-consumer' | 'main-only' | 'cross-repo'
}

const DRIVER_PREFIX_PATTERN = /^(?:agent-adapter-|hook-writer-|connector-)/
const DRIVER_ID_LITERAL_PATTERN = /^(?:agent-adapter-|hook-writer-|connector-)[a-z0-9-]+$/
const ERROR_CODE_SUFFIX_PATTERN = /-(?:unavailable|not-found|failed|timeout|denied|invalid|disabled|error|missing)$/
const SERVER_COMPONENT_LITERAL_PATTERN = /^[a-z][a-z0-9-]+-server$/
const CJK_PATTERN = /[\u4e00-\u9fff]/
const SQL_STRICT_LITERAL_PATTERN = /\b(?:SELECT\s+[\s\S]+?\s+FROM|INSERT\s+INTO|UPDATE\s+[a-zA-Z_$][\w.$]*\s+SET|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE|PRAGMA\s+\w+|FOR\s+(?:SHARE|UPDATE))\b|\bpg_advisory_[a-z0-9_]+\b/
const SQL_QUERY_CALLEE_PATTERN = /\b(?:select\s+[\s\S]+?\s+from|insert\s+into|update\s+[a-zA-Z_$][\w.$]*\s+set|delete\s+from|create\s+(?:unique\s+)?(?:table|index)|alter\s+table|pragma\s+\w+)\b/i
const SQL_QUERY_METHODS = new Set(['query', 'execute', 'exec', 'prepare'])
const DB_DIALECT_LITERALS = new Set(['postgres', 'postgresql', 'mysql', 'sqlite', 'sqlite3'])
const HARDCODED_HTTP_ENDPOINT_PATTERN = /^https?:\/\/[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/|\?|$)/i
const MAX_SIMPLE_CONST_LEAVES = 24
const EXTENSIBLE_TYPE_PROPERTY_NAMES = new Set([
  'provider',
  'channel',
  'adapterId',
  'toolType',
  'connectorId',
  'componentId',
  'skill',
  'cardId',
])
const STRICT_OPEN_IDENTITY_PROPERTIES = new Set([
  'adapterId',
  'toolType',
  'connectorId',
  'componentId',
])
const EXTENSIBLE_TYPE_ALIAS_SUFFIXES = [
  'Provider',
  'Vendor',
  'Channel',
  'AdapterId',
  'ToolType',
  'ConnectorId',
  'OverviewCardId',
  'RegistryMap',
]
const ABSTRACT_PLATFORM_ROLE_LITERALS = new Set([
  'host',
  'plugin',
  'local',
  'remote',
  'container',
  'cloud',
  'builtin',
  'custom',
  'external',
  'internal',
  'system',
  'user',
  'project',
  'team',
  'shared',
  'inline',
  'repository',
  'toast',
  'banner',
  'badge',
  'modal',
  'drawer',
  'dialog',
  'sidebar',
  'panel',
  'stdout',
  'stderr',
  'stdin',
  'default',
  'primary',
  'secondary',
  'anonymous',
  'service',
  'client',
  'server',
])
const GENERIC_PLATFORM_VOCABULARY = new Set([
  'code',
  'file',
  'files',
  'data',
  'task',
  'work',
  'hook',
  'role',
  'user',
  'team',
  'node',
  'host',
  'core',
  'base',
  'mock',
  'test',
  'sync',
  'http',
  'rest',
  'grpc',
  'auth',
  'mail',
  'chat',
  'note',
  'docs',
  'repo',
  'tool',
  'view',
  'form',
  'list',
  'item',
  'page',
  'info',
  'text',
  'json',
  'yaml',
  'toml',
  'shell',
  'local',
  'cloud',
  'remote',
  'path',
  'name',
  'type',
  'kind',
  'spec',
  'plan',
  'flow',
  'card',
  'grid',
  'tree',
  'mode',
  'line',
  'link',
  'icon',
  'menu',
  'tabs',
  'root',
  'meta',
  'port',
  'pipe',
  'logs',
  'stat',
  'time',
  'date',
  'size',
  'hash',
  'lock',
  'pack',
  'dist',
  'main',
])
const IMPERATIVE_DOM_METHODS = new Set([
  'createElement',
  'createElementNS',
  'querySelector',
  'querySelectorAll',
  'appendChild',
  'replaceChildren',
])
const MUTABLE_COLLECTION_CONSTRUCTORS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet'])
const MUTABLE_COLLECTION_METHODS = new Set(['set', 'add', 'delete', 'clear'])
const NAMESPACED_REF_TYPES = new Set(['UiStateRef', 'UiContributionPoint'])

export async function loadSdkContractPolicy(root: string): Promise<SdkContractPolicy> {
  const raw = await readFile(resolve(root, 'engineering/architecture/sdk-contract-policy.json'), 'utf8')
  return JSON.parse(raw) as SdkContractPolicy
}

export async function loadSdkContractBaseline(root: string): Promise<SdkContractBaseline> {
  const raw = await readFile(resolve(root, 'engineering/architecture/sdk-contract-baseline.json'), 'utf8')
  return JSON.parse(raw) as SdkContractBaseline
}

export async function loadInternalPackagesPolicy(root: string): Promise<InternalPackagesPolicy> {
  const raw = await readFile(resolve(root, 'engineering/architecture/internal-packages-policy.json'), 'utf8')
  return JSON.parse(raw) as InternalPackagesPolicy
}

interface ManifestIdentityIndex {
  foundationPluginIds: Set<string>
  foundationServerComponents: Set<string>
  domainPluginIds: Set<string>
  domainComponentIds: Set<string>
  driverTokens: Set<string>
}

function buildManifestIdentityIndex(manifests: readonly LayeredPluginManifest[]): ManifestIdentityIndex {
  const foundationPluginIds = new Set<string>()
  const foundationServerComponents = new Set<string>()
  const domainPluginIds = new Set<string>()
  const domainComponentIds = new Set<string>()
  const driverTokens = new Set<string>()

  for (const manifest of manifests) {
    const runtimes = authoredRuntimeManifests(manifest.path, manifest.raw)
    if (manifest.area === 'foundation') {
      foundationPluginIds.add(manifest.pluginId)
      for (const runtime of runtimes) {
        const componentId = runtime.componentId ?? runtime.id
        if (typeof componentId === 'string' && componentId.endsWith('-server')) {
          foundationServerComponents.add(componentId)
        }
      }
      continue
    }

    const addDriverToken = (raw: string): void => {
      const normalized = raw.toLowerCase()
      if (normalized.length >= 4 && !GENERIC_PLATFORM_VOCABULARY.has(normalized)) {
        driverTokens.add(normalized)
      }
    }

    domainPluginIds.add(manifest.pluginId)
    if (DRIVER_PREFIX_PATTERN.test(manifest.pluginId)) {
      addDriverToken(manifest.pluginId.replace(DRIVER_PREFIX_PATTERN, ''))
    }

    for (const runtime of runtimes) {
      const componentId = runtime.componentId ?? runtime.id
      if (typeof componentId === 'string') {
        domainComponentIds.add(componentId)
        if (DRIVER_PREFIX_PATTERN.test(componentId)) {
          addDriverToken(componentId.replace(DRIVER_PREFIX_PATTERN, ''))
        }
      }
      const ext = (runtime as { extensions?: { implements?: Array<{ id?: unknown }> } }).extensions
      if (Array.isArray(ext?.implements)) {
        for (const impl of ext.implements) {
          if (typeof impl?.id === 'string') {
            addDriverToken(impl.id)
          }
        }
      }
    }
  }

  return {
    foundationPluginIds,
    foundationServerComponents,
    domainPluginIds,
    domainComponentIds,
    driverTokens,
  }
}

function splitIdentifierTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .toLowerCase()
    .split('-')
    .filter(Boolean)
}

function splitPathSegments(relPath: string): string[] {
  const withoutExt = relPath.replace(/\.[cm]?[jt]sx?$/, '')
  return withoutExt
    .split('/')
    .flatMap(segment => [segment.toLowerCase(), ...segment.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)])
}

function isInsideImportOrExportSpecifier(node: ts.Node): boolean {
  const parent = node.parent
  if (!parent) return false
  if (ts.isImportDeclaration(parent) && parent.moduleSpecifier === node) return true
  if (ts.isExportDeclaration(parent) && parent.moduleSpecifier === node) return true
  if (ts.isExternalModuleReference(parent) && parent.expression === node) return true
  if (ts.isLiteralTypeNode(parent) && parent.parent && ts.isImportTypeNode(parent.parent)) return true
  if (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword) return true
  return false
}

function isTypeOnlyAstNode(node: ts.Node): boolean {
  let current: ts.Node | undefined = node
  while (current) {
    if (
      ts.isInterfaceDeclaration(current)
      || ts.isTypeAliasDeclaration(current)
      || ts.isTypeNode(current)
    ) {
      return true
    }
    if (ts.isImportDeclaration(current) && current.importClause?.isTypeOnly) return true
    if (ts.isExportDeclaration(current) && current.isTypeOnly) return true
    current = current.parent
  }
  return false
}

function countSimpleConstLeaves(expr: ts.Expression): number | undefined {
  if (
    ts.isStringLiteral(expr)
    || ts.isNoSubstitutionTemplateLiteral(expr)
    || ts.isNumericLiteral(expr)
    || ts.isRegularExpressionLiteral(expr)
    || ts.isIdentifier(expr)
    || expr.kind === ts.SyntaxKind.TrueKeyword
    || expr.kind === ts.SyntaxKind.FalseKeyword
    || expr.kind === ts.SyntaxKind.NullKeyword
  ) {
    return 1
  }
  if (ts.isPrefixUnaryExpression(expr)) return countSimpleConstLeaves(expr.operand)
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return countSimpleConstLeaves(expr.expression)
  }
  if (ts.isBinaryExpression(expr)) {
    const left = countSimpleConstLeaves(expr.left)
    const right = countSimpleConstLeaves(expr.right)
    return left !== undefined && right !== undefined ? left + right : undefined
  }
  if (ts.isArrayLiteralExpression(expr)) {
    let total = 0
    for (const el of expr.elements) {
      if (ts.isSpreadElement(el)) return undefined
      const count = countSimpleConstLeaves(el)
      if (count === undefined) return undefined
      total += count
    }
    return Math.max(1, total)
  }
  if (ts.isObjectLiteralExpression(expr)) {
    let total = 0
    for (const prop of expr.properties) {
      if (!ts.isPropertyAssignment(prop)) return undefined
      const count = countSimpleConstLeaves(prop.initializer)
      if (count === undefined) return undefined
      total += count
    }
    return Math.max(1, total)
  }
  return undefined
}

function isSimpleConstLiteralExpression(expr: ts.Expression): boolean {
  const leaves = countSimpleConstLeaves(expr)
  return leaves !== undefined && leaves <= MAX_SIMPLE_CONST_LEAVES
}

function countStatementsInNode(node: ts.Node): number {
  let count = 0
  const visit = (child: ts.Node): void => {
    if (
      ts.isInterfaceDeclaration(child)
      || ts.isTypeAliasDeclaration(child)
      || ts.isImportDeclaration(child)
      || ts.isExportDeclaration(child)
      || ts.isEmptyStatement(child)
    ) {
      return
    }
    if (ts.isBlock(child)) {
      for (const stmt of child.statements) {
        if (!ts.isEmptyStatement(stmt)) count++
        visit(stmt)
      }
      return
    }
    if (ts.isArrowFunction(child) && !ts.isBlock(child.body)) {
      count++
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return count
}

export function measureRuntimeStatements(file: string, source: string): {
  runtimeStatements: number
  hasFunctionOrClass: boolean
  isPureReexportWrapper: boolean
} {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  let runtimeStatements = 0
  let hasFunctionOrClass = false
  let hasOnlyReexportsOrTypes = true

  for (const stmt of sf.statements) {
    if (
      ts.isInterfaceDeclaration(stmt)
      || ts.isTypeAliasDeclaration(stmt)
      || ts.isImportDeclaration(stmt)
      || ts.isEmptyStatement(stmt)
    ) {
      continue
    }
    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier) hasOnlyReexportsOrTypes = false
      continue
    }
    hasOnlyReexportsOrTypes = false
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      hasFunctionOrClass = true
      runtimeStatements += Math.max(1, countStatementsInNode(stmt))
      continue
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer
        if (!init) continue
        const constLeaves = countSimpleConstLeaves(init)
        if (constLeaves !== undefined) {
          if (constLeaves > MAX_SIMPLE_CONST_LEAVES) {
            runtimeStatements += constLeaves
          }
          continue
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init) || ts.isClassExpression(init)) {
          hasFunctionOrClass = true
          runtimeStatements += Math.max(1, countStatementsInNode(init))
        } else {
          runtimeStatements += 1 + countStatementsInNode(init)
        }
      }
      continue
    }
    runtimeStatements += 1 + countStatementsInNode(stmt)
  }

  return {
    runtimeStatements,
    hasFunctionOrClass,
    isPureReexportWrapper: hasOnlyReexportsOrTypes && sf.statements.some(ts.isExportDeclaration),
  }
}

function isClosedStringLiteralType(
  typeNode: ts.TypeNode,
  localTypeAliases: ReadonlyMap<string, ts.TypeNode> = new Map(),
  visited: Set<string> = new Set(),
): string[] | undefined {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isClosedStringLiteralType(typeNode.type, localTypeAliases, visited)
  }
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text]
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const refName = typeNode.typeName.text
    if (refName === 'Record' && typeNode.typeArguments && typeNode.typeArguments.length >= 1) {
      return isClosedStringLiteralType(typeNode.typeArguments[0]!, localTypeAliases, visited)
    }
    if ((refName === 'Partial' || refName === 'Readonly') && typeNode.typeArguments && typeNode.typeArguments.length === 1) {
      return isClosedStringLiteralType(typeNode.typeArguments[0]!, localTypeAliases, visited)
    }
    const target = localTypeAliases.get(refName)
    if (target && !visited.has(refName)) {
      const nextVisited = new Set(visited)
      nextVisited.add(refName)
      return isClosedStringLiteralType(target, localTypeAliases, nextVisited)
    }
    return undefined
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const literals: string[] = []
    for (const member of typeNode.types) {
      if (member.kind === ts.SyntaxKind.UndefinedKeyword || member.kind === ts.SyntaxKind.NullKeyword) continue
      if (ts.isLiteralTypeNode(member) && member.literal.kind === ts.SyntaxKind.NullKeyword) continue
      const resolved = isClosedStringLiteralType(member, localTypeAliases, visited)
      if (!resolved) return undefined
      literals.push(...resolved)
    }
    return literals.length > 0 ? literals : undefined
  }
  return undefined
}

function isOnlyAbstractPlatformRoles(literals: readonly string[]): boolean {
  return literals.length > 0 && literals.every(lit => ABSTRACT_PLATFORM_ROLE_LITERALS.has(lit))
}

function assembleTemplateText(node: ts.TemplateExpression): string {
  let text = node.head.text
  for (const span of node.templateSpans) {
    text += '$expr' + span.literal.text
  }
  return text
}

function isInsideSqlQueryCall(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isCallExpression(current)) {
      const callee = current.expression
      const methodName = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : undefined
      if (methodName && SQL_QUERY_METHODS.has(methodName)) return true
    }
    if (ts.isFunctionLike(current) || ts.isStatement(current)) break
    current = current.parent
  }
  return false
}

function collectMutatedIdentifiers(sf: ts.SourceFile): Set<string> {
  const mutated = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && MUTABLE_COLLECTION_METHODS.has(node.expression.name.text)
    ) {
      mutated.add(node.expression.expression.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return mutated
}

function checkPackageExports(
  sdkSources: ReadonlyMap<string, string>,
  sdkRootPrefix: string,
  findings: SdkContractFinding[],
): void {
  const pkgPath = `${sdkRootPrefix}package.json`
  const pkgRaw = sdkSources.get(pkgPath)
  if (!pkgRaw) return
  const parsed = JSON.parse(pkgRaw) as { exports?: Record<string, unknown> }
  const exportsObj = parsed.exports
  if (!exportsObj || typeof exportsObj !== 'object' || Array.isArray(exportsObj)) return

  const srcFiles = [...sdkSources.keys()]
    .filter(file => file.startsWith(`${sdkRootPrefix}src/`))
    .map(file => `./${file.slice(sdkRootPrefix.length)}`)
  const plan = inspectSdkExports(exportsObj, srcFiles)
  if (plan.errors.length > 0) return

  const explicitTargets = new Set<string>()
  const wildcardKeys: string[] = []
  for (const [key, entry] of Object.entries(exportsObj)) {
    const target = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && 'default' in entry && typeof (entry as { default?: unknown }).default === 'string')
        ? (entry as { default: string }).default
        : ''
    if (key.includes('*') || target.includes('*')) {
      wildcardKeys.push(key)
      findings.push({
        rule: 'wildcard-export',
        file: pkgPath,
        subject: key,
        detail: `wildcard export '${key}' -> '${target}' exposes new files without explicit API manifest approval`,
      })
    } else if (target) {
      explicitTargets.add(target)
    }
  }

  if (wildcardKeys.length > 0) {
    for (const name of [...plan.names].sort()) {
      if (Object.hasOwn(exportsObj, name)) continue
      const matchingSrc = srcFiles.find(src => {
        const stem = `./${src.slice('./src/'.length).replace(/\.tsx?$/, '')}`
        return stem === name || `${stem}/index` === name
      })
      if (matchingSrc && explicitTargets.has(matchingSrc)) continue
      findings.push({
        rule: 'wildcard-exposed-subpath',
        file: matchingSrc ? `${sdkRootPrefix}${matchingSrc.slice(2)}` : pkgPath,
        subject: name,
        detail: `subpath '${name}' is implicitly published via wildcard export without explicit package.json entry`,
      })
    }
  }
}

function checkPolicyOwnership(
  file: string,
  sdkRootPrefix: string,
  policy: SdkContractPolicy,
  identities: ManifestIdentityIndex,
  findings: SdkContractFinding[],
): void {
  const relFromSrc = file.slice(`${sdkRootPrefix}src/`.length)
  if (relFromSrc.startsWith('foundation/')) {
    const afterFoundation = relFromSrc.slice('foundation/'.length)
    const topSegment = afterFoundation.split('/')[0]!.replace(/\.[cm]?[jt]sx?$/, '')
    const owners = policy.foundationOwners[topSegment]
    if (!owners || owners.length === 0) {
      findings.push({
        rule: 'unowned-foundation-module',
        file,
        subject: topSegment,
        detail: `foundation SDK module '${topSegment}' has no declared business/foundation owner in sdk-contract-policy.json`,
      })
    } else if (identities.foundationPluginIds.size > 0) {
      const unknownOwners = owners.filter(owner => !identities.foundationPluginIds.has(owner))
      if (unknownOwners.length > 0) {
        findings.push({
          rule: 'unowned-foundation-module',
          file,
          subject: unknownOwners.join(','),
          detail: `foundation SDK module '${topSegment}' declares unknown foundation owner(s): ${unknownOwners.join(', ')}`,
        })
      }
    }
    return
  }

  if (relFromSrc.startsWith('ui/')) {
    const allowedSet = new Set(policy.allowedUiPrimitives)
    if (!allowedSet.has(file)) {
      findings.push({
        rule: 'unapproved-ui-module',
        file,
        subject: relFromSrc,
        detail: `UI SDK module '${relFromSrc}' is outside approved host UI primitives in sdk-contract-policy.json`,
      })
    }
  }
}

interface FileAstCheckOptions {
  reexportedLayer?: 'foundation' | 'host'
  skipThinStatementCount?: boolean
  allowReadFenceSql?: boolean
}

function checkFileAst(
  file: string,
  source: string,
  sdkRootPrefix: string,
  policy: SdkContractPolicy,
  identities: ManifestIdentityIndex,
  findings: SdkContractFinding[],
  options: FileAstCheckOptions = {},
): void {
  const relFromSrc = options.reexportedLayer ? file : file.slice(`${sdkRootPrefix}src/`.length)
  const layer = options.reexportedLayer ?? relFromSrc.split('/')[0]
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

  const pathTokens = new Set(splitPathSegments(relFromSrc))
  for (const domainId of identities.domainPluginIds) {
    if (pathTokens.has(domainId)) {
      findings.push({
        rule: 'domain-identity-leak',
        file,
        subject: domainId,
        detail: `SDK file path embeds domain plugin id '${domainId}'`,
      })
    }
  }
  for (const driverToken of identities.driverTokens) {
    if (pathTokens.has(driverToken)) {
      findings.push({
        rule: 'domain-identity-leak',
        file,
        subject: driverToken,
        detail: `SDK file path embeds SPI driver token '${driverToken}'`,
      })
    }
  }

  for (const wl of scanHardcodedWhitelists(file, source)) {
    findings.push({
      rule: 'closed-extensible-contract',
      file,
      line: wl.line,
      subject: wl.subject,
      detail: `hardcoded extensible-id whitelist (${wl.kind}): ${wl.code}`,
    })
  }

  const refs = sourceReferences(file, source)
  for (const ref of refs) {
    if (!ref.specifier.startsWith('.')) continue
    const target = posix.normalize(posix.join(posix.dirname(file), ref.specifier)).replace(/\.[cm]?jsx?$/, '.ts')
    if (target.startsWith('business/foundation/') && !isPublicSourceContract(target)) {
      findings.push({
        rule: 'non-thin-runtime-implementation',
        file,
        subject: target,
        detail: `SDK file imports private foundation implementation '${target}' instead of its public contract`,
      })
    }
  }

  const metrics = measureRuntimeStatements(file, source)
  if (!options.skipThinStatementCount && (layer === 'node' || layer === 'host')) {
    const reexportsFramework = refs.some(ref => ref.reexport && ref.specifier.includes('framework/'))
    if (metrics.hasFunctionOrClass || (metrics.runtimeStatements > 0 && !reexportsFramework)) {
      findings.push({
        rule: 'non-thin-runtime-implementation',
        file,
        subject: `${layer}:${metrics.runtimeStatements}`,
        detail: `${layer}/ SDK file defines runtime implementation (${metrics.runtimeStatements} statements) instead of thin framework re-export`,
      })
    }
  } else if (layer === 'foundation') {
    for (const ref of refs) {
      if (!ref.specifier.startsWith('.') && !ref.specifier.startsWith('@icode-teams/plugin-sdk')) {
        findings.push({
          rule: 'non-thin-runtime-implementation',
          file,
          subject: ref.specifier,
          detail: `foundation SDK file imports external runtime package '${ref.specifier}'`,
        })
      }
    }
    if (!options.skipThinStatementCount && metrics.runtimeStatements > policy.maxThinFoundationRuntimeStatements) {
      findings.push({
        rule: 'non-thin-runtime-implementation',
        file,
        subject: `foundation:${metrics.runtimeStatements}`,
        detail: `foundation SDK file embeds ${metrics.runtimeStatements} runtime statements (limit ${policy.maxThinFoundationRuntimeStatements})`,
      })
    }
  }

  if (layer === 'host' || layer === 'foundation') {
    const mutatedNames = collectMutatedIdentifiers(sf)
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue
      const isLetOrVar = (stmt.declarationList.flags & ts.NodeFlags.Const) === 0
      for (const decl of stmt.declarationList.declarations) {
        const name = ts.isIdentifier(decl.name) ? decl.name.text : undefined
        if (isLetOrVar) {
          findings.push({
            rule: 'non-thin-runtime-implementation',
            file,
            line: lineOf(decl),
            subject: name ?? 'module-state',
            detail: `${layer}/ SDK file declares mutable module-level variable '${name ?? 'unknown'}'`,
          })
          continue
        }
        if (
          decl.initializer
          && ts.isNewExpression(decl.initializer)
          && ts.isIdentifier(decl.initializer.expression)
          && MUTABLE_COLLECTION_CONSTRUCTORS.has(decl.initializer.expression.text)
        ) {
          const emptyInit = !decl.initializer.arguments || decl.initializer.arguments.length === 0
          if (emptyInit || (name && mutatedNames.has(name))) {
            findings.push({
              rule: 'non-thin-runtime-implementation',
              file,
              line: lineOf(decl),
              subject: name ?? decl.initializer.expression.text,
              detail: `${layer}/ SDK file declares mutable module-level ${decl.initializer.expression.text} singleton`,
            })
          }
        }
      }
    }
  }

  const localTypeAliases = new Map<string, ts.TypeNode>()
  for (const stmt of sf.statements) {
    if (ts.isTypeAliasDeclaration(stmt)) {
      localTypeAliases.set(stmt.name.text, stmt.type)
    }
  }

  const reportedDomainLiterals = new Set<string>()
  const reportedSql = new Set<number>()
  const reportedProse = new Set<number>()
  const reportedDom = new Set<number>()
  const reportedEnvOrEndpoint = new Set<number>()

  const checkSqlText = (node: ts.Node, text: string): void => {
    if (options.allowReadFenceSql) return
    const line = lineOf(node)
    if (reportedSql.has(line)) return
    const matchesStrict = SQL_STRICT_LITERAL_PATTERN.test(text)
    const matchesQueryCall = !matchesStrict && isInsideSqlQueryCall(node) && SQL_QUERY_CALLEE_PATTERN.test(text)
    if (matchesStrict || matchesQueryCall) {
      reportedSql.add(line)
      findings.push({
        rule: 'database-sql-leak',
        file,
        line,
        subject: text.slice(0, 60),
        detail: 'SDK contains SQL query or database lock statement',
      })
    }
  }

  const checkTextLiteral = (node: ts.Node, text: string): void => {
    if (isInsideImportOrExportSpecifier(node)) return
    const line = lineOf(node)

    checkSqlText(node, text)

    if ((layer === 'host' || layer === 'foundation') && !isTypeOnlyAstNode(node) && HARDCODED_HTTP_ENDPOINT_PATTERN.test(text.trim()) && !reportedEnvOrEndpoint.has(line)) {
      reportedEnvOrEndpoint.add(line)
      findings.push({
        rule: 'non-thin-runtime-implementation',
        file,
        line,
        subject: text.trim().slice(0, 60),
        detail: `${layer}/ SDK file hardcodes concrete HTTP(S) endpoint URL`,
      })
    }

    if ((layer === 'host' || layer === 'foundation' || layer === 'node') && !isTypeOnlyAstNode(node) && CJK_PATTERN.test(text) && !reportedProse.has(line)) {
      reportedProse.add(line)
      findings.push({
        rule: 'user-facing-prose',
        file,
        line,
        subject: text.slice(0, 40),
        detail: `${layer}/ SDK contains localized end-user prose instead of structured contract codes`,
      })
    }

    const trimmed = text.trim()
    const key = `${line}:${trimmed}`
    if (reportedDomainLiterals.has(key)) return

    if (identities.domainPluginIds.has(trimmed) || identities.domainComponentIds.has(trimmed)) {
      reportedDomainLiterals.add(key)
      findings.push({
        rule: 'domain-identity-leak',
        file,
        line,
        subject: trimmed,
        detail: `SDK literal references domain plugin/component '${trimmed}'`,
      })
      return
    }

    for (const domainId of identities.domainPluginIds) {
      if (trimmed.startsWith(`${domainId}.`) || trimmed.startsWith(`${domainId}:`) || trimmed.startsWith(`${domainId}/`)) {
        reportedDomainLiterals.add(key)
        findings.push({
          rule: 'domain-identity-leak',
          file,
          line,
          subject: trimmed,
          detail: `SDK literal embeds domain namespace '${domainId}' in '${trimmed}'`,
        })
        return
      }
    }

    const isErrorCodeAssignment =
      ts.isPropertyAssignment(node.parent)
      && (ts.isIdentifier(node.parent.name) || ts.isStringLiteral(node.parent.name))
      && node.parent.name.text === 'code'
      && ERROR_CODE_SUFFIX_PATTERN.test(trimmed)

    if (DRIVER_ID_LITERAL_PATTERN.test(trimmed) && !isErrorCodeAssignment) {
      reportedDomainLiterals.add(key)
      findings.push({
        rule: 'domain-identity-leak',
        file,
        line,
        subject: trimmed,
        detail: `SDK literal references concrete driver component '${trimmed}'`,
      })
      return
    }

    if (SERVER_COMPONENT_LITERAL_PATTERN.test(trimmed) && !identities.foundationServerComponents.has(trimmed)) {
      reportedDomainLiterals.add(key)
      findings.push({
        rule: 'domain-identity-leak',
        file,
        line,
        subject: trimmed,
        detail: `SDK literal references non-foundation server component '${trimmed}'`,
      })
    }
  }

  const isExportedDeclaration = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword))

  const checkExportedName = (node: ts.Node, name: string): void => {
    const tokens = splitIdentifierTokens(name)
    for (const token of tokens) {
      if (identities.driverTokens.has(token)) {
        findings.push({
          rule: 'domain-identity-leak',
          file,
          line: lineOf(node),
          subject: name,
          detail: `exported SDK symbol '${name}' embeds SPI driver token '${token}'`,
        })
        return
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkTextLiteral(node, node.text)
    } else if (ts.isTemplateExpression(node)) {
      checkSqlText(node, assembleTemplateText(node))
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkTextLiteral(node, node.text)
    }

    if ((layer === 'host' || layer === 'foundation')
      && ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'process'
      && node.name.text === 'env') {
      const line = lineOf(node)
      if (!reportedEnvOrEndpoint.has(line)) {
        reportedEnvOrEndpoint.add(line)
        findings.push({
          rule: 'non-thin-runtime-implementation',
          file,
          line,
          subject: 'process.env',
          detail: `${layer}/ SDK file reads process.env directly instead of receiving host configuration`,
        })
      }
    }

    if (layer === 'foundation'
      && ts.isVariableDeclaration(node)
      && node.type
      && ts.isTypeReferenceNode(node.type)
      && ts.isIdentifier(node.type.typeName)
      && NAMESPACED_REF_TYPES.has(node.type.typeName.text)
      && node.initializer
      && ts.isObjectLiteralExpression(node.initializer)
      && identities.foundationPluginIds.size > 0) {
      for (const prop of node.initializer.properties) {
        if (!ts.isPropertyAssignment(prop) || !prop.name) continue
        const propName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined
        if (propName !== 'id' || !ts.isStringLiteral(prop.initializer)) continue
        const idValue = prop.initializer.text
        const dotIdx = idValue.indexOf('.')
        if (dotIdx <= 0) continue
        const namespace = idValue.slice(0, dotIdx)
        const line = lineOf(prop.initializer)
        const key = `${line}:${idValue}`
        if (!identities.foundationPluginIds.has(namespace) && !reportedDomainLiterals.has(key)) {
          reportedDomainLiterals.add(key)
          findings.push({
            rule: 'domain-identity-leak',
            file,
            line,
            subject: idValue,
            detail: `${node.type.typeName.text} id '${idValue}' uses non-foundation namespace '${namespace}'`,
          })
        }
      }
    }

    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
      && node.name && isExportedDeclaration(node)) {
      checkExportedName(node, node.name.text)
    }
    if (ts.isVariableStatement(node) && isExportedDeclaration(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) checkExportedName(decl, decl.name.text)
      }
    }

    if (!options.allowReadFenceSql && ts.isBinaryExpression(node)
      && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
      const checkDialectPair = (expr: ts.Expression, other: ts.Expression): void => {
        if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'dialect'
          && ts.isStringLiteral(other) && DB_DIALECT_LITERALS.has(other.text)) {
          const line = lineOf(node)
          if (!reportedSql.has(line)) {
            reportedSql.add(line)
            findings.push({
              rule: 'database-sql-leak',
              file,
              line,
              subject: `${expr.getText(sf)} === '${other.text}'`,
              detail: 'SDK branches on concrete database dialect',
            })
          }
        }
      }
      checkDialectPair(node.left, node.right)
      checkDialectPair(node.right, node.left)
    }

    if (!options.allowReadFenceSql && ts.isSwitchStatement(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'dialect') {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression) && DB_DIALECT_LITERALS.has(clause.expression.text)) {
          const line = lineOf(clause)
          if (!reportedSql.has(line)) {
            reportedSql.add(line)
            findings.push({
              rule: 'database-sql-leak',
              file,
              line,
              subject: `switch (${node.expression.getText(sf)}) case '${clause.expression.text}'`,
              detail: 'SDK switches on concrete database dialect',
            })
          }
        }
      }
    }

    if (ts.isPropertySignature(node) && node.type && node.name) {
      const propName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined
      if (propName && EXTENSIBLE_TYPE_PROPERTY_NAMES.has(propName)) {
        const closed = isClosedStringLiteralType(node.type, localTypeAliases)
        if (closed && (STRICT_OPEN_IDENTITY_PROPERTIES.has(propName) || !isOnlyAbstractPlatformRoles(closed))) {
          findings.push({
            rule: 'closed-extensible-contract',
            file,
            line: lineOf(node),
            subject: `${propName}: ${closed.map(v => `'${v}'`).join(' | ')}`,
            detail: `extensible property '${propName}' uses closed string literal type instead of open platform identifier`,
          })
        }
      }
    }

    if (ts.isTypeAliasDeclaration(node)) {
      const aliasName = node.name.text
      if (EXTENSIBLE_TYPE_ALIAS_SUFFIXES.some(suffix => aliasName.endsWith(suffix))) {
        const closed = isClosedStringLiteralType(node.type, localTypeAliases)
        if (closed && closed.length >= 2 && !isOnlyAbstractPlatformRoles(closed)) {
          findings.push({
            rule: 'closed-extensible-contract',
            file,
            line: lineOf(node),
            subject: `${aliasName}: ${closed.map(v => `'${v}'`).join(' | ')}`,
            detail: `extensible type alias '${aliasName}' hardcodes closed literal union`,
          })
        }
      }
    }

    if (ts.isEnumDeclaration(node)) {
      const enumName = node.name.text
      const stringValues = node.members
        .map(member => member.initializer && ts.isStringLiteral(member.initializer) ? member.initializer.text : undefined)
        .filter((value): value is string => value !== undefined)
      if (
        EXTENSIBLE_TYPE_ALIAS_SUFFIXES.some(suffix => enumName.endsWith(suffix))
        && stringValues.length >= 2
        && !isOnlyAbstractPlatformRoles(stringValues)
      ) {
        findings.push({
          rule: 'closed-extensible-contract',
          file,
          line: lineOf(node),
          subject: `${enumName}: ${stringValues.map(v => `'${v}'`).join(' | ')}`,
          detail: `extensible enum '${enumName}' hardcodes closed concrete members`,
        })
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      const driverKeys: string[] = []
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop) || !prop.name) continue
        const keyText = ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name) ? prop.name.text : undefined
        if (keyText && (DRIVER_ID_LITERAL_PATTERN.test(keyText) || identities.domainPluginIds.has(keyText))) {
          driverKeys.push(keyText)
        }
      }
      if (driverKeys.length >= 2) {
        findings.push({
          rule: 'closed-extensible-contract',
          file,
          line: lineOf(node),
          subject: driverKeys.join(', '),
          detail: `static registry table hardcodes ${driverKeys.length} concrete driver/domain plugin keys`,
        })
      }
    }

    if (layer === 'ui' && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      if (IMPERATIVE_DOM_METHODS.has(method)) {
        const line = lineOf(node)
        if (!reportedDom.has(line)) {
          reportedDom.add(line)
          findings.push({
            rule: 'imperative-dom-implementation',
            file,
            line,
            subject: method,
            detail: `UI SDK module performs imperative DOM mutation via .${method}()`,
          })
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
}

function checkFoundationInternalBackdoors(
  internalPolicy: InternalPackagesPolicy | undefined,
  findings: SdkContractFinding[],
): void {
  if (!internalPolicy) return
  for (const [pkgName, entry] of Object.entries(internalPolicy.packages)) {
    const hasDomainConsumer = entry.allowedConsumers.some(consumer => consumer.startsWith('business/domain/'))
    if (!hasDomainConsumer) continue
    for (const consumer of entry.allowedConsumers) {
      if (consumer.startsWith('business/foundation/')) {
        findings.push({
          rule: 'foundation-internal-backdoor',
          file: 'engineering/architecture/internal-packages-policy.json',
          subject: `${pkgName} -> ${consumer}`,
          detail: `foundation plugin '${consumer}' consumes domain-shared internal package '${pkgName}'`,
        })
      }
    }
  }
}

function collectReexportedContractTargets(
  sdkSources: ReadonlyMap<string, string>,
  reexportedSources: ReadonlyMap<string, string>,
  sdkRootPrefix: string,
): Array<{ file: string; layer: 'foundation' | 'host' }> {
  const queue: Array<{ file: string; source: string; layer: 'foundation' | 'host' }> = []
  const visited = new Map<string, 'foundation' | 'host'>()

  for (const [file, source] of [...sdkSources.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!file.startsWith(`${sdkRootPrefix}src/`) || !/\.[cm]?[jt]sx?$/.test(file)) continue
    const relFromSrc = file.slice(`${sdkRootPrefix}src/`.length)
    const layer = relFromSrc.split('/')[0]
    if (layer !== 'foundation' && layer !== 'host') continue
    queue.push({ file, source, layer })
  }

  while (queue.length > 0) {
    const current = queue.shift()!
    for (const ref of sourceReferences(current.file, current.source)) {
      if (!ref.specifier.startsWith('.')) continue
      const target = posix.normalize(posix.join(posix.dirname(current.file), ref.specifier)).replace(/\.[cm]?jsx?$/, '.ts')
      const isFoundationContract = target.startsWith('business/foundation/') && isPublicSourceContract(target)
      const isHostUiContract = !ref.typeOnly && target.startsWith('framework/client/ui/src/contracts/')
      if (!isFoundationContract && !isHostUiContract) continue
      if (visited.has(target)) continue
      const targetSource = reexportedSources.get(target)
      if (targetSource === undefined) continue
      const targetLayer: 'foundation' | 'host' = isFoundationContract ? 'foundation' : 'host'
      visited.set(target, targetLayer)
      queue.push({ file: target, source: targetSource, layer: targetLayer })
    }
  }

  return [...visited.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, layer]) => ({ file, layer }))
}

export function analyzeSdkContractSurface(input: SdkContractAnalysisInput): SdkContractFinding[] {
  const sdkRootPrefix = input.sdkRootPrefix ?? 'packages/plugin-sdk/'
  const identities = buildManifestIdentityIndex(input.manifests)
  const findings: SdkContractFinding[] = []

  checkPackageExports(input.sdkSources, sdkRootPrefix, findings)

  for (const [file, source] of [...input.sdkSources.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!file.startsWith(`${sdkRootPrefix}src/`) || !/\.[cm]?[jt]sx?$/.test(file)) continue
    checkPolicyOwnership(file, sdkRootPrefix, input.policy, identities, findings)
    checkFileAst(file, source, sdkRootPrefix, input.policy, identities, findings)
  }

  if (input.reexportedSources && input.reexportedSources.size > 0) {
    const allowedReadFences = new Set(input.policy.allowedFoundationReadFenceContracts ?? [])
    for (const target of collectReexportedContractTargets(input.sdkSources, input.reexportedSources, sdkRootPrefix)) {
      const source = input.reexportedSources.get(target.file)
      if (source === undefined) continue
      checkFileAst(target.file, source, sdkRootPrefix, input.policy, identities, findings, {
        reexportedLayer: target.layer,
        skipThinStatementCount: true,
        allowReadFenceSql: allowedReadFences.has(target.file),
      })
    }
  }

  checkFoundationInternalBackdoors(input.internalPolicy, findings)
  return findings
}

export function buildSdkContractBaseline(
  findings: readonly SdkContractFinding[],
  sdkSources?: ReadonlyMap<string, string>,
): SdkContractBaseline {
  const files: Record<string, Partial<Record<SdkContractViolationRule, number>>> = {}
  const runtimeStatements: Record<string, number> = {}
  const wildcardExports = new Set<string>()
  const wildcardExposedSubpaths = new Set<string>()
  const foundationInternalBackdoors = new Set<string>()

  for (const finding of findings) {
    if (finding.rule === 'wildcard-export') {
      wildcardExports.add(finding.subject)
      continue
    }
    if (finding.rule === 'wildcard-exposed-subpath') {
      wildcardExposedSubpaths.add(finding.subject)
      continue
    }
    if (finding.rule === 'foundation-internal-backdoor') {
      foundationInternalBackdoors.add(finding.subject)
      continue
    }
    const perFile = files[finding.file] ?? {}
    perFile[finding.rule] = (perFile[finding.rule] ?? 0) + 1
    files[finding.file] = perFile
  }

  const sortedFiles: Record<string, Partial<Record<SdkContractViolationRule, number>>> = {}
  for (const file of Object.keys(files).sort()) {
    const counts = files[file]!
    const sortedRules: Partial<Record<SdkContractViolationRule, number>> = {}
    for (const rule of (Object.keys(counts) as SdkContractViolationRule[]).sort()) {
      sortedRules[rule] = counts[rule]
    }
    sortedFiles[file] = sortedRules
    if (
      sdkSources
      && (counts['non-thin-runtime-implementation'] || counts['unapproved-ui-module'])
    ) {
      const source = sdkSources.get(file)
      if (source !== undefined) {
        const measured = measureRuntimeStatements(file, source).runtimeStatements
        if (measured > 0) runtimeStatements[file] = measured
      }
    }
  }

  return {
    version: 1,
    files: sortedFiles,
    runtimeStatements,
    wildcardExports: [...wildcardExports].sort(),
    wildcardExposedSubpaths: [...wildcardExposedSubpaths].sort(),
    foundationInternalBackdoors: [...foundationInternalBackdoors].sort(),
  }
}

export function diffSdkContractAgainstBaseline(
  findings: readonly SdkContractFinding[],
  baseline: SdkContractBaseline,
  sdkSources?: ReadonlyMap<string, string>,
): { regressions: string[]; staleBaselineEntries: string[] } {
  const actual = buildSdkContractBaseline(findings, sdkSources)
  const regressions: string[] = []
  const staleBaselineEntries: string[] = []

  const baselineWildcards = new Set(baseline.wildcardExports)
  const actualWildcards = new Set(actual.wildcardExports)
  for (const key of actual.wildcardExports) {
    if (!baselineWildcards.has(key)) {
      regressions.push(`new wildcard export '${key}' is not permitted in @icode-teams/plugin-sdk`)
    }
  }
  for (const key of baseline.wildcardExports) {
    if (!actualWildcards.has(key)) {
      staleBaselineEntries.push(`wildcardExports '${key}' has been resolved; remove from sdk-contract-baseline.json`)
    }
  }

  const baselineWildcardSubpaths = new Set(baseline.wildcardExposedSubpaths)
  const actualWildcardSubpaths = new Set(actual.wildcardExposedSubpaths)
  for (const subpath of actual.wildcardExposedSubpaths) {
    if (!baselineWildcardSubpaths.has(subpath)) {
      regressions.push(`new wildcard-exposed subpath '${subpath}' added silently; declare explicitly or move out of @icode-teams/plugin-sdk`)
    }
  }
  for (const subpath of baseline.wildcardExposedSubpaths) {
    if (!actualWildcardSubpaths.has(subpath)) {
      staleBaselineEntries.push(`wildcardExposedSubpaths '${subpath}' no longer wildcard-exposed; remove from sdk-contract-baseline.json`)
    }
  }

  const baselineBackdoors = new Set(baseline.foundationInternalBackdoors)
  const actualBackdoors = new Set(actual.foundationInternalBackdoors)
  for (const item of actual.foundationInternalBackdoors) {
    if (!baselineBackdoors.has(item)) {
      regressions.push(`new foundation->internal domain backdoor '${item}' is forbidden`)
    }
  }
  for (const item of baseline.foundationInternalBackdoors) {
    if (!actualBackdoors.has(item)) {
      staleBaselineEntries.push(`foundationInternalBackdoors '${item}' has been resolved; remove from sdk-contract-baseline.json`)
    }
  }

  const allFiles = new Set([...Object.keys(baseline.files), ...Object.keys(actual.files)])
  for (const file of [...allFiles].sort()) {
    const baseRules = baseline.files[file] ?? {}
    const actualRules = actual.files[file] ?? {}
    const allRules = new Set([...Object.keys(baseRules), ...Object.keys(actualRules)] as SdkContractViolationRule[])
    for (const rule of [...allRules].sort()) {
      const baseCount = baseRules[rule] ?? 0
      const actualCount = actualRules[rule] ?? 0
      if (actualCount > baseCount) {
        const samples = findings
          .filter(item => item.file === file && item.rule === rule)
          .slice(0, 3)
          .map(item => `${item.line ? `L${item.line}:` : ''}${item.detail}`)
          .join('; ')
        regressions.push(`${file} [${rule}]: ${actualCount} violation(s) exceeds baseline ${baseCount} (${samples})`)
      } else if (actualCount < baseCount) {
        staleBaselineEntries.push(`${file} [${rule}]: decreased from ${baseCount} to ${actualCount}; tighten sdk-contract-baseline.json`)
      }
    }
  }

  if (sdkSources) {
    const allRuntimeFiles = new Set([...Object.keys(baseline.runtimeStatements), ...Object.keys(actual.runtimeStatements)])
    for (const file of [...allRuntimeFiles].sort()) {
      const baseCount = baseline.runtimeStatements[file] ?? 0
      const actualCount = actual.runtimeStatements[file] ?? 0
      if (actualCount > baseCount) {
        regressions.push(`${file} [runtime-budget]: ${actualCount} runtime statement(s) exceeds ceiling ${baseCount}`)
      } else if (actualCount < baseCount) {
        staleBaselineEntries.push(`${file} [runtime-budget]: decreased from ${baseCount} to ${actualCount}; tighten sdk-contract-baseline.json`)
      }
    }
  }

  return { regressions, staleBaselineEntries }
}

function consumerOwnerForPath(relPath: string): string {
  const parts = relPath.split('/')
  if (parts[0] === 'business' && parts.length >= 3) return `${parts[0]}/${parts[1]}/${parts[2]}`
  if (parts[0] === 'packages' && parts.length >= 2) return `${parts[0]}/${parts[1]}`
  return parts[0] ?? relPath
}

export function auditSdkSubpathConsumers(
  sdkPackageName: string,
  subpaths: readonly string[],
  mainSources: ReadonlyMap<string, string>,
  externalSources: ReadonlyMap<string, string>,
): SdkConsumerAuditEntry[] {
  const scan = (sources: ReadonlyMap<string, string>): Map<string, Set<string>> => {
    const map = new Map<string, Set<string>>()
    for (const [file, source] of sources) {
      if (file.startsWith('packages/plugin-sdk/')) continue
      const owner = consumerOwnerForPath(file)
      for (const { specifier } of sourceReferences(file, source)) {
        if (!specifier.startsWith(`${sdkPackageName}/`)) continue
        const sub = `./${specifier.slice(sdkPackageName.length + 1)}`
        let set = map.get(sub)
        if (!set) {
          set = new Set<string>()
          map.set(sub, set)
        }
        set.add(owner)
      }
    }
    return map
  }

  const mainMap = scan(mainSources)
  const extMap = scan(externalSources)

  return [...new Set(subpaths)].sort().map(subpath => {
    const mainConsumers = [...(mainMap.get(subpath) ?? [])].sort()
    const externalConsumers = [...(extMap.get(subpath) ?? [])].sort()
    const allConsumers = new Set([...mainConsumers, ...externalConsumers])
    const classification: SdkConsumerAuditEntry['classification'] =
      allConsumers.size === 0
        ? 'unused'
        : allConsumers.size === 1
          ? 'single-consumer'
          : externalConsumers.length === 0
            ? 'main-only'
            : 'cross-repo'
    return { subpath, mainConsumers, externalConsumers, classification }
  })
}

export function resolveSdkSubpathsFromSources(sdkSources: ReadonlyMap<string, string>, sdkRootPrefix = 'packages/plugin-sdk/'): string[] {
  const pkgRaw = sdkSources.get(`${sdkRootPrefix}package.json`)
  if (!pkgRaw) return []
  const pkg = JSON.parse(pkgRaw) as { exports?: unknown }
  const files = [...sdkSources.keys()]
    .filter(file => file.startsWith(`${sdkRootPrefix}src/`))
    .map(file => `./${posix.relative(sdkRootPrefix, file)}`)
  const plan = inspectSdkExports(pkg.exports, files)
  return [...plan.names].sort()
}
