// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BundleArtifact, CliParameter } from '@icode-teams/plugin-sdk/host'
import { MAX_FLUSH_BUDGET_MS, MAX_PAGE_LIMIT } from '../contract.js'

export type CodeAttributionCliContribution = NonNullable<BundleArtifact['manifest']['cliCommands']>[number]
export type CodeAttributionCliOutput = NonNullable<CodeAttributionCliContribution['output']>

const OPAQUE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
const REPOSITORY_KEY_PATTERN = '^[a-z0-9][a-z0-9._/-]{0,255}$'
const COMMIT_SHA_PATTERN = '^[a-f0-9]{40}(?:[a-f0-9]{24})?$'

const STANDARD_ERRORS: Record<string, string> = {
  'invalid-input': 'A CLI option, cursor, identifier, or JSON payload is invalid.',
  'permission-denied': 'The current account is unauthenticated, lacks repository access, or collection consent is disabled.',
  'not-found': 'The requested pull request, repository, or adoption record was not found.',
  'revision-conflict': 'A revision, ownership, identity, or operation-id conflict occurred; inspect current state before retrying.',
  unsupported: 'A required plugin dependency, local source, Git AI capability, or server capability is unavailable.',
  'result-unknown': 'The request outcome could not be confirmed; retain the original operation-id and inspect state.',
}

const OPERATION_ID_OPTION: CliParameter = {
  name: 'operation-id',
  type: 'string',
  required: true,
  description: 'Stable write operation identity for idempotency and audit tracking',
}

const INPUT_OPTION = (shape: string): CliParameter => ({
  name: 'input',
  type: 'string',
  description: `JSON payload ${shape} (supports --input-file <path|->; cannot be combined with flat parameter flags)`,
})

interface CommandSpec {
  id: string
  action: string
  path: string[]
  effect: 'read' | 'write'
  requiresRevision?: boolean
  description: string
  summary: string
  options: CliParameter[]
  output: CodeAttributionCliOutput
  outputDescription: string
  examples: Array<{ description: string; values: Record<string, unknown> }>
  propertySchemas?: Record<string, Record<string, unknown>>
}

function outputEnvelope(description: string): Record<string, unknown> {
  return {
    description,
    type: 'object',
    properties: {
      status: { enum: ['ok', 'rejected', 'unknown'] },
      value: {},
      error: {
        type: 'object',
        properties: {
          code: { enum: ['permission-denied', 'invalid-input', 'not-found', 'revision-conflict', 'unsupported', 'result-unknown'] },
          message: { type: 'string', minLength: 1 },
        },
        required: ['code', 'message'],
        additionalProperties: false,
      },
    },
    required: ['status'],
    additionalProperties: false,
  }
}

