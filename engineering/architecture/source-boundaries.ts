// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile } from 'node:fs/promises'
import { posix, resolve } from 'node:path'
import { isBuiltin } from 'node:module'
import ts from 'typescript'
import internalPackagesPolicy from './internal-packages-policy.json' with { type: 'json' }
import sdkNode from './sdk-node-policy.json' with { type: 'json' }

export const responsibilityOwners = ['business', 'framework', 'operations', 'observability', 'engineering', 'console'] as const
const excludedDirectories = new Set(['tests', 'docs', 'node_modules', 'dist', 'coverage'])
const excludedSourcePrefixes = ['business/third-party/']

const installationAssemblies = new Set([
  'framework/client/core/src/runtime.ts',
  'framework/client/core/src/entry/client-core.ts',
  'framework/client/daemon/src/runtime.ts',
  'framework/client/daemon/src/entry/client-daemon.ts',
  'framework/service/business-host/src/runtime/server.ts',
])

export async function collectResponsibilitySources(root: string): Promise<Map<string, string>> {
  const sources = new Map<string, string>()
  const visit = async (directory: string) => {
    for (const entry of await readdir(resolve(root, directory), { withFileTypes: true })) {
      const file = posix.join(directory, entry.name)
      if (excludedSourcePrefixes.some(prefix => file === prefix || file.startsWith(prefix))) continue
      if (entry.isDirectory()) {
        if (!excludedDirectories.has(entry.name)) await visit(file)
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        sources.set(file, await readFile(resolve(root, file), 'utf8'))
      }
    }
  }
  for (const owner of responsibilityOwners) await visit(owner)
  return new Map([...sources].sort(([a], [b]) => a.localeCompare(b)))
}

function unwrapExpression(node: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
    node = node.expression
  }
  return node
}

export function stringLiteralValue(node: ts.Node | undefined): string | undefined {
  const value = node && unwrapExpression(node)
  return value && ts.isStringLiteralLike(value) ? value.text : undefined
}

function isModuleCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false
  const callee = unwrapExpression(node.expression)
  return callee.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(callee) && callee.text === 'require'
}

export interface SourceReference { specifier: string; typeOnly: boolean; reexport?: true }
export function sourceReferences(file: string, source: string): SourceReference[] {
  const result: SourceReference[] = []
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      const typeOnly = Boolean(clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings)
        && bindings.elements.length > 0 && bindings.elements.every(item => item.isTypeOnly)))
      result.push({ specifier: node.moduleSpecifier.text, typeOnly })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const typeOnly = node.isTypeOnly || Boolean(node.exportClause && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0 && node.exportClause.elements.every(item => item.isTypeOnly))
      result.push({ specifier: node.moduleSpecifier.text, typeOnly, reexport: true })
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      result.push({ specifier: node.argument.literal.text, typeOnly: true })
    } else if (isModuleCall(node)) {
      const specifier = stringLiteralValue(node.arguments[0])
      if (specifier !== undefined) result.push({ specifier, typeOnly: false })
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) {
      result.push({ specifier: node.moduleReference.expression.text, typeOnly: node.isTypeOnly })
    }
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  return result
}

export function isPublicSourceContract(file: string): boolean {
  return file.split('/').some(part => part === 'contracts' || part.endsWith('-contracts'))
    || /(?:^|\/)contract(?:\/|\.[cm]?[jt]sx?$)/.test(file)
    || file === 'framework/shared/http/request-contract.ts'
    || file.startsWith('framework/client/shared/extension-type/')
    || file === 'framework/shared/cli/cli.ts'
    || file.startsWith('framework/shared/ports/')
}

const collaborationCluster = new Set(['team-collaboration', 'collaboration-workflow'])
const businessExternalContractPrefixes = [
  'framework/shared/plugin-contracts/',
  'framework/shared/cli/',
  'framework/shared/hook-delivery/',
  'framework/shared/http/',
  'framework/shared/scm/',
  'framework/client/ui/src/contracts/',
] as const

