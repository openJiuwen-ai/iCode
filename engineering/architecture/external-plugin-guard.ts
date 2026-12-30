// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile } from 'node:fs/promises'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { checkedApiTokenScopeDeclarations } from '../../framework/shared/plugin-contracts/api-tokens.js'
import type { PluginScope } from '../../framework/shared/plugin-contracts/declarations.js'
import { checkedPluginExtensionsDeclaration, checkThirdPartyExtensionsDeclaration } from '../../framework/shared/plugin-contracts/extensions.js'
import { checkedPluginSchema } from '../../framework/shared/plugin-validation/database-schema.js'
import {
  checkedActivationPolicy,
  checkedDependencyDeclarations,
  checkedDispatchActions,
  checkedHostDispatch,
  checkedHostIdentity,
  checkedHostOnlyActions,
  checkedPeerActions,
  checkedPluginCapabilities,
  checkedPluginExtensions,
  checkedRemoteDelegatedActions,
  checkedRemoteDelegation,
  checkedScheduleDeclarations,
  checkedStartupPolicy,
  checkPluginScope,
} from '../../framework/shared/plugin-validation/declarations.js'
import { sourceReferences } from './source-boundaries.js'
import { scanHardcodedWhitelists } from './whitelist-policy.js'

export type ExternalPluginRule =
  | 'manifest'
  | 'third-party-boundary'
  | 'sdk-import'
  | 'style-token'
  | 'whitelist-policy'
  | 'forbidden-pg'
  | 'forbidden-fetch'
  | 'forbidden-dom'

export interface ExternalPluginViolation {
  rule: ExternalPluginRule
  file: string
  line?: number
  message: string
}

export interface ExternalPluginCheckOptions {
  sourceKind?: 'teams' | 'third-party'
  prefix?: string
}

export interface ExternalPluginCheckResult {
  ok: boolean
  pluginId?: string
  violations: ExternalPluginViolation[]
}

const VALID_ID = /^[a-z][a-z0-9-]{0,127}$/
const VALID_PREFIX = /^[a-z][a-z0-9-]{0,62}-$/
const CLIENT_HOST_APIS = new Set(['2', '3', '4', '5', '6'])
const SERVER_HOST_APIS = new Set(['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'])
const HEX_COLOR_PATTERN = /(?<![\w])(?<!\bPR )(?<!\bpr )#[0-9a-fA-F]{3,8}\b/g
const INTERNAL_REPO_SEGMENTS = new Set(['framework', 'business', 'console', 'operations', 'engineering', 'observability'])
const THIRD_PARTY_FORBIDDEN_FIELDS = [
  'hostOnlyActions',
  'hostIdentity',
  'remoteDelegation',
  'remoteDelegatedActions',
  'tools',
  'apiTokenDelegations',
  'github',
  'scm',
  'hostDispatch',
  'credentialIdentity',
  'backgroundJobs',
  'initializationActions',
  'cliScopeResolver',
  'objectStorage',
  'contentStream',
  'clientInstall',
] as const
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git'])
const IGNORED_CHECK_FILES = new Set(['verify.mjs', 'integration.mjs'])

function isUiOrClientSource(file: string): boolean {
  const lower = file.toLowerCase()
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) return true
  if (/(?:^|\/)(?:ui|client)\.[cm]?[jt]sx?$/.test(lower)) return true
  if (/(?:^|\/)src\/client\//.test(lower)) return true
  return false
}