function defaultOptionSchema(option: CliParameter): Record<string, unknown> {
  if (option.repeatable) {
    return {
      type: 'array',
      items: option.type === 'integer'
        ? { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
        : { type: 'string', minLength: 1, maxLength: 1024 },
      minItems: 1,
      maxItems: 64,
      description: option.description,
    }
  }
  if (option.type === 'boolean') return { type: 'boolean', description: option.description }
  if (option.type === 'integer') return { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: option.description }
  if (option.enum) return { type: 'string', enum: [...option.enum], description: option.description }
  if (option.name === 'operation-id') return { type: 'string', pattern: OPAQUE_ID_PATTERN, description: option.description }
  return { type: 'string', minLength: 1, maxLength: 128_000, description: option.description }
}

function buildContribution(spec: CommandSpec): CodeAttributionCliContribution {
  const properties = Object.fromEntries(spec.options.map(option => [
    option.name,
    spec.propertySchemas?.[option.name] ?? defaultOptionSchema(option),
  ]))
  const required = spec.options.filter(option => option.required).map(option => option.name)
  return {
    id: spec.id,
    action: spec.action,
    effect: spec.effect,
    ...(spec.requiresRevision ? { requiresRevision: true } : {}),
    inputContract: `code-attribution.${spec.action}.input.v1`,
    outputContract: `code-attribution.${spec.action}.result.v1`,
    definition: {
      path: spec.path,
      description: spec.description,
      options: spec.options,
    },
    output: spec.output,
    documentation: {
      summary: spec.summary,
      inputSchema: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
      outputSchema: outputEnvelope(spec.outputDescription),
      examples: spec.examples,
      errors: STANDARD_ERRORS,
    },
  }
}

const commandSpecs: CommandSpec[] = [
  {
    id: 'attribution-status',
    action: 'status',
    path: ['attribution', 'status'],
    effect: 'read',
    description: 'Inspect code-attribution status, auth/server reachability, attribution mode, adoption metrics, and index state',
    summary: 'Read the code-attribution status projection including auth, server reachability, storage state, consent, attribution mode, adoption metrics, and mutation index counters.',
    options: [
      { name: 'refresh', type: 'boolean', description: 'Probe the attribution server when signed in and refresh cached state' },
    ],
    output: {
      kind: 'record',
      columns: ['auth', 'server', 'serverCheckedAt', 'storage', 'consentEnabled', 'attributionMode', 'authorNote', 'adoption.state', 'repositories'],
    },
    outputDescription: 'AttributionStatusProjection containing auth, server (unchecked until observed), serverCheckedAt?, storage, consentEnabled, attributionMode, authorNote?, adoption, index?, repositories, and lastError?.',
    examples: [{ description: 'Check current code-attribution status', values: {} }],
  },
  {
    id: 'attribution-config-get',
    action: 'config.get',
    path: ['attribution', 'config', 'get'],
    effect: 'read',
    description: 'Read local code-attribution configuration',
    summary: 'Read persisted attributionMode, authorNote, and optional local sessionsRoot / icodeConfigRoot overrides.',
    options: [],
    output: {
      kind: 'record',
      columns: ['attributionMode', 'authorNote', 'sessionsRoot', 'icodeConfigRoot'],
    },
    outputDescription: 'AttributionConfig containing attributionMode, optional authorNote, optional sessionsRoot, and optional icodeConfigRoot.',
    examples: [{ description: 'Read current code-attribution config', values: {} }],
  },
  {
    id: 'attribution-config-set',
    action: 'config.set',
    path: ['attribution', 'config', 'set'],
    effect: 'write',
    description: 'Update code-attribution source mode, Git notes writeback format, or optional local path overrides',
    summary: 'Persist attributionMode (teams or git-ai), authorNote (off, github, or codehub), optional uninstallGitAi when switching back to teams, and optional sessionsRoot / icodeConfigRoot overrides.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'attribution-mode', type: 'string', enum: ['teams', 'git-ai'], description: 'Exclusive code-attribution source: teams or git-ai' },
      { name: 'author-note', type: 'string', enum: ['off', 'github', 'codehub'], description: 'Git refs/notes/ai writeback format (off, github, or codehub)' },
      { name: 'uninstall-git-ai', type: 'boolean', description: 'Uninstall local Git AI binary when switching attribution-mode back to teams' },
      { name: 'sessions-root', type: 'string', resolvePath: 'cwd', description: 'Optional local iCode sessions root override (mutually exclusive with --clear-sessions-root)' },
      { name: 'clear-sessions-root', type: 'boolean', description: 'Clear local sessionsRoot override (mutually exclusive with --sessions-root)' },
      { name: 'icode-config-root', type: 'string', resolvePath: 'cwd', description: 'Optional local iCode config directory override (mutually exclusive with --clear-icode-config-root)' },
      { name: 'clear-icode-config-root', type: 'boolean', description: 'Clear local icodeConfigRoot override (mutually exclusive with --icode-config-root)' },
      INPUT_OPTION('{ attributionMode?, authorNote?, uninstallGitAi?, sessionsRoot?, icodeConfigRoot?, operationId? }'),
    ],
    output: {
      kind: 'record',
      columns: ['config.attributionMode', 'config.authorNote', 'config.sessionsRoot', 'config.icodeConfigRoot', 'gitAiUninstall.removed'],
    },
    outputDescription: 'AttributionConfigResult containing updated config and optional gitAiUninstall outcome.',
    examples: [
      { description: 'Switch to native Git AI mode', values: { 'operation-id': 'attr-cfg-1', 'attribution-mode': 'git-ai' } },
      { description: 'Enable GitHub format Git notes', values: { 'operation-id': 'attr-cfg-2', 'author-note': 'github' } },
    ],
  },
  {
    id: 'attribution-list',
    action: 'attribution.list',
    path: ['attribution', 'list'],
    effect: 'read',
    description: 'List pull/merge request code attribution records with server-side filters and cursor pagination',
    summary: 'Query authoritative code attribution records filtered by repository key, verdict, evidence source, and time window.',
    options: [
      { name: 'repository-key', type: 'string', description: 'Optional lowercase repository key filter' },
      { name: 'verdict', type: 'string', enum: ['caused', 'partially_caused', 'not_caused', 'undetermined'], description: 'Optional attribution verdict filter' },
      { name: 'source', type: 'string', enum: ['commit', 'local_session'], description: 'Optional evidence source filter' },
      { name: 'from', type: 'string', description: 'Optional ISO timestamp lower bound' },
      { name: 'to', type: 'string', description: 'Optional ISO timestamp upper bound' },
      { name: 'page-cursor', type: 'string', description: 'Opaque pagination cursor from previous nextCursor' },
      { name: 'limit', type: 'integer', description: `Maximum records per page (1-${MAX_PAGE_LIMIT})` },
      INPUT_OPTION('{ repositoryKey?, verdict?, source?, from?, to?, pageCursor?, limit? }'),
    ],
    output: {
      kind: 'table',
      path: 'items',
      columns: ['repositoryKey', 'number', 'verdict', 'attributedAddedLines', 'totalAddedLines', 'sourceOfTruth', 'updatedAt'],
      metadata: ['nextCursor', 'repositoryAuthority'],
    },
    outputDescription: 'AttributionListResult containing items (AttributionListItem[]), optional nextCursor, and repositoryAuthority[].',
    examples: [
      { description: 'List recent attribution records', values: { limit: 20 } },
      { description: 'Filter caused attributions for a repository', values: { 'repository-key': 'github.com/org/repo', verdict: 'caused', limit: 20 } },
    ],
    propertySchemas: {
      'repository-key': { type: 'string', pattern: REPOSITORY_KEY_PATTERN },
      from: { type: 'string', minLength: 1, maxLength: 64 },
      to: { type: 'string', minLength: 1, maxLength: 64 },
      'page-cursor': { type: 'string', minLength: 1, maxLength: 512 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
    },
  },
  {
    id: 'attribution-get',
    action: 'attribution.get',
    path: ['attribution', 'get'],
    effect: 'read',
    description: 'Read attribution detail for one pull/merge request',
    summary: 'Inspect pull request metadata, attribution run verdict, changed file summary, owned sessions, and local-association precondition.',
    options: [
      { name: 'repository-key', type: 'string', description: 'Lowercase repository key (required unless supplied in --input / --input-file)' },
      { name: 'number', type: 'integer', description: 'Positive pull/merge request number (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ repositoryKey, number }'),
    ],
    output: {
      kind: 'record',
      columns: ['pullRequest.repositoryKey', 'pullRequest.number', 'pullRequest.title', 'run.verdict', 'run.attributedAddedLines', 'run.totalAddedLines', 'run.sourceOfTruth'],
    },
    outputDescription: 'AttributionDetailResult containing pullRequest, run, files[], sessions, similarityPolicy, precondition, and candidateLocalIdentities[].',
    examples: [{ description: 'Get attribution detail for PR 42', values: { 'repository-key': 'github.com/org/repo', number: 42 } }],
    propertySchemas: {
      'repository-key': { type: 'string', pattern: REPOSITORY_KEY_PATTERN },
      number: { type: 'integer', minimum: 1, maximum: 100_000_000 },
    },
  },
  {
    id: 'attribution-refresh',
    action: 'attribution.refresh',
    path: ['attribution', 'refresh'],
    effect: 'write',
    description: 'Run a bounded server attribution sweep and return the refreshed attribution list',
    summary: 'Trigger a bounded server-side pull request discovery and commit-SHA attribution sweep, then return the refreshed list and sweep counts.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'repository-key', type: 'string', description: 'Optional lowercase repository key filter' },
      { name: 'verdict', type: 'string', enum: ['caused', 'partially_caused', 'not_caused', 'undetermined'], description: 'Optional verdict filter' },
      { name: 'source', type: 'string', enum: ['commit', 'local_session'], description: 'Optional evidence source filter' },
      { name: 'from', type: 'string', description: 'Optional ISO timestamp lower bound' },
      { name: 'to', type: 'string', description: 'Optional ISO timestamp upper bound' },
      { name: 'limit', type: 'integer', description: `Maximum records to return (1-${MAX_PAGE_LIMIT})` },
      { name: 'budget-ms', type: 'integer', description: `Bounded sweep budget in milliseconds (1-${MAX_FLUSH_BUDGET_MS})` },
      { name: 'window-days', type: 'integer', description: 'Server scan lookback window in days (1-365)' },
      INPUT_OPTION('{ repositoryKey?, verdict?, source?, from?, to?, limit?, budgetMs?, windowDays?, operationId? }'),
    ],
    output: {
      kind: 'table',
      path: 'items',
      columns: ['repositoryKey', 'number', 'verdict', 'attributedAddedLines', 'totalAddedLines', 'sourceOfTruth', 'updatedAt'],
      metadata: ['nextCursor', 'repositoryAuthority', 'sweep.discovered', 'sweep.examined', 'sweep.computed', 'sweep.remaining', 'sweep.skipped'],
    },
    outputDescription: 'AttributionRefreshResult extending AttributionListResult with sweep { discovered, examined, computed, remaining, skipped[] }.',
    examples: [{ description: 'Refresh attributions over the last 30 days', values: { 'operation-id': 'attr-refresh-1', 'window-days': 30, limit: 20 } }],
    propertySchemas: {
      'repository-key': { type: 'string', pattern: REPOSITORY_KEY_PATTERN },
      from: { type: 'string', minLength: 1, maxLength: 64 },
      to: { type: 'string', minLength: 1, maxLength: 64 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
      'budget-ms': { type: 'integer', minimum: 1, maximum: MAX_FLUSH_BUDGET_MS },
      'window-days': { type: 'integer', minimum: 1, maximum: 365 },
    },
  },
  {
    id: 'attribution-locate',
    action: 'attribution.locate',
    path: ['attribution', 'locate'],
    effect: 'read',
    description: 'Locate and read attribution detail by pull/merge request URL',
    summary: 'Resolve a pull/merge request HTTP(S) URL via the server and return its authoritative attribution detail.',
    options: [
      { name: 'url', type: 'string', description: 'Absolute pull/merge request URL (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ url }'),
    ],
    output: {
      kind: 'record',
      columns: ['repositoryKey', 'number', 'run.verdict', 'run.attributedAddedLines', 'run.totalAddedLines', 'precondition.eligible'],
    },
    outputDescription: 'AttributionDetailResult augmented with resolved repositoryKey and number.',
    examples: [{ description: 'Locate attribution by PR URL', values: { url: 'https://github.com/org/repo/pull/42' } }],
    propertySchemas: { url: { type: 'string', minLength: 1, maxLength: 2048 } },
  },
  {
    id: 'attribution-diff',
    action: 'attribution.diff',
    path: ['attribution', 'diff'],
    effect: 'read',
    description: 'Read paginated per-line attribution diff hunks and claims for one changed file',
    summary: 'Fetch authoritative server diff hunks and line-level attribution claims for one file in a pull/merge request.',
    options: [
      { name: 'repository-key', type: 'string', description: 'Lowercase repository key (required unless supplied in --input / --input-file)' },
      { name: 'number', type: 'integer', description: 'Positive pull/merge request number (required unless supplied in --input / --input-file)' },
      { name: 'path', type: 'string', description: 'Repository-relative file path (required unless supplied in --input / --input-file)' },
      { name: 'mode', type: 'string', enum: ['full', 'added'], description: 'Diff mode: full or added (required unless supplied in --input / --input-file)' },
      { name: 'cursor', type: 'string', description: 'Optional pagination cursor from previous page' },
      { name: 'max-bytes', type: 'integer', description: 'Optional page byte limit (4096-262144)' },
      INPUT_OPTION('{ repositoryKey, number, path, mode, cursor?, maxBytes? }'),
    ],
    output: { kind: 'record', columns: ['path', 'changeKind', 'mode', 'eof', 'cursor'] },
    outputDescription: 'DiffPageResult containing path, changeKind, mode, hunks[], claims[], optional cursor, and eof boolean.',
    examples: [{ description: 'Read full attributed diff for one file', values: { 'repository-key': 'github.com/org/repo', number: 42, path: 'src/index.ts', mode: 'full' } }],
    propertySchemas: {
      'repository-key': { type: 'string', pattern: REPOSITORY_KEY_PATTERN },
      number: { type: 'integer', minimum: 1, maximum: 100_000_000 },
      path: { type: 'string', minLength: 1, maxLength: 1024 },
      cursor: { type: 'string', minLength: 1, maxLength: 512 },
      'max-bytes': { type: 'integer', minimum: 4096, maximum: 262_144 },
    },
  },
  {
    id: 'attribution-commit',
    action: 'attribution.commit',
    path: ['attribution', 'commit'],
    effect: 'write',
    description: 'Settle commit attribution immediately for a local git repository and commit SHA',
    summary: 'Immediately settle a single local commit against the mutation index, write optional Git authorship notes, and upload repository, commit, and adoption evidence to code-attribution-server.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'repository', type: 'string', resolvePath: 'cwd', description: 'Local path of a git repository (required unless supplied in --input / --input-file)' },
      { name: 'sha', type: 'string', description: '40- or 64-character lowercase hex commit SHA (required unless supplied in --input / --input-file)' },
      INPUT_OPTION('{ repository, sha, operationId? }'),
    ],
    output: { kind: 'record', columns: ['outcome', 'repository', 'sha', 'items', 'adoptedLines', 'uploaded'] },
    outputDescription: 'Immediate commit settlement receipt containing outcome, repository identity, sha, matched item count, adopted lines, and upload count.',
    examples: [
      {
        description: 'Settle attribution for a commit immediately',
        values: { 'operation-id': 'attr-commit-1', repository: '/work/repo', sha: '0123456789abcdef0123456789abcdef01234567' },
      },
    ],
    propertySchemas: {
      repository: { type: 'string', minLength: 1, maxLength: 1024 },
      sha: { type: 'string', pattern: COMMIT_SHA_PATTERN },
    },
  },
  {
    id: 'attribution-associate',
    action: 'attribution.associate',
    path: ['attribution', 'associate'],
    effect: 'write',
    description: 'Run local similarity attribution association for an eligible pull/merge request URL',
    summary: 'Screen local sessions against an eligible pull/merge request without commit-SHA claims and submit local-session declarations when strong matches exist.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'url', type: 'string', description: 'Absolute pull/merge request URL (required unless supplied in --input / --input-file)' },
      { name: 'budget-ms', type: 'integer', description: `Execution budget in milliseconds (1-${MAX_FLUSH_BUDGET_MS})` },
      { name: 'cursor', type: 'string', description: 'Resume cursor returned by an interrupted outcome' },
      INPUT_OPTION('{ url, budgetMs?, cursor?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['outcome', 'repositoryKey', 'number', 'verdict', 'sessions', 'lines', 'reason'] },
    outputDescription: 'AssociateOutcome (associated, cancelled, blocked, or interrupted with resume cursor).',
    examples: [{ description: 'Run local association for a PR URL', values: { 'operation-id': 'attr-assoc-1', url: 'https://github.com/org/repo/pull/42' } }],
    propertySchemas: {
      url: { type: 'string', minLength: 1, maxLength: 2048 },
      'budget-ms': { type: 'integer', minimum: 1, maximum: MAX_FLUSH_BUDGET_MS },
      cursor: { type: 'string', minLength: 1, maxLength: 512 },
    },
  },
  {
    id: 'attribution-calibrate',
    action: 'attribution.calibrate',
    path: ['attribution', 'calibrate'],
    effect: 'write',
    description: 'Run local attribution similarity calibration against labeled commit-SHA samples',
    summary: 'Compute local confusion-matrix statistics across similarity thresholds without producing any MR attribution declarations.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'limit', type: 'integer', description: `Maximum labeled MR samples to process (1-${MAX_PAGE_LIMIT})` },
      { name: 'budget-ms', type: 'integer', description: `Calibration time budget in milliseconds (1-${MAX_FLUSH_BUDGET_MS})` },
      INPUT_OPTION('{ limit?, budgetMs?, operationId? }'),
    ],
    output: { kind: 'record', columns: ['outcome', 'samples', 'state', 'contributors', 'thresholdSetId'] },
    outputDescription: 'CalibrationResult containing outcome (reported/nothing-to-do), samples, state, contributors, and optional thresholdSetId.',
    examples: [{ description: 'Run local similarity calibration', values: { 'operation-id': 'attr-cal-1', limit: 20 } }],
    propertySchemas: {
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
      'budget-ms': { type: 'integer', minimum: 1, maximum: MAX_FLUSH_BUDGET_MS },
    },
  },
  {
    id: 'attribution-adoptions',
    action: 'report.adoptions',
    path: ['attribution', 'adoptions'],
    effect: 'read',
    description: 'List reported code adoption evidence rows from code-attribution-server',
    summary: 'Query reported commit adoption evidence filtered by repositoryIdentity, commitSha, or sessionId with cursor pagination.',
    options: [
      { name: 'repository-identity', type: 'string', description: 'Optional local repository identity filter' },
      { name: 'commit-sha', type: 'string', description: 'Optional commit SHA filter' },
      { name: 'session-id', type: 'string', description: 'Optional session ID filter' },
      { name: 'page-cursor', type: 'string', description: 'Opaque pagination cursor from previous nextCursor' },
      { name: 'limit', type: 'integer', description: `Maximum rows per page (1-${MAX_PAGE_LIMIT})` },
      INPUT_OPTION('{ repositoryIdentity?, commitSha?, sessionId?, pageCursor?, limit? }'),
    ],
    output: {
      kind: 'table',
      path: 'items',
      columns: ['repositoryIdentity', 'commitSha', 'path', 'sessionId', 'match', 'evidenceQuality', 'adoptedLines', 'observedAt'],
      metadata: ['nextCursor'],
    },
    outputDescription: 'AdoptionPage containing items (AdoptionRow[]) and optional nextCursor.',
    examples: [{ description: 'List recent adoption rows', values: { limit: 20 } }],
    propertySchemas: {
      'repository-identity': { type: 'string', minLength: 1, maxLength: 128 },
      'commit-sha': { type: 'string', minLength: 1, maxLength: 128 },
      'session-id': { type: 'string', minLength: 1, maxLength: 128 },
      'page-cursor': { type: 'string', minLength: 1, maxLength: 512 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
    },
  },
  {
    id: 'attribution-git-ai-inspect',
    action: 'git-ai.inspect',
    path: ['attribution', 'git-ai', 'inspect'],
    effect: 'read',
    description: 'Inspect local Git AI binary installation, server installer availability, and iCode hook status',
    summary: 'Probe local git-ai executable, query code-attribution-server installer config, and inspect code-attribution Git AI iCode hooks.',
    options: [
      { name: 'refresh', type: 'boolean', description: 'Bypass cached hook target probe results' },
    ],
    output: {
      kind: 'record',
      columns: ['state', 'version', 'executable', 'install.available', 'install.profile', 'hooks.state'],
    },
    outputDescription: 'GitAiInspection containing state, executable?, version?, install config, and hooks inspection.',
    examples: [{ description: 'Inspect local Git AI status', values: {} }],
  },
  {
    id: 'attribution-git-ai-install',
    action: 'git-ai.install',
    path: ['attribution', 'git-ai', 'install'],
    effect: 'write',
    description: 'Install local Git AI using the server-configured installer script',
    summary: 'Execute the deployment-configured Git AI installer script and register iCode hooks when in git-ai mode.',
    options: [OPERATION_ID_OPTION],
    output: {
      kind: 'record',
      columns: ['installed', 'version', 'executable', 'detail', 'inspection.hooks.state'],
    },
    outputDescription: 'GitAiInstallResult containing installed flag, version?, executable?, detail?, and refreshed inspection.',
    examples: [{ description: 'Install local Git AI', values: { 'operation-id': 'git-ai-install-1' } }],
  },
  {
    id: 'attribution-git-ai-hooks-install',
    action: 'git-ai.hooks.install',
    path: ['attribution', 'git-ai', 'hooks', 'install'],
    effect: 'write',
    description: 'Register or repair Git AI iCode hooks (requires git-ai attribution mode)',
    summary: 'Write the Git AI hook handler and register all four iCode hooks via hook-management.',
    options: [OPERATION_ID_OPTION],
    output: {
      kind: 'record',
      columns: ['changed', 'inspection.state', 'inspection.hooks.state'],
    },
    outputDescription: 'GitAiHookResult containing changed hook count and refreshed GitAiInspection.',
    examples: [{ description: 'Install Git AI iCode hooks', values: { 'operation-id': 'git-ai-hooks-install-1' } }],
  },
  {
    id: 'attribution-git-ai-hooks-remove',
    action: 'git-ai.hooks.remove',
    path: ['attribution', 'git-ai', 'hooks', 'remove'],
    effect: 'write',
    description: 'Remove Git AI iCode hooks owned by code-attribution',
    summary: 'Unregister all code-attribution owned Git AI iCode hooks via hook-management.',
    options: [OPERATION_ID_OPTION],
    output: {
      kind: 'record',
      columns: ['changed', 'inspection.state', 'inspection.hooks.state'],
    },
    outputDescription: 'GitAiHookResult containing removed hook count and refreshed GitAiInspection.',
    examples: [{ description: 'Remove Git AI iCode hooks', values: { 'operation-id': 'git-ai-hooks-remove-1' } }],
  },
  {
    id: 'attribution-hooks-inspect',
    action: 'hooks.inspect',
    path: ['attribution', 'hooks', 'inspect'],
    effect: 'read',
    description: 'Inspect code-attribution Git post-commit hook registrations and declared repository status',
    summary: 'Inspect managed Git post-commit hook registrations and real hook-writer-git repository declaration status for code-attribution.',
    options: [
      { name: 'refresh', type: 'boolean', description: 'Bypass cached hook target probe results' },
    ],
    output: {
      kind: 'table',
      path: 'entries',
      columns: ['registrationId', 'nativeId', 'tool', 'kind', 'repository', 'state', 'target', 'detail'],
      metadata: ['state', 'mode', 'consentEnabled', 'repositories'],
    },
    outputDescription: 'AttributionHookInspection containing state, mode, consentEnabled, entries[], registrations[], and repositories[].',
    examples: [{ description: 'Inspect Git post-commit hooks for code-attribution', values: {} }],
  },
  {
    id: 'attribution-hooks-install',
    action: 'hooks.install',
    path: ['attribution', 'hooks', 'install'],
    effect: 'write',
    description: 'Declare known git repositories and install or repair code-attribution Git post-commit hooks',
    summary: 'Declare known repositories (and an optional --repository path) to hook-writer-git and install or repair managed Git post-commit hooks.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'repository', type: 'string', resolvePath: 'cwd', description: 'Optional local git repository path to remember and install post-commit hook for' },
    ],
    output: {
      kind: 'record',
      columns: ['mode', 'repositories', 'installed'],
    },
    outputDescription: 'Install result containing mode (teams or git-ai), repositories count, and installed hook count.',
    examples: [{ description: 'Install or repair Git post-commit hooks', values: { 'operation-id': 'attr-hooks-install-1' } }],
    propertySchemas: {
      repository: { type: 'string', minLength: 1, maxLength: 1024 },
    },
  },
  {
    id: 'attribution-hooks-remove',
    action: 'hooks.remove',
    path: ['attribution', 'hooks', 'remove'],
    effect: 'write',
    description: 'Remove managed code-attribution Git post-commit hooks',
    summary: 'Unregister managed code-attribution Git post-commit hooks across all repositories or for a specific --repository path.',
    options: [
      OPERATION_ID_OPTION,
      { name: 'repository', type: 'string', resolvePath: 'cwd', description: 'Optional local git repository path to remove post-commit hook from' },
    ],
    output: {
      kind: 'record',
      columns: ['removed'],
    },
    outputDescription: 'Removal receipt containing removed hook count.',
    examples: [{ description: 'Remove managed Git post-commit hooks', values: { 'operation-id': 'attr-hooks-remove-1' } }],
    propertySchemas: {
      repository: { type: 'string', minLength: 1, maxLength: 1024 },
    },
  },
  {
    id: 'attribution-hooks-executions',
    action: 'hooks.executions',
    path: ['attribution', 'hooks', 'executions'],
    effect: 'read',
    description: 'List recent in-memory Git post-commit hook delivery executions for code-attribution',
    summary: 'Query recent code-attribution Git post-commit delivery execution records from hook-management runtime memory.',
    options: [
      { name: 'limit', type: 'integer', description: `Maximum execution records to return (1-${MAX_PAGE_LIMIT})` },
    ],
    output: {
      kind: 'table',
      path: 'executions',
      columns: ['id', 'registrationId', 'event', 'state', 'startedAt', 'endedAt', 'detail'],
      metadata: ['total'],
    },
    outputDescription: 'HookExecutionsResult containing executions[] and total.',
    examples: [{ description: 'List recent Git post-commit hook executions', values: { limit: 20 } }],
    propertySchemas: {
      limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE_LIMIT },
    },
  },
]

export const codeAttributionCliContributions: CodeAttributionCliContribution[] = commandSpecs.map(buildContribution)

export const codeAttributionCliContributionByAction: ReadonlyMap<string, CodeAttributionCliContribution> = new Map(
  codeAttributionCliContributions.map(item => [item.action, item]),
)