export function restrictedSdkTarget(file: string, specifier: string): string | undefined {
  const relative = specifier.startsWith('.')
  const normalized = relative ? posix.join(posix.dirname(file), specifier) : posix.normalize(specifier)
  const path = normalized.replace(/\/$/, '').replace(/\.[cm]?[jt]s$/, '')
  if (relative) {
    if (path === posix.dirname(sdkNode.aggregateFile)) return sdkNode.aggregateFile
    const target = path + '.ts'
    if (target === sdkNode.aggregateFile || target === sdkNode.scannerFile || target === sdkNode.scannerImplementation) return target
  } else {
    if (sdkNode.aggregateImports.includes(path)) return sdkNode.aggregateFile
    if (path === sdkNode.scannerImport) return sdkNode.scannerFile
  }
}

export function scannerImportGuidance(file: string): string {
  return sdkNode.scannerServices.includes(file)
    ? `请通过 ${sdkNode.scannerImport} 引用凭据扫描器。`
    : sdkNode.scannerMessage
}

function sdkNodeImportError(file: string, specifier: string): string | undefined {
  const target = restrictedSdkTarget(file, specifier)
  if (target === sdkNode.aggregateFile) return sdkNode.aggregateMessage
  if (target !== sdkNode.scannerFile) return
  if (specifier !== sdkNode.scannerImport || !sdkNode.scannerServices.includes(file)) return scannerImportGuidance(file)
}

type InternalPackageEntry = { dir: string; allowedConsumers: readonly string[]; contractSubpaths: readonly string[] }
const internalPackages = internalPackagesPolicy.packages as Record<string, InternalPackageEntry>

function parseInternalPackageSpecifier(specifier: string): { pkgName: string; subpath: string; entry: InternalPackageEntry } | undefined {
  for (const [pkgName, entry] of Object.entries(internalPackages)) {
    if (specifier === pkgName) return { pkgName, subpath: '', entry }
    if (specifier.startsWith(`${pkgName}/`)) return { pkgName, subpath: specifier.slice(pkgName.length + 1), entry }
  }
  return undefined
}

function isAllowedInternalConsumer(file: string, entry: InternalPackageEntry): boolean {
  if (file.startsWith(`${entry.dir}/`)) return true
  return entry.allowedConsumers.some(prefix => file === prefix || file.startsWith(`${prefix}/`))
}

export function isPureInternalPackageContract(file: string, specifier: string): boolean {
  const parsedInternal = parseInternalPackageSpecifier(specifier)
  return Boolean(
    parsedInternal
    && isAllowedInternalConsumer(file, parsedInternal.entry)
    && parsedInternal.entry.contractSubpaths.includes(parsedInternal.subpath),
  )
}

function internalPackageImportError(file: string, specifier: string): string | undefined {
  const parsed = parseInternalPackageSpecifier(specifier)
  if (!parsed) {
    if (specifier.startsWith('@icode-teams/internal-')) {
      return `unregistered internal package ${specifier}; register allowed consumers in engineering/architecture/internal-packages-policy.json`
    }
    return undefined
  }
  if (!isAllowedInternalConsumer(file, parsed.entry)) {
    return `${parsed.pkgName} is an internal domain package restricted to ${parsed.entry.allowedConsumers.join(', ')}`
  }
  return undefined
}

const businessArea = (file: string) => /^business\/(foundation|domain|shared)\/([^/]+)\/(.*)$/.exec(file)