function validateRuntimeBlock(
  role: 'client' | 'service',
  raw: unknown,
  pluginId: string | undefined,
  options: ExternalPluginCheckOptions,
  violations: ExternalPluginViolation[],
): void {
  const file = 'manifest.json'
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    violations.push({ rule: 'manifest', file, message: `${role} declaration must be an object` })
    return
  }
  const block = raw as Record<string, unknown>
  const componentId = role === 'client' ? block.id : block.componentId
  if (typeof componentId !== 'string' || !VALID_ID.test(componentId)) {
    violations.push({ rule: 'manifest', file, message: `${role} requires a valid component identifier` })
  }
  const hostApi = block.hostApi
  const validHostApis = role === 'client' ? CLIENT_HOST_APIS : SERVER_HOST_APIS
  if (typeof hostApi !== 'string' || !validHostApis.has(hostApi)) {
    violations.push({ rule: 'manifest', file, message: `${role} declares unsupported hostApi: ${String(hostApi)}` })
  }
  if (role === 'client') {
    if (typeof block.business !== 'string' || !block.business) {
      violations.push({ rule: 'manifest', file, message: 'client manifest requires a business entry' })
    }
    if (typeof block.contract !== 'string' || !block.contract) {
      violations.push({ rule: 'manifest', file, message: 'client manifest requires a contract entry' })
    }
  } else {
    if (typeof block.entry !== 'string' || !block.entry) {
      violations.push({ rule: 'manifest', file, message: 'service manifest requires an entry' })
    }
    if (typeof block.contract !== 'string' || !block.contract) {
      violations.push({ rule: 'manifest', file, message: 'service manifest requires a contract entry' })
    }
  }

  try {
    checkPluginScope(block.pluginScope as PluginScope | undefined)
    const scope = block.pluginScope as PluginScope | undefined
    if (scope && scope.layer !== 'business') {
      violations.push({ rule: 'manifest', file, message: `${role}.pluginScope.layer must be 'business'` })
    }
    if (role === 'service' && block.featureId !== undefined && scope?.id && block.featureId !== scope.id) {
      violations.push({ rule: 'manifest', file, message: `service.featureId (${String(block.featureId)}) must match pluginScope.id (${scope.id})` })
    }
  } catch (error) {
    violations.push({ rule: 'manifest', file, message: error instanceof Error ? error.message : String(error) })
  }

  const validators: Array<() => unknown> = [
    () => checkedDependencyDeclarations(block.dependencies, typeof componentId === 'string' ? componentId : pluginId ?? role),
    () => checkedPeerActions(block.peerActions),
    () => checkedHostDispatch(block.hostDispatch),
    () => checkedDispatchActions(block.dispatchActions),
    () => checkedHostOnlyActions(block.hostOnlyActions),
    () => checkedPluginCapabilities(block.capabilities),
    () => checkedPluginExtensions(block.extensions),
  ]
  if (role === 'client') {
    validators.push(
      () => checkedStartupPolicy(block.startup),
      () => checkedActivationPolicy(block.activation),
      () => checkedScheduleDeclarations(block.schedules),
    )
  } else if (block.apiTokenScopes !== undefined) {
    validators.push(() => checkedApiTokenScopeDeclarations(block.apiTokenScopes))
  }
  for (const run of validators) {
    try {
      run()
    } catch (error) {
      violations.push({ rule: 'manifest', file, message: error instanceof Error ? error.message : String(error) })
    }
  }

  const sourceKind = options.sourceKind ?? 'teams'
  const effectiveSourceKind = options.sourceKind ?? (block.sourceKind === 'third-party' ? 'third-party' : 'teams')
  const scopeObj = block.pluginScope as PluginScope | undefined
  try {
    const hostOnly = checkedHostOnlyActions(block.hostOnlyActions)
    checkedRemoteDelegatedActions(block.remoteDelegatedActions, { sourceKind: effectiveSourceKind, pluginScope: scopeObj })
    checkedHostIdentity(block.hostIdentity, { sourceKind: effectiveSourceKind, pluginScope: scopeObj, hostOnlyActions: hostOnly })
    checkedRemoteDelegation(block.remoteDelegation, { sourceKind: effectiveSourceKind, pluginScope: scopeObj })
  } catch (error) {
    violations.push({ rule: 'third-party-boundary', file, message: error instanceof Error ? error.message : String(error) })
  }

  if (block.sourceKind !== undefined && sourceKind === 'third-party' && block.sourceKind === 'teams') {
    violations.push({ rule: 'third-party-boundary', file, message: `${role} cannot claim sourceKind 'teams' under a third-party feed` })
  }

  if (role === 'service' && block.database !== undefined) {
    const database = block.database as { schema?: unknown }
    if (!database || typeof database !== 'object' || Array.isArray(database) || typeof database.schema !== 'string') {
      violations.push({ rule: 'manifest', file, message: 'service.database.schema must be a valid schema string' })
    } else {
      try {
        checkedPluginSchema(database.schema)
      } catch (error) {
        violations.push({ rule: 'manifest', file, message: error instanceof Error ? error.message : String(error) })
      }
      if (effectiveSourceKind === 'third-party' && options.prefix && VALID_PREFIX.test(options.prefix)) {
        const schemaPrefix = options.prefix.replace(/-/g, '_')
        if (!database.schema.startsWith(schemaPrefix) || database.schema.length <= schemaPrefix.length) {
          violations.push({
            rule: 'third-party-boundary',
            file,
            message: `third-party service database.schema '${database.schema}' must start with '${schemaPrefix}'`,
          })
        }
      }
    }
  }

  if (effectiveSourceKind === 'third-party') {
    if (sourceKind === 'third-party') {
      if (!options.prefix || !VALID_PREFIX.test(options.prefix)) {
        violations.push({ rule: 'third-party-boundary', file, message: 'third-party plugins require a valid non-empty prefix (e.g. acme-)' })
      } else {
        if (typeof componentId === 'string' && !componentId.startsWith(options.prefix)) {
          violations.push({ rule: 'third-party-boundary', file, message: `${role} componentId '${componentId}' must start with prefix '${options.prefix}'` })
        }
        if (typeof scopeObj?.id === 'string' && !scopeObj.id.startsWith(options.prefix)) {
          violations.push({ rule: 'third-party-boundary', file, message: `${role} pluginScope.id '${scopeObj.id}' must start with prefix '${options.prefix}'` })
        }
      }
    }
    if (block.startup === 'required') {
      violations.push({ rule: 'third-party-boundary', file, message: `third-party ${role} plugin must not declare startup: 'required'` })
    }
    for (const field of THIRD_PARTY_FORBIDDEN_FIELDS) {
      if (block[field] !== undefined) {
        violations.push({ rule: 'third-party-boundary', file, message: `third-party ${role} plugin must not declare privileged field '${field}'` })
      }
    }
    if (block.apiTokenScopes !== undefined) {
      try {
        checkedApiTokenScopeDeclarations(block.apiTokenScopes, {
          sourceKind: 'third-party',
          prefix: options.prefix,
          componentId: typeof componentId === 'string' ? componentId : undefined,
          scopeId: scopeObj?.id,
        })
      } catch (error) {
        violations.push({ rule: 'third-party-boundary', file, message: error instanceof Error ? error.message : String(error) })
      }
    }
    if (block.extensions !== undefined) {
      try {
        const parsedExtensions = checkedPluginExtensionsDeclaration(block.extensions)
        checkThirdPartyExtensionsDeclaration(parsedExtensions, {
          prefix: options.prefix,
          componentId: typeof componentId === 'string' ? componentId : undefined,
          scopeId: scopeObj?.id,
        })
      } catch (error) {
        violations.push({ rule: 'third-party-boundary', file, message: error instanceof Error ? error.message : String(error) })
      }
    }
  } else if (options.prefix) {
    if (!VALID_PREFIX.test(options.prefix)) {
      violations.push({ rule: 'manifest', file, message: `invalid prefix '${options.prefix}'` })
    } else {
      if (typeof componentId === 'string' && !componentId.startsWith(options.prefix)) {
        violations.push({ rule: 'manifest', file, message: `${role} componentId '${componentId}' must start with prefix '${options.prefix}'` })
      }
      if (typeof scopeObj?.id === 'string' && !scopeObj.id.startsWith(options.prefix)) {
        violations.push({ rule: 'manifest', file, message: `${role} pluginScope.id '${scopeObj.id}' must start with prefix '${options.prefix}'` })
      }
    }
  }
}

function checkCodeFile(file: string, source: string, violations: ExternalPluginViolation[]): void {
  const lines = source.split('\n')
  lines.forEach((lineText, idx) => {
    for (const match of lineText.matchAll(HEX_COLOR_PATTERN)) {
      violations.push({
        rule: 'style-token',
        file,
        line: idx + 1,
        message: `bare hex color ${match[0]} is forbidden; use --ui-color-* CSS variables`,
      })
    }
  })

  if (file.endsWith('.css')) return

  for (const { specifier } of sourceReferences(file, source)) {
    if (specifier === 'pg' || specifier.startsWith('pg/')) {
      violations.push({
        rule: 'forbidden-pg',
        file,
        message: `direct import '${specifier}' is forbidden; plugins must use host PluginDatabase`,
      })
      continue
    }
    if (specifier.startsWith('.')) {
      const resolved = posix.normalize(posix.join(posix.dirname(file), specifier))
      if (resolved === '..' || resolved.startsWith('../')) {
        violations.push({
          rule: 'sdk-import',
          file,
          message: `relative import '${specifier}' escapes plugin root; import platform/foundation contracts via '@icode-teams/plugin-sdk/*'`,
        })
      }
      const segments = specifier.split('/')
      if (segments.some(seg => INTERNAL_REPO_SEGMENTS.has(seg))) {
        violations.push({
          rule: 'sdk-import',
          file,
          message: `import '${specifier}' references internal monorepo path; use '@icode-teams/plugin-sdk/*'`,
        })
      }
    } else if (specifier.startsWith('@icode-teams/') && specifier !== '@icode-teams/plugin-sdk' && !specifier.startsWith('@icode-teams/plugin-sdk/')) {
      violations.push({
        rule: 'sdk-import',
        file,
        message: `import '${specifier}' is not an allowed platform SDK package; use '@icode-teams/plugin-sdk/*'`,
      })
    }
  }

  let sf: ts.SourceFile
  try {
    sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  } catch (error) {
    violations.push({
      rule: 'manifest',
      file,
      message: `failed to parse source file: ${error instanceof Error ? error.message : String(error)}`,
    })
    return
  }

  const checkClientFetch = isUiOrClientSource(file)
  const visit = (node: ts.Node): void => {
    if (checkClientFetch && ts.isCallExpression(node)) {
      const expr = node.expression
      const isBareFetch =
        (ts.isIdentifier(expr) && expr.text === 'fetch')
        || (ts.isPropertyAccessExpression(expr)
          && expr.name.text === 'fetch'
          && ts.isIdentifier(expr.expression)
          && (expr.expression.text === 'window' || expr.expression.text === 'globalThis' || expr.expression.text === 'self'))
      if (isBareFetch) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        violations.push({
          rule: 'forbidden-fetch',
          file,
          line,
          message: 'bare fetch() is forbidden in client/UI plugins; use tracedFetch / tracedJson from host observation',
        })
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      const text = node.getText(sf)
      if (/^document\.(?:body|head|documentElement)$/.test(text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        violations.push({
          rule: 'forbidden-dom',
          file,
          line,
          message: `direct DOM access '${text}' is forbidden; render exclusively inside the provided UI mount container`,
        })
      }
    }

    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
      && /(?:<style\b|document\.(?:body|head|documentElement))/.test(node.text)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      violations.push({
        rule: 'forbidden-dom',
        file,
        line,
        message: 'global style injection or direct document.body/head/documentElement reference is forbidden',
      })
    }

    ts.forEachChild(node, visit)
  }
  visit(sf)

  try {
    const whitelistFindings = scanHardcodedWhitelists(file, source)
    for (const finding of whitelistFindings) {
      violations.push({
        rule: 'whitelist-policy',
        file,
        line: finding.line,
        message: `hardcoded extensible ID whitelist/branch (${finding.kind} on ${finding.subject}): ${finding.code}`,
      })
    }
  } catch (error) {
    violations.push({
      rule: 'whitelist-policy',
      file,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

export function checkExternalPluginFiles(
  manifestRaw: unknown,
  files: ReadonlyMap<string, string>,
  options: ExternalPluginCheckOptions = {},
): ExternalPluginCheckResult {
  const violations: ExternalPluginViolation[] = []
  let pluginId: string | undefined

  if (!manifestRaw || typeof manifestRaw !== 'object' || Array.isArray(manifestRaw)) {
    violations.push({ rule: 'manifest', file: 'manifest.json', message: 'manifest.json must be a JSON object' })
  } else {
    const manifest = manifestRaw as Record<string, unknown>
    if (typeof manifest.id === 'string' && VALID_ID.test(manifest.id)) {
      pluginId = manifest.id
    } else if (typeof manifest.id === 'string') {
      violations.push({ rule: 'manifest', file: 'manifest.json', message: `invalid plugin id: ${manifest.id}` })
    }
    if (options.sourceKind === 'third-party') {
      if (!options.prefix || !VALID_PREFIX.test(options.prefix)) {
        violations.push({ rule: 'third-party-boundary', file: 'manifest.json', message: 'third-party plugins require a valid non-empty prefix (e.g. acme-)' })
      } else if (pluginId && !pluginId.startsWith(options.prefix)) {
        violations.push({ rule: 'third-party-boundary', file: 'manifest.json', message: `plugin id '${pluginId}' must start with prefix '${options.prefix}'` })
      }
      if (manifest.startup === 'required') {
        violations.push({ rule: 'third-party-boundary', file: 'manifest.json', message: "third-party plugin must not declare startup: 'required'" })
      }
      if (manifest.sourceKind === 'teams') {
        violations.push({ rule: 'third-party-boundary', file: 'manifest.json', message: "third-party plugin must not declare sourceKind: 'teams'" })
      }
      for (const field of THIRD_PARTY_FORBIDDEN_FIELDS) {
        if (manifest[field] !== undefined) {
          violations.push({ rule: 'third-party-boundary', file: 'manifest.json', message: `third-party plugin must not declare privileged field '${field}'` })
        }
      }
    }

    const hasClient = manifest.client !== undefined
    const hasService = manifest.service !== undefined
    if (!hasClient && !hasService) {
      violations.push({ rule: 'manifest', file: 'manifest.json', message: 'manifest must declare at least one of client or service' })
    }
    if (hasClient) validateRuntimeBlock('client', manifest.client, pluginId, options, violations)
    if (hasService) validateRuntimeBlock('service', manifest.service, pluginId, options, violations)
  }

  for (const [file, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const base = posix.basename(file)
    if (IGNORED_CHECK_FILES.has(base)) continue
    if (/\.(?:[cm]?[jt]sx?|css)$/.test(file) && !file.endsWith('.d.ts')) {
      checkCodeFile(file, content, violations)
    }
  }

  return {
    ok: violations.length === 0,
    ...(pluginId ? { pluginId } : {}),
    violations,
  }
}

export async function checkExternalPluginDirectory(
  pluginDir: string,
  options: ExternalPluginCheckOptions = {},
): Promise<ExternalPluginCheckResult> {
  const root = resolve(pluginDir)
  let manifestRaw: unknown
  try {
    manifestRaw = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'))
  } catch (error) {
    return {
      ok: false,
      violations: [{
        rule: 'manifest',
        file: 'manifest.json',
        message: `unable to read manifest.json: ${error instanceof Error ? error.message : String(error)}`,
      }],
    }
  }

  const files = new Map<string, string>()
  const visit = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await visit(full, rel)
      } else if (/\.(?:[cm]?[jt]sx?|css)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        files.set(rel, await readFile(full, 'utf8'))
      }
    }
  }
  await visit(root, '')
  return checkExternalPluginFiles(manifestRaw, files, options)
}