export function sourceOwnershipViolations(file: string, source: string): string[] {
  const violations: string[] = []
  const business = businessArea(file)
  const publicContract = isPublicSourceContract(file)
  if (business && /^src\/client\//.test(business[3]!) && source.includes('/api/telemetry')) violations.push(`${file}: browser plugin must use the shared browser telemetry API`)
  if ((file.startsWith('console/') || /^operations\/(?:devices|applications)\/(?:deployment\/)?src\/(?!runtime\/)/.test(file))
    && /\bICODE_PG_|\bPgConnection|\bpgStatus\b/.test(source)) violations.push(`${file}: Control must observe business persistence through Service APIs`)
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (publicContract && isModuleCall(node) && stringLiteralValue(node.arguments[0]) === undefined) {
      violations.push(`${file}: pure contract must not import a computed runtime module`)
    }
    if (business && ts.isCallExpression(node) && /^(?:console\.(?:log|info|warn|error|debug|trace)|process\.(?:stdout|stderr)\.write)$/.test(node.expression.getText(syntax))) {
      violations.push(`${file}: plugin logs must use the host Logger`)
    }
    if (business && ts.isPropertyAccessExpression(node) && /^document\.(?:head|documentElement)$/.test(node.getText(syntax))) violations.push(`${file}: plugin UI must not inject global styles`)
    if (business && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
      && /(?:<style\b|document\.(?:head|documentElement))/.test(node.text)) violations.push(`${file}: plugin UI must not inject global styles`)
    if (publicContract && !business && (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
      && ['UserSummary', 'UserGroup', 'UserGroupMember', 'GroupRecord', 'GroupMemberRecord', 'DirectoryUser', 'BusinessSession'].includes(node.name.text)) {
      violations.push(`${file}: ${node.name.text} belongs to its business plugin contract`)
    }
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  for (const { specifier, typeOnly } of sourceReferences(file, source)) {
    const sdkError = sdkNodeImportError(file, specifier)
    if (sdkError) {
      violations.push(`${file}: ${specifier} — ${sdkError}`)
      continue
    }
    const internalPkgError = internalPackageImportError(file, specifier)
    if (internalPkgError) {
      violations.push(`${file}: ${specifier} — ${internalPkgError}`)
      continue
    }
    if (specifier === 'pg' && !file.startsWith('engineering/testing/')
      && !['framework/service/business-host/src/database/pg.ts', 'operations/applications/deployment/install/business/database.ts']
        .includes(file)) violations.push(`${file}: database infrastructure belongs to the Service Host`)
    if ((specifier === 'tar' || specifier.startsWith('tar/')) && !file.startsWith('engineering/testing/')
      && ![
        'framework/shared/archive/safe-tar.ts',
        'engineering/release/src/npm-artifacts.ts',
        'engineering/release/src/docker-image-archive.ts',
        'engineering/release/src/registry-mirror-sync.ts',
        'engineering/release/assemble-bootstrap-cli.ts',
        'engineering/release/build/client-process-runners.ts',
        'engineering/release/registry/plugins/verdaccio-teams-publish-guard/index.cjs',
      ].includes(file)) violations.push(`${file}: archive operations must use framework/shared/archive/safe-tar.ts`)
    if ((specifier === 'ws' || specifier.startsWith('ws/')) && !file.startsWith('engineering/testing/')
      && ![
        'framework/client/gateway/src/client-event-hub.ts',
        'framework/shared/native-relay/native-relay.ts',
      ].includes(file)) violations.push(`${file}: WebSocket servers and relays must use the bounded framework transport seams`)
    const isPureSdkContract = specifier === '@icode-teams/plugin-sdk/host'
      || specifier.startsWith('@icode-teams/plugin-sdk/host/')
      || specifier === '@icode-teams/plugin-sdk/foundation'
      || specifier.startsWith('@icode-teams/plugin-sdk/foundation/')
    const parsedInternal = parseInternalPackageSpecifier(specifier)
    const isPureInternalContract = Boolean(
      parsedInternal
      && isAllowedInternalConsumer(file, parsedInternal.entry)
      && parsedInternal.entry.contractSubpaths.includes(parsedInternal.subpath),
    )
    if (publicContract && !specifier.startsWith('.') && !isPureSdkContract && !isPureInternalContract) violations.push(`${file}: pure contract must not import external runtime ${specifier}`)
    if (!specifier.startsWith('.')) continue
    const target = posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.[cm]?jsx?$/, '.ts')
    if ((business || publicContract) && !responsibilityOwners.some(owner => target.startsWith(`${owner}/`))) {
      violations.push(`${file} -> ${target}: forbidden dependency outside recognized source owners`)
      continue
    }
    let reason: string | undefined
    const targetBusiness = businessArea(target)
    if (publicContract && !isPublicSourceContract(target)
      && !(file === 'engineering/release/contracts/plugin-release-validation.ts'
        && ['framework/shared/plugin-validation/declarations.ts', 'framework/shared/plugin-validation/object-storage.ts'].includes(target))) reason = 'a public contract must not depend on an implementation'
    else if (business) {
      if (targetBusiness) {
        const same = business[1] === targetBusiness[1] && business[2] === targetBusiness[2]
        if (business[1] === 'foundation' && targetBusiness[1] === 'domain') reason = 'foundation business must not depend on domain business'
        else if (business[1] === 'shared' || targetBusiness[1] === 'shared') reason = 'business/shared is retired; consume @icode-teams/plugin-sdk or plugin-local modules'
        else if (!same && targetBusiness[1] === 'domain' && !(business[1] === 'domain' && collaborationCluster.has(business[2]!) && collaborationCluster.has(targetBusiness[2]!) && /^contracts\//.test(targetBusiness[3]!) && isPublicSourceContract(target))) reason = 'business plugins do not import another domain plugin implementation'
        else if (!same && targetBusiness[1] === 'foundation' && !isPublicSourceContract(target)) reason = 'cross-plugin dependencies consume public contracts'
        const sourceSide = /^src\/(client|service)\//.exec(business[3]!)?.[1]
        const targetSide = /^src\/(client|service)\//.exec(targetBusiness[3]!)?.[1]
        if (same && sourceSide && targetSide && sourceSide !== targetSide) reason = 'business client and service implementations communicate through contracts'
        else if (same && ((/^src\/management\//.test(business[3]!) && Boolean(targetSide)) || (Boolean(sourceSide) && /^src\/management\//.test(targetBusiness[3]!)))) {
          reason = 'plugin management adapters are isolated from plugin client and service implementations'
        }
      } else if (isPublicSourceContract(target)) {
        if (!businessExternalContractPrefixes.some(prefix => target.startsWith(prefix))) {
          reason = 'business plugins consume only public host and UI plugin contracts'
        }
      } else if (!(target === 'framework/shared/file-lock/file-lock.ts' && business[1] === 'domain')
        && target !== 'framework/shared/async-control/async-control.ts'
        && !(target === 'framework/shared/atomic-file/permissions.ts' && business[1] === 'domain' && !/^src\/client\/ui\//.test(business[3]!))
        && !(target === 'framework/shared/shutdown/process-tree.ts' && business[1] === 'domain' && !/^src\/client\/ui\//.test(business[3]!))
        && !(target === 'framework/shared/shutdown/child-stdin.ts' && business[1] === 'domain' && !/^src\/client\/ui\//.test(business[3]!))
        && !(file === 'business/foundation/account-access/src/client/content-cache.ts' && target === 'framework/shared/http/content-file.ts')
        && !(target.startsWith('framework/shared/scm/') && target !== 'framework/shared/scm/contract.ts' && ['code-attribution', 'scm-platform'].includes(business[2]!))
        && !(sdkNode.scannerServices.includes(file) && target === sdkNode.scannerImplementation)
        && target !== 'observability/telemetry/src/adapters/browser/telemetry.ts') reason = 'business plugins consume public host contracts, not host or Core private implementations'
    }
    if (!reason && targetBusiness && targetBusiness[1] === 'foundation' && /^src\/management\//.test(targetBusiness[3]!)
      && !file.startsWith('console/src/assembly/')
      && !(business && business[1] === targetBusiness[1] && business[2] === targetBusiness[2] && /^src\/management\//.test(business[3]!))) {
      reason = 'foundation plugin management adapters may only be consumed by console/src/assembly/'
    }
    if (!reason && file.startsWith('console/') && target.startsWith('business/')) {
      const foundationPublicType = typeOnly && targetBusiness?.[1] === 'foundation' && isPublicSourceContract(target)
      const assemblyManagementAdapter = file.startsWith('console/src/assembly/')
        && targetBusiness?.[1] === 'foundation' && /^src\/management\//.test(targetBusiness[3]!)
      if (!foundationPublicType && !assemblyManagementAdapter) {
        reason = 'Control consumes only type-only foundation business contracts, and wires foundation management adapters exclusively in console/src/assembly/'
      }
    }
    if (file.startsWith('observability/') && target === 'console/contracts/audit.ts') {
      reason = 'observability routes must not depend on Control audit contracts; inject an export callback at Control assembly'
    }
    if (file.startsWith('framework/shared/') && !target.startsWith('framework/shared/') && !isPublicSourceContract(target)
      && !(file === 'framework/shared/plugin-isolation/plugin-worker.ts' && target === 'observability/telemetry/src/adapters/worker-observation.ts')) {
      reason = 'shared framework capabilities consume public contracts, not host, business or process implementations'
    }
    if (file.startsWith('framework/client/ui/') && !target.startsWith('framework/client/ui/') && !isPublicSourceContract(target)
      && target !== 'framework/client/shared/local-state/local-state.ts'
      && target !== 'framework/shared/async-control/async-control.ts'
      && !(file === 'framework/client/ui/src/app.tsx' && ['observability/telemetry/src/adapters/browser/telemetry.ts', 'observability/diagnostics/ui/client/views/diagnostics.ts'].includes(target))
      && !(file === 'framework/client/ui/src/startup-app.tsx' && target === 'observability/telemetry/src/adapters/browser/telemetry.ts')) {
      reason = 'browser UI consumes portable public capabilities, not native runtime implementations'
    }
    const sourceProcess = /^framework\/client\/(core|daemon|gateway|cli)\/src\//.exec(file)?.[1]
    const targetProcess = /^framework\/client\/(core|daemon|gateway|cli|ui)\/src\//.exec(target)?.[1]
    if (sourceProcess && !isPublicSourceContract(target)
      && (target.startsWith('framework/service/') || targetProcess && sourceProcess !== targetProcess
        && !(sourceProcess === 'gateway' && target === 'framework/client/ui/src/styles.ts'))) {
      reason = 'client processes consume public process contracts, not another runtime implementation'
    }
    if ((/^framework\/client\/(?:application|installation|plugins|updates|integrations|shared)\//.test(file)
      || file.startsWith('framework/service/')) && /^framework\/client\/(?:core|daemon|gateway|ui|cli)\/src\//.test(target)
      && !isPublicSourceContract(target) && target !== 'framework/client/cli/src/installed-management.ts') {
      reason = 'shared client and Service capabilities consume process contracts, not private runtime implementations'
    }
    if (target === 'framework/service/business-host/src/database/pg.ts' && !file.startsWith('engineering/testing/')
      && !['framework/service/business-host/src/database/pg-config.ts', 'framework/service/business-host/src/runtime/server.ts', 'framework/service/business-host/src/database/plugin-database.ts'].includes(file)) reason = 'database infrastructure belongs to the Service Host'
    if (target === 'framework/service/business-host/src/database/pg-config.ts' && file !== 'framework/service/business-host/src/runtime/index.ts') reason = 'database configuration belongs to the Service Host runtime entry'
    if (reason && business && target === sdkNode.scannerImplementation) reason = scannerImportGuidance(file)
    if (reason) violations.push(`${file} -> ${target}: ${reason}`)
  }
  return violations
}

export function responsibilityViolations(file: string, source: string): string[] {
  const violations: string[] = []
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  if (file.startsWith('operations/applications/deployment/src/routes/')) {
    for (const { specifier } of sourceReferences(file, source)) {
      if (/\/(?:admin\/deployments|delivery\/deployment-query)\.(?:js|ts)$/.test(specifier)) {
        violations.push(`${file}: deployment routes consume the public admin service and leave history reads inside its queue`)
      }
    }
  }
  if (file.startsWith('operations/applications/src/routes/')) {
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'configDesired') {
        violations.push(`${file}: config revision and persistence changes belong to the runtime config command`)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file.startsWith('console/src/ui/')) {
    const ownerFunctions = new Set(['renderTraces', 'renderEvidence', 'renderCommittedOperations', 'showDeploymentPreview', 'startDeploymentPreview', 'renderServerBatch', 'renderWithdrawal'])
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name && ownerFunctions.has(node.name.text)
        || (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
          && [...ownerFunctions].some(name => new RegExp(`\\bfunction\\s+${name}\\s*\\(`).test(node.text))) {
        violations.push(`${file}: complete feature pages belong to deployment, publication and observation; Console assembles them`)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file === 'console/src/routes/identity.ts') {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && ['/api/nodes/enroll', '/api/nodes/register'].includes(node.text)) {
        violations.push(`${file}: device registration belongs to devices, not management identity`)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file.startsWith('framework/')) {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && (node.text === 'account-access' || node.text === 'auth-management')) {
        violations.push(`${file}: framework must discover identity and remote delegation capabilities from plugin manifests, not hardcode '${node.text}'`)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file.startsWith('framework/client/core/src/extensions/')) {
    for (const reference of sourceReferences(file, source)) {
      if (['node:fs', 'node:fs/promises', 'fs', 'fs/promises'].includes(reference.specifier)) {
        violations.push(`${file}: extension hosts delegate installation and inventory persistence to the client installation capability`)
      }
    }
  }
  if (file.startsWith('framework/client/daemon/src/')) {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && ['platform.json', 'recovery-operations.json', 'recovery-events.ndjson'].includes(node.text)) {
        violations.push(`${file}: update persistence belongs to client updates and rescue evidence persistence belongs to observation (${node.text})`)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file.startsWith('operations/applications/src/routes/')) {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && node.text === '/api/node/uninstall') {
        violations.push(`${file}: device lifecycle commands belong to devices, not application operation routes`)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file.startsWith('operations/')) {
    const writers = (specifier: string): ReadonlySet<string> => {
      const target = posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.[cm]?[jt]sx?$/, '.js')
      if (target === 'engineering/release/src/npm-release-catalog.js') return new Set(['commitNpmReleaseCatalog'])
      if (target === 'engineering/release/src/artifact-archive.js') return new Set(['signedArchiveUrl', 'verifyArchiveUrl'])
      if (file.startsWith('operations/applications/deployment/src/') && target === 'engineering/release/src/npm-artifact-export.js') return new Set(['exportNpmArtifact', 'exportNpmToolPayload'])
      return new Set()
    }
    const reject = (specifier: string, names?: readonly string[]): void => {
      const protectedNames = writers(specifier)
      if (protectedNames.size && (!names || names.some(name => protectedNames.has(name)))) {
        violations.push(`${file}: publication writes and download signing belong to engineering; consume named read capabilities (${specifier})`)
      }
    }
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const clause = node.importClause, bindings = clause?.namedBindings
        reject(node.moduleSpecifier.text, !clause?.name && bindings && ts.isNamedImports(bindings)
          ? bindings.elements.map(item => (item.propertyName ?? item.name).text) : undefined)
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        reject(node.moduleSpecifier.text, node.exportClause && ts.isNamedExports(node.exportClause)
          ? node.exportClause.elements.map(item => (item.propertyName ?? item.name).text) : undefined)
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        reject(node.argument.literal.text, node.qualifier ? [ts.isIdentifier(node.qualifier) ? node.qualifier.text : node.qualifier.right.text] : undefined)
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
        && node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) {
        reject(node.moduleReference.expression.text)
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
        const argument = node.arguments[0]
        if (argument && ts.isStringLiteralLike(argument)) reject(argument.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  if (file.startsWith('framework/client/ui/')) {
    for (const node of syntax.statements) {
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'ExtensionState') {
        violations.push(`${file}: installed extension state belongs to client plugin installation, separately from UI declarations`)
      }
    }
  }
  const telemetryFactories = new Set<string>()
  for (const node of syntax.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier)) continue
    const bindings = node.importClause?.namedBindings
    const target = posix.normalize(posix.join(posix.dirname(file), node.moduleSpecifier.text))
    if (!target.startsWith('observability/') || !bindings || !ts.isNamedImports(bindings)) continue
    for (const item of bindings.elements) if ((item.propertyName ?? item.name).text === 'setupTelemetry') telemetryFactories.add(item.name.text)
  }
  if (!file.startsWith('observability/')) {
    const visit = (node: ts.Node): void => {
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === 'ReturnType') {
        const input = node.typeArguments?.[0]
        const selection = node.parent
        const member = ts.isTypeReferenceNode(selection) ? selection.typeArguments?.[1] : undefined
        if (ts.isTypeReferenceNode(selection) && ts.isIdentifier(selection.typeName) && selection.typeName.text === 'Pick'
          && member && ts.isLiteralTypeNode(member) && ts.isStringLiteralLike(member.literal) && member.literal.text === 'observe'
          && input && ts.isTypeQueryNode(input) && ts.isIdentifier(input.exprName) && telemetryFactories.has(input.exprName.text)) {
          violations.push(`${file}: telemetry consumers must name the public capability, not derive it from setupTelemetry`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(syntax)
  }
  for (const { specifier } of sourceReferences(file, source)) {
    const browser = file.startsWith('framework/client/ui/') || file.includes('/ui/') || /\/ui\.[cm]?[jt]sx?$/.test(file)
      || file.startsWith('framework/client/shared/local-state/')
    if (browser && isBuiltin(specifier)) {
      violations.push(`${file}: browser code must not import Node module ${specifier}`)
      continue
    }
    if (!specifier.startsWith('.')) continue
    const target = posix.normalize(posix.join(posix.dirname(file), specifier))
    const implementation = target.includes('/src/') && !target.includes('/contracts/')
    let reason: string | undefined
    const sourceProcess = /^framework\/client\/(core|daemon|gateway|ui|cli)\//.exec(file)?.[1]
    const targetProcess = /^framework\/client\/(core|daemon|gateway|ui|cli)\//.exec(target)?.[1]
    const staticUiAssembly = file === 'framework/client/gateway/src/server.ts'
      && /^framework\/client\/ui\/src\/styles\.(?:ts|js)$/.test(target)
    if (sourceProcess && targetProcess && sourceProcess !== targetProcess && !target.includes('/contracts/') && !staticUiAssembly) {
      reason = 'client processes collaborate through public contracts and transport, not another process implementation'
    } else if ((/^framework\/client\/(?:core|daemon)\/src\//.test(file) || file.startsWith('framework/service/business-host/src/'))
      && target.startsWith('operations/') && implementation && !installationAssemblies.has(file)) {
      reason = 'framework mechanisms consume installation and management contracts; named product assembly connects operations implementations'
    } else if (['framework/client/plugins/src/bundle-host.ts', 'framework/client/plugins/src/validation-host.ts'].includes(file)
      && target.replace(/\.ts$/, '.js') === 'framework/client/plugins/src/installation-services.js') {
      reason = 'plugin hosts consume injected installation contracts; client application assembly selects the installation writer'
    } else if ((file.startsWith('framework/client/updates/') || file.startsWith('framework/client/plugins/') || file.startsWith('framework/client/installation/'))
      && target.startsWith('operations/')) {
      reason = 'client installation and update capabilities do not depend on fleet deployment implementation or models'
    } else if (file.startsWith('framework/client/integrations/control/') && target.startsWith('business/')) {
      reason = 'Control integration consumes public business projections supplied by client assembly'
    } else if (file.startsWith('framework/') && target.startsWith('console/')) {
      reason = 'framework does not depend on Control console contracts or state'
    } else if (file.startsWith('framework/') && target.startsWith('business/')) {
      reason = 'framework mechanisms do not depend on business plugins'
    } else if (sourceProcess && target.startsWith('operations/applications/deployment/contracts/')) {
      reason = 'client process and UI layers do not consume deployment administration contracts'
    } else if (file.startsWith('operations/') && ['framework/client/core/', 'framework/client/daemon/', 'framework/client/gateway/'].some(prefix => target.startsWith(prefix))
      && implementation) {
      reason = 'operations invokes public client capabilities, not process implementation'
    } else if (!file.startsWith('console/') && target.startsWith('console/src/')) reason = 'consume public console contracts, not private composition state'
    else if (file.split('/').includes('contracts') && implementation) reason = 'a public contract must not depend on an implementation'
    else if (file.startsWith('business/') && target.startsWith('operations/')) reason = 'business configuration consumes framework value contracts, not management state'
    else if (file.startsWith('business/') && target.startsWith('observability/') && implementation) reason = 'business pages consume host-provided observation, not its implementation'
    else if (file.startsWith('framework/client/ui/src/') && file !== 'framework/client/ui/src/app.tsx'
      && target.startsWith('observability/') && implementation
      && !(file === 'framework/client/ui/src/startup-app.tsx' && target.replace(/\.ts$/, '.js') === 'observability/telemetry/src/adapters/browser/telemetry.js')) reason = 'UI mechanisms consume browser capabilities connected by application assembly'
    else if (file.startsWith('operations/') && file.includes('/ui/') && target.startsWith('observability/') && implementation)
      reason = 'management pages consume the public browser observation capability'
    else if ((file === 'operations/applications/src/routes/operations.ts' || file === 'operations/devices/src/routes/fleet.ts')
      && target.startsWith('observability/')) reason = 'management routes retain management facts; observation queries belong to observation or console composition'
    else if ((file.startsWith('operations/applications/deployment/install/') || file.startsWith('framework/client/installation/')) &&
      (target === 'framework/client/cli/src/registry.js' || target.startsWith('framework/client/cli/src/management/') || target === 'framework/service/business-host/src/database/pg-url.js'))
      reason = 'installers consume the public management entry and shared database URL contract'
    else if ((file.startsWith('operations/') || file.startsWith('framework/client/installation/') || file.startsWith('framework/client/updates/')) && ['engineering/release/src/release-plan.js', 'engineering/release/src/release-policy.js', 'engineering/release/src/client-platform.js'].includes(target))
      reason = 'deployment owns target selection and environment policy; engineering exposes canonical published formats and pure validation'
    else if (file.startsWith('operations/') && target.startsWith('business/')) reason = 'device/application management receives business projections through composition'
    else if (file.startsWith('observability/') && target.startsWith('operations/')) reason = 'observation receives record identity and query inputs, not management models'
    else if (file.startsWith('observability/') && (target.startsWith('business/') || target.startsWith('engineering/'))) reason = 'observation does not depend on business or engineering modules'
    else if (file.startsWith('observability/telemetry/') && target.startsWith('console/')) reason = 'telemetry core does not depend on Control console contracts'
    else if ((file === 'framework/shared/plugin-contracts/declarations.ts' || file === 'framework/shared/plugin-validation/runtime-policy.ts')
      && target.startsWith('operations/')) reason = 'generic runtime declarations and validation must own their minimal inputs'
    else if (file.startsWith('engineering/release/contracts/') && target.startsWith('operations/')) reason = 'published delivery formats belong to engineering'
    else if (file === 'framework/shared/plugin-isolation/isolated-plugin.ts' && target.startsWith('observability/')) reason = 'shared isolation consumes injected observation capabilities'
    else if (file === 'framework/shared/plugin-isolation/plugin-worker.ts' && target.startsWith('observability/')
      && target.replace(/\.ts$/, '.js') !== 'observability/telemetry/src/adapters/worker-observation.js') reason = 'Worker bootstrap connects the named observation adapter, not its encoding internals'
    if (reason) violations.push(`${file} -> ${target}: ${reason}`)
  }
  return violations
}

export function moduleCycles(sources: ReadonlyMap<string, string>, includeTypes = true): string[][] {
  const targetOf = (file: string, specifier: string): string | undefined => {
    if (!specifier.startsWith('.')) return undefined
    const target = posix.normalize(posix.join(posix.dirname(file), specifier))
    const stem = target.replace(/\.[cm]?jsx?$/, '')
    return [target, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${target}/index.ts`, `${target}/index.tsx`]
      .find(candidate => sources.has(candidate))
  }
  const edges = new Map([...sources].map(([file, source]) => [file, new Set(sourceReferences(file, source)
    .filter(item => includeTypes || !item.typeOnly).flatMap(item => {
      const target = targetOf(file, item.specifier)
      return target === undefined ? [] : [target]
    }))]))
  let sequence = 0
  const index = new Map<string, number>(), low = new Map<string, number>()
  const stack: string[] = [], active = new Set<string>(), cycles: string[][] = []
  const visit = (file: string): void => {
    index.set(file, sequence); low.set(file, sequence++)
    stack.push(file); active.add(file)
    for (const target of edges.get(file)!) {
      if (!index.has(target)) { visit(target); low.set(file, Math.min(low.get(file)!, low.get(target)!)) }
      else if (active.has(target)) low.set(file, Math.min(low.get(file)!, index.get(target)!))
    }
    if (low.get(file) !== index.get(file)) return
    const component: string[] = []
    let member: string
    do { member = stack.pop()!; active.delete(member); component.push(member) } while (member !== file)
    if (component.length > 1 || edges.get(file)!.has(file)) cycles.push(component.sort())
  }
  for (const file of [...sources.keys()].sort()) if (!index.has(file)) visit(file)
  return cycles.sort((a, b) => a[0]!.localeCompare(b[0]!))
}

export function sourceBoundaryViolations(file: string, source: string): string[] {
  return [...sourceOwnershipViolations(file, source), ...responsibilityViolations(file, source)]
}
