// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CliCommandDefinition, CliValues } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { apiTokenScopePattern } from '@icode-teams/plugin-sdk/host'
import type { ProjectClientCommand } from '../contract.js'
import { command, fail, keys, object } from '../shared/validation.js'
import { checkedWorkInvocationContext, type WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { apiTokenMaxExpiryDays, apiTokenMaxScopes } from '../../../../foundation/account-access/src/contract.js'

interface Registration {
  definition: CliCommandDefinition
  execute(values: CliValues): Promise<{ exitCode: number; value: unknown }>
}

const projectDefinitionDescription = 'JSON object with name (nonblank, max 120), description (max 4096), businessOwnerId, visibility (team or public), repositories (0–100) and resources (max 200). Each repository contains repositoryId, credential-free HTTPS/SSH remoteUrl, normalized identity, independent optional mainBranch and defaultBranch, and optional external {provider: github|codehub|gitcode, instance, repositoryId}. Resources have unique resourceId, title and kind: document/system with HTTPS url; agents/repository-skill with repositoryId and relative path; shared-skill with resource {resourceId, version, sha256}. The example is a valid minimal definition.'

const exampleDefinition = JSON.stringify({
  name: 'Example',
  description: '',
  businessOwnerId: 'alice',
  visibility: 'team',
  repositories: [{ repositoryId: 'repo', remoteUrl: 'https://github.com/example/repo.git', identity: 'github.com/example/repo' }],
  resources: [],
})

const standardErrors: Record<string, string> = {
  'invalid-input': 'Invalid values or JSON.',
  'permission-denied': 'The current account cannot perform the action.',
  'not-found': 'The requested project or binding was not found.',
  'revision-conflict': 'The revision or operation identity conflicts; read current state.',
  'result-unknown': 'The result is uncertain; retain the original operation ID and request.',
}

const projectTableOutput = {
  kind: 'table' as const,
  path: 'projects',
  columns: ['project.projectId', 'project.name', 'project.teamId', 'project.visibility', 'project.revision', 'permissions.write'],
  metadata: ['hasMore', 'nextCursor'],
}

const projectRecordOutput = {
  kind: 'record' as const,
  columns: ['project.projectId', 'project.name', 'project.teamId', 'project.visibility', 'project.businessOwnerId', 'project.revision', 'permissions.write', 'project.updatedAt'],
}

const rawContributions: PluginCliContribution[] = [
  {
    id: 'project-authority',
    action: 'project.authority',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'identity'],
      description: 'Show the authenticated account identity for project-management',
      options: [],
    },
    output: { kind: 'record', columns: ['subject', 'contractVersion'] },
  },
  {
    id: 'project-list',
    action: 'project.list',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'list'],
      description: 'List visible projects, optionally filtered by team',
      options: [
        { name: 'team', type: 'string', required: false, description: 'Optional team ID filter' },
      ],
    },
    output: projectTableOutput,
  },
  {
    id: 'project-search',
    action: 'project.search',
    effect: 'read',
    inputContract: 'project-management.search.input.v1',
    outputContract: 'project-management.search.result.v1',
    definition: {
      path: ['projects', 'search'],
      description: 'Search visible projects by name or repository identity and optional team, returning a bounded page',
      options: [
        { name: 'team', type: 'string', description: 'Optional exact team ID' },
        { name: 'query', type: 'string', description: 'Optional case-insensitive name or repository substring, at most 240 characters' },
        { name: 'limit', type: 'integer', required: true, description: 'Page size from 1 through 200' },
        { name: 'cursor', type: 'string', description: 'Opaque nextCursor from the previous page with identical filters' },
      ],
    },
    output: projectTableOutput,
    documentation: {
      summary: 'Search projects visible to the authenticated account; team, query and cursor remain bound to the same account and membership revision.',
      inputSchema: {
        type: 'object',
        properties: {
          team: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
          query: { type: 'string', minLength: 1, maxLength: 240, description: 'Nonblank and already trimmed.' },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
          cursor: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+$' },
        },
        required: ['limit'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          status: { enum: ['ok', 'rejected', 'unknown'] },
          value: { type: 'object', description: 'contractVersion, projects (authorized ProjectRead records), hasMore and nextCursor.' },
          error: { type: 'object', description: 'code and message' },
        },
        required: ['status'],
      },
      examples: [{ description: 'Search the first page', values: { query: 'release', limit: 20 } }],
      errors: {
        'invalid-input': 'A filter or page parameter is invalid.',
        'permission-denied': 'The account is not authorized.',
        'revision-conflict': 'The cursor scope or authorization changed; obtain a new first page.',
        'result-unknown': 'The request did not return a confirmed result.',
      },
    },
  },
  {
    id: 'project-get',
    action: 'project.get',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'get'],
      description: 'Get project details and permissions by project ID',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
      ],
    },
    output: projectRecordOutput,
  },
  {
    id: 'project-access-resolve',
    action: 'project.access.resolve',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'access'],
      description: 'Resolve effective project access and permissions for the authenticated account',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
      ],
    },
    output: { kind: 'record', columns: ['projectId', 'teamId', 'access', 'visibility', 'businessOwnerId', 'rolesRevision', 'capabilities', 'permissions.contribute', 'permissions.manage'] },
  },
  {
    id: 'project-resources',
    action: 'project.resources',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'resources'],
      description: 'List or filter resources registered on a project',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'resource-id', type: 'string', repeatable: true, description: 'Filter by resource ID (repeatable; alternative to --resource-ids)' },
        { name: 'resource-ids', type: 'string', required: false, description: 'JSON array of resource IDs' },
      ],
    },
    output: { kind: 'table', path: 'resources', columns: ['resourceId', 'kind', 'title', 'url', 'repositoryId', 'path'] },
  },
  {
    id: 'project-membership',
    action: 'project.membership',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'membership'],
      description: 'Check whether target accounts are eligible members of a project',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'subject', type: 'string', repeatable: true, description: 'Target account ID to check (repeatable; alternative to --subjects)' },
        { name: 'subjects', type: 'string', required: false, description: 'JSON array of target account IDs; does not change caller identity' },
      ],
    },
    output: { kind: 'table', path: 'subjects', columns: ['subject', 'eligible', 'reason'] },
  },
  {
    id: 'project-members-search',
    action: 'project.members.search',
    effect: 'read',
    inputContract: 'project-management.members.search.v1',
    outputContract: 'project-management.members.page.v1',
    definition: {
      path: ['projects', 'members', 'search'],
      description: 'Resolve a person by name in the current project team before node.assign; use the bound session context',
      options: [
        { name: 'context', type: 'string', description: 'Exact ICODE_TEAMS_INVOCATION_CONTEXT; supplies project and asserts the original account/service' },
        { name: 'project', type: 'string', description: 'Known project ID; must agree with context when both are supplied' },
        { name: 'query', type: 'string', description: 'Name/account to resolve; omit for the bounded project roster' },
        { name: 'limit', type: 'integer', required: true, description: 'Page size from 1 through 100; use totalMatches to assess uniqueness' },
        { name: 'cursor', type: 'string', description: 'Opaque nextCursor from the same query, account and project' },
      ],
    },
    output: { kind: 'table', path: 'members', columns: ['userId', 'displayName', 'username', 'employeeNumber', 'role'], metadata: ['match', 'totalMatches', 'hasMore', 'nextCursor'] },
    documentation: {
      summary: 'Find assignable people in the selected project team, including its owner. Original --context supplies default focus; explicit --project overrides it. Each member is shown by display name (displayName) with the account username as fallback when no name was confirmed, plus employeeNumber and department when the account has them. The query matches username, displayName and employeeNumber alike. Exact (NFKC/case-insensitive) matches take precedence, then separator-insensitive equivalents (space, dot, underscore, hyphen), then partial candidates. Only totalMatches=1 with match=exact or normalized is an unambiguous identity; partial candidates require confirmation. Reuse one resolved userId for multiple nodes; node.assign rechecks membership and permissions.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
          context: { type: 'string', maxLength: 16384, description: 'Exact ICODE_TEAMS_INVOCATION_CONTEXT; supplies project and checks original account/service, never authorization.' },
          query: { type: 'string', minLength: 1, maxLength: 128, description: 'Trimmed name/account; omit to read the bounded roster.' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          cursor: { type: 'string', maxLength: 4096, pattern: '^[A-Za-z0-9_-]+$' },
        },
        required: ['limit'],
        anyOf: [{ required: ['project'] }, { required: ['context'] }],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          status: { enum: ['ok', 'rejected', 'unknown'] },
          value: { type: 'object', description: 'ProjectMembersPage: contractVersion, subject, projectId, projectRevision, membershipRevision, match (all/exact/normalized/partial/none), members {userId,username,displayName?,employeeNumber?,department?,role}, totalMatches for the entire best matching tier, hasMore and nextCursor. A one-member page may still be ambiguous. Cursor pins account/project/query, roster and names; restart the search on revision-conflict.' },
          error: { type: 'object' },
        },
        required: ['status'],
      },
      examples: [{ description: 'Resolve a named person in a known project; in a session replace --project with its --context', values: { project: 'example-project', query: 'member a', limit: 20 } }],
      errors: {
        'invalid-input': 'Invalid query/page or explicit project conflicts with context.',
        'permission-denied': 'Original account/service changed or caller is not a current team member; public visibility does not allow enumeration.',
        'not-found': 'Project or team does not exist.',
        'revision-conflict': 'Project, roster or cursor scope changed; search again.',
        'result-unknown': 'Provider/transport failed or returned an invalid directory; this is not a confirmed empty search.',
      },
    },
  },
  {
    id: 'project-create',
    action: 'project.create',
    effect: 'write',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'create'],
      description: 'Create a project in a team from a JSON ProjectDefinition',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'team', type: 'string', required: true, description: 'Owning team ID' },
        { name: 'definition', type: 'string', required: false, description: 'JSON ProjectDefinition v1 (provide either --definition or --input / --input-file)' },
        { name: 'input', type: 'string', required: false, description: 'JSON ProjectDefinition v1 (alternative to --definition; supports --input-file <path|->)' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation ID' },
      ],
    },
    output: projectRecordOutput,
  },
  {
    id: 'project-update',
    action: 'project.update',
    effect: 'write',
    requiresRevision: true,
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'update'],
      description: 'Replace the full project definition at the expected revision. Preserve unchanged repositories and branch fields. Only the current business owner can change mainBranch.',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'definition', type: 'string', required: false, description: 'JSON ProjectDefinition v1 (provide either --definition or --input / --input-file)' },
        { name: 'input', type: 'string', required: false, description: 'JSON ProjectDefinition v1 (alternative to --definition; supports --input-file <path|->)' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation ID' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Expected current project revision (minimum 1)' },
      ],
    },
    output: projectRecordOutput,
  },
  {
    id: 'binding-inventory', action: 'binding.inventory', effect: 'read',
    inputContract: 'project-management.command.v1', outputContract: 'project-management.result.v1',
    definition: { path: ['projects', 'binding', 'inventory'], description: 'Inspect the current account/service local binding count and fingerprint without exposing project or path details', options: [] },
    output: { kind: 'record', columns: ['count', 'fingerprint', 'subject', 'serviceBindingId', 'businessUrl'] },
  },
  {
    id: 'binding-remove', action: 'binding.remove', effect: 'write', requiresRevision: true,
    inputContract: 'project-management.command.v1', outputContract: 'project-management.result.v1',
    definition: { path: ['projects', 'binding', 'remove'], description: 'Remove one local project directory binding with binding and selection revision checks; never deletes files', options: [
      { name: 'project', type: 'string', required: true, description: 'Project ID' },
      { name: 'binding', type: 'string', required: true, description: 'Binding ID' },
      { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation ID' },
      { name: 'expected-revision', type: 'integer', required: true, description: 'Expected binding revision' },
      { name: 'expected-selection-revision', type: 'integer', required: true, description: 'Expected selection revision' },
      { name: 'expected-identity', type: 'string', required: false, description: 'JSON ClientRequestIdentity guard; must equal the current authenticated account/service, never selects an identity' },
    ] },
    output: { kind: 'record', columns: ['removed.bindingId', 'removed.root', 'selection.revision', 'selection.bindingId'] },
  },
  {
    id: 'binding-list',
    action: 'binding.list',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'list'],
      description: 'List local directory bindings configured for a project on this client',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
      ],
    },
    output: { kind: 'table', path: 'bindings', columns: ['bindingId', 'revision', 'root'] },
  },
  {
    id: 'binding-selected',
    action: 'binding.selected',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'selected'],
      description: 'Inspect the currently selected local directory binding for a project',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
      ],
    },
    output: { kind: 'record', columns: ['binding.bindingId', 'binding.revision', 'root', 'selection.revision', 'subject'] },
  },
  {
    id: 'binding-match',
    action: 'binding.match',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'match'],
      description: 'Match a local workspace directory against configured visible project bindings on this client (accepts --path or --cwd)',
      options: [
        { name: 'path', type: 'string', required: false, resolvePath: 'cwd', description: 'Local workspace directory to match (resolved relative to cwd, e.g. --path .; alias of --cwd)' },
        { name: 'cwd', type: 'string', required: false, resolvePath: 'cwd', description: 'Local workspace directory to match (resolved relative to cwd, e.g. --cwd .; alias of --path)' },
      ],
    },
    output: { kind: 'table', path: 'matches', columns: ['matchKind', 'project.projectId', 'project.name', 'project.teamId', 'binding.bindingId', 'binding.root', 'selected'] },
  },
  {
    id: 'binding-set',
    action: 'binding.set',
    effect: 'write',
    requiresRevision: true,
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'set'],
      description: 'Create or update a local project directory binding on this client',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'binding', type: 'string', required: true, description: 'Local project directory binding ID' },
        { name: 'root', type: 'string', required: true, resolvePath: 'cwd', description: 'Local project root path (resolved relative to cwd); private to this client' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation ID' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current binding revision; 0 creates a new binding' },
        { name: 'expected-selection-revision', type: 'integer', required: false, description: 'Optional expected current selection revision (minimum 0) to atomically select the saved binding' },
      ],
    },
    output: { kind: 'record', columns: ['projectId', 'bindingId', 'revision', 'root'] },
  },
  {
    id: 'binding-select',
    action: 'binding.select',
    effect: 'write',
    requiresRevision: true,
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'select'],
      description: 'Select the active local directory binding for a project',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'binding', type: 'string', required: true, description: 'Local project directory binding ID' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation ID' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current selection revision; 0 selects the first binding' },
      ],
    },
    output: { kind: 'record', columns: ['bindingId', 'revision'] },
  },
  {
    id: 'binding-resolve',
    action: 'binding.resolve',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'resolve'],
      description: 'Resolve and verify a local project directory binding (by --project or by local --path / --cwd, e.g. --path .)',
      options: [
        { name: 'project', type: 'string', required: false, description: 'Project ID (required unless --path or --cwd is specified)' },
        { name: 'path', type: 'string', required: false, resolvePath: 'cwd', description: 'Local directory path to resolve to its bound project (resolved relative to cwd, e.g. --path .; alias of --cwd)' },
        { name: 'cwd', type: 'string', required: false, resolvePath: 'cwd', description: 'Local directory path to resolve to its bound project (resolved relative to cwd, e.g. --cwd .; alias of --path)' },
        { name: 'binding', type: 'string', required: false, description: 'Optional local directory binding ID (only with --project); omit for the active selection' },
        { name: 'binding-revision', type: 'integer', required: false, description: 'Optional expected binding revision to assert (only with --project)' },
      ],
    },
    output: { kind: 'record', columns: ['binding.projectId', 'project.teamId', 'project.name', 'binding.bindingId', 'binding.revision', 'root', 'subject'] },
  },
  {
    id: 'binding-verify-snapshot',
    action: 'binding.verify-snapshot',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'verify-snapshot'],
      description: 'Verify a previously recorded local directory binding snapshot against the filesystem',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'binding', type: 'string', required: true, description: 'Local project directory binding ID' },
        { name: 'binding-revision', type: 'integer', required: true, description: 'Recorded binding revision to verify (minimum 1)' },
        { name: 'root', type: 'string', required: true, resolvePath: 'cwd', description: 'Recorded project root path (resolved relative to cwd)' },
      ],
    },
    output: { kind: 'record', columns: ['binding.bindingId', 'binding.revision', 'root', 'bindingState', 'currentRevision', 'subject'] },
  },
  {
    id: 'binding-repository-resolve',
    action: 'binding.repository-resolve',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'binding', 'repository-resolve'],
      description: 'Resolve a registered project repository checkout inside a bound local project directory',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'repository', type: 'string', required: true, description: 'Registered repository ID' },
        { name: 'binding', type: 'string', required: true, description: 'Local project directory binding ID' },
        { name: 'binding-revision', type: 'integer', required: true, description: 'Binding revision (minimum 1)' },
        { name: 'root', type: 'string', required: true, resolvePath: 'cwd', description: 'Local project root path (resolved relative to cwd)' },
      ],
    },
    output: { kind: 'record', columns: ['valid', 'root', 'binding.bindingId', 'binding.revision', 'subject'] },
  },
  {
    id: 'workspace-inspect',
    action: 'workspace.inspect',
    effect: 'read',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'workspace', 'inspect'],
      description: 'Inspect a local directory to discover Git repositories and workspace fingerprint for project creation',
      options: [
        { name: 'team', type: 'string', required: true, description: 'Target team ID' },
        { name: 'root', type: 'string', required: true, resolvePath: 'cwd', description: 'Local directory to scan (resolved relative to cwd)' },
      ],
    },
    output: { kind: 'table', path: 'repositories', columns: ['repositoryId', 'identity', 'remoteUrl'] },
  },
  {
    id: 'workspace-create',
    action: 'workspace.create',
    effect: 'write',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'workspace', 'create'],
      description: 'Create a project from an inspected local workspace and atomically bind its default local directory',
      options: [
        { name: 'team', type: 'string', required: true, description: 'Owning team ID' },
        { name: 'root', type: 'string', required: true, resolvePath: 'cwd', description: 'Local workspace root path (resolved relative to cwd)' },
        { name: 'canonical-root', type: 'string', required: false, resolvePath: 'cwd', description: 'Canonical workspace root from workspace inspect; defaults to --root when already canonical' },
        { name: 'fingerprint', type: 'string', required: true, description: 'Workspace fingerprint returned by projects workspace inspect' },
        { name: 'definition', type: 'string', required: false, description: 'JSON ProjectDefinition v1 (provide either --definition or --input / --input-file)' },
        { name: 'input', type: 'string', required: false, description: 'JSON ProjectDefinition v1 (alternative to --definition; supports --input-file <path|->)' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable write operation ID (also used as the created project ID)' },
      ],
    },
    output: { kind: 'record', columns: ['project.projectId', 'project.name', 'project.teamId', 'project.revision', 'state', 'diagnostic'] },
  },
  {
    id: 'workspace-reconcile',
    action: 'workspace.reconcile',
    effect: 'write',
    inputContract: 'project-management.command.v1',
    outputContract: 'project-management.result.v1',
    definition: {
      path: ['projects', 'workspace', 'reconcile'],
      description: 'Reconcile an interrupted workspace project creation using the exact original operation identity and workspace intent',
      options: [
        { name: 'team', type: 'string', required: true, description: 'Owning team ID from the original workspace create request' },
        { name: 'root', type: 'string', required: true, resolvePath: 'cwd', description: 'Local workspace root path from the original request (resolved relative to cwd)' },
        { name: 'canonical-root', type: 'string', required: false, resolvePath: 'cwd', description: 'Canonical workspace root from the original request; defaults to --root when already canonical' },
        { name: 'fingerprint', type: 'string', required: true, description: 'Workspace fingerprint from the original workspace create request' },
        { name: 'definition', type: 'string', required: false, description: 'Original JSON ProjectDefinition v1 (provide either --definition or --input / --input-file)' },
        { name: 'input', type: 'string', required: false, description: 'Original JSON ProjectDefinition v1 (alternative to --definition; supports --input-file <path|->)' },
        { name: 'operation-id', type: 'string', required: true, description: 'Original stable write operation ID (project ID) to reconcile' },
      ],
    },
    output: { kind: 'record', columns: ['state', 'projectId', 'root'] },
  },
  {
    id: 'project-roles-get',
    action: 'project.roles.get',
    effect: 'read',
    inputContract: 'project-management.roles.v1',
    outputContract: 'project-management.roles.result.v1',
    definition: {
      path: ['projects', 'roles', 'get'],
      description: 'Read project roles, capability matrix, assignments and revision',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
      ],
    },
    output: { kind: 'table', path: 'roles', columns: ['roleId', 'name', 'capabilities', 'updatedAt'], metadata: ['projectId', 'revision', 'canManageRoles'] },
  },
  {
    id: 'project-roles-create',
    action: 'project.roles.create',
    effect: 'write',
    inputContract: 'project-management.roles.v1',
    outputContract: 'project-management.roles.result.v1',
    definition: {
      path: ['projects', 'roles', 'create'],
      description: 'Create a custom project role with a subset of coarse-grained capabilities',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'role', type: 'string', required: true, description: 'Custom role ID' },
        { name: 'name', type: 'string', required: true, description: 'Unique role display name (max 40 chars)' },
        { name: 'description', type: 'string', required: false, description: 'Optional role description (max 200 chars)' },
        { name: 'capabilities', type: 'string', required: true, description: 'JSON array of capability keys' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current roles revision' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable idempotent operation ID' },
      ],
    },
    output: { kind: 'table', path: 'roles', columns: ['roleId', 'name', 'capabilities', 'updatedAt'], metadata: ['projectId', 'revision'] },
  },
  {
    id: 'project-roles-update',
    action: 'project.roles.update',
    effect: 'write',
    inputContract: 'project-management.roles.v1',
    outputContract: 'project-management.roles.result.v1',
    definition: {
      path: ['projects', 'roles', 'update'],
      description: 'Update a custom project role name, description and capabilities',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'role', type: 'string', required: true, description: 'Custom role ID' },
        { name: 'name', type: 'string', required: true, description: 'Unique role display name (max 40 chars)' },
        { name: 'description', type: 'string', required: false, description: 'Optional role description (max 200 chars)' },
        { name: 'capabilities', type: 'string', required: true, description: 'JSON array of capability keys' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current roles revision' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable idempotent operation ID' },
      ],
    },
    output: { kind: 'table', path: 'roles', columns: ['roleId', 'name', 'capabilities', 'updatedAt'], metadata: ['projectId', 'revision'] },
  },
  {
    id: 'project-roles-delete',
    action: 'project.roles.delete',
    effect: 'write',
    inputContract: 'project-management.roles.v1',
    outputContract: 'project-management.roles.result.v1',
    definition: {
      path: ['projects', 'roles', 'delete'],
      description: 'Delete a custom project role and its member assignments',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'role', type: 'string', required: true, description: 'Custom role ID' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current roles revision' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable idempotent operation ID' },
      ],
    },
    output: { kind: 'table', path: 'roles', columns: ['roleId', 'name', 'capabilities', 'updatedAt'], metadata: ['projectId', 'revision'] },
  },
  {
    id: 'project-roles-assign',
    action: 'project.roles.assign',
    effect: 'write',
    inputContract: 'project-management.roles.v1',
    outputContract: 'project-management.roles.result.v1',
    definition: {
      path: ['projects', 'roles', 'assign'],
      description: 'Replace custom role assignments for a project team member',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'user', type: 'string', required: true, description: 'Target team member user ID' },
        { name: 'role-ids', type: 'string', required: true, description: 'JSON array of custom role IDs' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current roles revision' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable idempotent operation ID' },
      ],
    },
    output: { kind: 'table', path: 'assignments', columns: ['userId', 'roleIds', 'updatedAt'], metadata: ['projectId', 'revision'] },
  },
  {
    id: 'project-roles-import',
    action: 'project.roles.import',
    effect: 'write',
    inputContract: 'project-management.roles.v1',
    outputContract: 'project-management.roles.result.v1',
    definition: {
      path: ['projects', 'roles', 'import'],
      description: 'Copy custom role definitions from another project in the same team',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Target project ID' },
        { name: 'source-project', type: 'string', required: true, description: 'Source project ID in the same team' },
        { name: 'expected-revision', type: 'integer', required: true, description: 'Current target roles revision' },
        { name: 'operation-id', type: 'string', required: true, description: 'Stable idempotent operation ID' },
      ],
    },
    output: { kind: 'table', path: 'roles', columns: ['roleId', 'name', 'capabilities', 'updatedAt'], metadata: ['projectId', 'revision'] },
  },
  {
    id: 'project-api-token-list',
    action: 'project.api-token.list',
    effect: 'read',
    inputContract: 'project-management.api-token.v1',
    outputContract: 'project-management.api-token.result.v1',
    definition: {
      path: ['projects', 'token', 'list'],
      description: 'List all scoped API tokens bound to a project (requires project.manage)',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
      ],
    },
    output: { kind: 'table', path: 'items', columns: ['id', 'name', 'createdByUsername', 'tokenPrefix', 'scopes', 'expiresAt', 'revokedAt', 'lastUsedAt'] },
  },
  {
    id: 'project-api-token-create',
    action: 'project.api-token.create',
    effect: 'write',
    inputContract: 'project-management.api-token.v1',
    outputContract: 'project-management.api-token.result.v1',
    definition: {
      path: ['projects', 'token', 'create'],
      description: 'Create a project-scoped API token as a project manager (plaintext token is returned once)',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'name', type: 'string', required: true, description: 'Human-readable token purpose name (1-128 chars)' },
        { name: 'scope', type: 'string', required: true, repeatable: true, description: 'Registered token scope ID (repeatable, format: <namespace>:<permission>)' },
        { name: 'expires-in-days', type: 'integer', required: true, description: `Token lifetime in days (1-${apiTokenMaxExpiryDays})` },
      ],
    },
    output: { kind: 'record', columns: ['id', 'name', 'createdByUsername', 'tokenPrefix', 'projectId', 'scopes', 'expiresAt', 'token'] },
  },
  {
    id: 'project-api-token-revoke',
    action: 'project.api-token.revoke',
    effect: 'write',
    inputContract: 'project-management.api-token.v1',
    outputContract: 'project-management.api-token.result.v1',
    definition: {
      path: ['projects', 'token', 'revoke'],
      description: 'Revoke any scoped API token bound to a project immediately (requires project.manage)',
      options: [
        { name: 'project', type: 'string', required: true, description: 'Project ID' },
        { name: 'token-id', type: 'string', required: true, description: 'UUID of the API token to revoke' },
      ],
    },
    output: { kind: 'record', columns: ['id', 'name', 'createdByUsername', 'tokenPrefix', 'projectId', 'revokedAt'] },
  },
]

const projectExamples: Record<string, Record<string, unknown>> = {
  'project.authority': {},
  'project.list': {},
  'project.get': { project: 'example-project' },
  'project.access.resolve': { project: 'example-project' },
  'project.resources': { project: 'example-project' },
  'project.membership': { project: 'example-project', subjects: '["alice"]' },
  'project.create': { project: 'example-project', team: 'example-team', definition: exampleDefinition, 'operation-id': 'project-create-1' },
  'project.update': { project: 'example-project', definition: exampleDefinition, 'operation-id': 'project-update-1', 'expected-revision': 1 },
  'project.roles.get': { project: 'example-project' },
  'project.roles.create': { project: 'example-project', role: 'env-admin', name: '环境管理员', capabilities: '["env.manage"]', 'expected-revision': 0, 'operation-id': 'role-create-1' },
  'project.roles.update': { project: 'example-project', role: 'env-admin', name: '环境管理员', capabilities: '["env.manage","testcase.manage"]', 'expected-revision': 1, 'operation-id': 'role-update-1' },
  'project.roles.delete': { project: 'example-project', role: 'env-admin', 'expected-revision': 2, 'operation-id': 'role-delete-1' },
  'project.roles.assign': { project: 'example-project', user: 'bob', 'role-ids': '["env-admin"]', 'expected-revision': 1, 'operation-id': 'role-assign-1' },
  'project.roles.import': { project: 'example-project', 'source-project': 'template-project', 'expected-revision': 0, 'operation-id': 'role-import-1' },
  'project.api-token.list': { project: 'example-project' },
  'project.api-token.create': { project: 'example-project', name: 'GitHub Actions CI', scope: ['quality:report'], 'expires-in-days': 90 },
  'project.api-token.revoke': { project: 'example-project', 'token-id': '22222222-2222-4222-8222-222222222222' },
  'binding.list': { project: 'example-project' },
  'binding.selected': { project: 'example-project' },
  'binding.inventory': {},
  'binding.remove': { project: 'example-project', binding: 'worktree', 'operation-id': 'binding-remove-1', 'expected-revision': 1, 'expected-selection-revision': 1 },
  'binding.match': { cwd: '/work/repo' },
  'binding.set': { project: 'example-project', binding: 'worktree', root: '/work/repo', 'operation-id': 'binding-set-1', 'expected-revision': 0 },
  'binding.select': { project: 'example-project', binding: 'worktree', 'operation-id': 'binding-select-1', 'expected-revision': 0 },
  'binding.resolve': { project: 'example-project' },
  'binding.verify-snapshot': { project: 'example-project', binding: 'worktree', 'binding-revision': 1, root: '/work/repo' },
  'binding.repository-resolve': { project: 'example-project', repository: 'repo-1', binding: 'worktree', 'binding-revision': 1, root: '/work/repo' },
  'workspace.inspect': { team: 'example-team', root: '/work/repo' },
  'workspace.create': { team: 'example-team', root: '/work/repo', fingerprint: 'a'.repeat(64), definition: exampleDefinition, 'operation-id': 'workspace-create-1' },
  'workspace.reconcile': { team: 'example-team', root: '/work/repo', fingerprint: 'a'.repeat(64), definition: exampleDefinition, 'operation-id': 'workspace-create-1' },
}

const projectOutputs: Record<string, string> = {
  'project.authority': 'contractVersion and authenticated subject.',
  'project.list': 'contractVersion and projects, an array of authorized ProjectRead records.',
  'project.get': 'ProjectRead: contractVersion, subject, project and permissions {read,write}.',
  'project.access.resolve': 'ProjectAccess: contractVersion, subject, projectId, projectRevision, teamId, membershipRevision, businessOwnerId, visibility, access, rolesRevision, roleIds, capabilities and permissions {read,contribute,manage,loadContext}.',
  'project.resources': 'contractVersion, projectId, revision and resources.',
  'project.membership': 'contractVersion, projectId, projectRevision, teamId, policy and subjects {subject,eligible,reason?}.',
  'project.create': 'ProjectRead: contractVersion, subject, committed project and current permissions {read,write}.',
  'project.update': 'ProjectRead: contractVersion, subject, committed project and current permissions {read,write}; replay rechecks current permissions.',
  'project.roles.get': 'ProjectAuthorizationConfig: contractVersion, projectId, teamId, businessOwnerId, revision, defaultMemberCapabilities, roles, assignments, actorCapabilities and canManageRoles.',
  'project.roles.create': 'Updated ProjectAuthorizationConfig after creating a custom role.',
  'project.roles.update': 'Updated ProjectAuthorizationConfig after updating a custom role.',
  'project.roles.delete': 'Updated ProjectAuthorizationConfig after deleting a custom role.',
  'project.roles.assign': 'Updated ProjectAuthorizationConfig after replacing a member role assignment.',
  'project.roles.import': 'Updated ProjectAuthorizationConfig after copying custom roles from another project in the same team.',
  'project.api-token.list': '{ items: ApiTokenSummary[] } listing all scoped API tokens bound to the project with creator metadata (never returns plaintext tokens or hashes).',
  'project.api-token.create': 'ApiTokenCreated { id, userId, createdByUsername, name, tokenPrefix, projectId, scopes, expiresAt, token, ... }; plaintext token is returned once.',
  'project.api-token.revoke': 'Revoked ApiTokenSummary for the specified project-scoped API token.',
  'binding.list': 'contractVersion, bindings and selection {revision,bindingId}.',
  'binding.selected': 'DirectoryResolution with selection {revision,bindingId} and project details; invalid results return valid=false with reason and diagnostic.',
  'binding.inventory': 'Current account/service metadata only: contractVersion, count, fingerprint, subject, serviceBindingId and businessUrl; no project identifiers or paths.',
  'binding.remove': 'Removed directory binding and resulting selection. Requires current project read permission, binding and selection revisions. Clears a selected binding with a new selection revision; never deletes files. Stable operationId replays exactly.',
  'binding.match': 'DirectoryBindingMatchResult: contractVersion, subject, businessUrl, serviceBindingId, canonical execution cwd (never replaced by binding.root), resolution (unique|ambiguous|none) and matches [{matchKind (exact|ancestor|worktree),binding,selected,project,permissions}]. Worktree matches require reciprocal Git registration and the same real common directory as a bound checkout root; no binding is written.',
  'binding.set': 'On success the DirectoryBinding {projectId,bindingId,revision,root}; an invalid directory returns a DirectoryResolution with valid=false, reason and diagnostic.',
  'binding.select': 'DirectorySelection {revision,bindingId}.',
  'binding.resolve': 'DirectoryResolution: contractVersion and valid; invalid results include reason, diagnostic and sometimes binding; valid results include the inspected root, binding and subject.',
  'binding.verify-snapshot': 'DirectorySnapshotVerification: contractVersion and valid; failures include reason and diagnostic, while success includes subject, bindingState and optional currentRevision.',
  'binding.repository-resolve': 'DirectoryResolution: contractVersion, valid, subject, binding and resolved repository root (or reason and diagnostic when invalid).',
  'workspace.inspect': 'WorkspaceScan: canonical root, fingerprint and discovered repositories [{repositoryId,remoteUrl,identity,directories}].',
  'workspace.create': 'On success ProjectRead {contractVersion,subject,project,permissions}; if the workspace changed after inspect, {state:"workspace-review-required",diagnostic}.',
  'workspace.reconcile': '{state:"succeeded",projectId,root} when the original creation receipt and local default binding are confirmed.',
}

function buildDocumentation(item: PluginCliContribution): PluginCliContribution {
  if (item.documentation) return item
  const options = item.definition.options ?? []
  const properties = Object.fromEntries(options.map(option => [
    option.name,
    option.repeatable && option.name === 'scope'
      ? { type: 'array', items: { type: 'string', pattern: apiTokenScopePattern.source }, minItems: 1, maxItems: apiTokenMaxScopes, description: option.description }
      : option.repeatable && option.enum
        ? { type: 'array', items: { enum: option.enum }, minItems: 1, maxItems: option.enum.length, description: option.description }
        : option.repeatable
          ? { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' }, minItems: 1, maxItems: 64, description: option.description }
          : option.name === 'expires-in-days'
            ? { type: 'integer', minimum: 1, maximum: apiTokenMaxExpiryDays, description: option.description }
            : option.type === 'integer'
              ? { type: 'integer', minimum: item.action === 'project.update' || item.action === 'binding.verify-snapshot' || item.action === 'binding.repository-resolve' ? 1 : 0, maximum: Number.MAX_SAFE_INTEGER, description: option.description }
              : option.name === 'definition' || option.name === 'input'
                ? { type: 'string', description: projectDefinitionDescription }
              : option.name === 'subjects' || option.name === 'resource-ids' || option.name === 'capabilities' || option.name === 'role-ids'
                ? { type: 'string', description: 'JSON array of strings.' }
                : option.name === 'name'
                  ? { type: 'string', minLength: 1, maxLength: item.action === 'project.api-token.create' ? 128 : 40, description: option.description }
                  : option.name === 'description'
                    ? { type: 'string', maxLength: 200, description: option.description }
                    : option.name === 'token-id'
                      ? { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$', description: option.description }
                      : option.name === 'root' || option.name === 'canonical-root' || option.name === 'path' || option.name === 'repository-identity' || option.name === 'cwd'
                        ? { type: 'string', minLength: 1, maxLength: 4096, description: option.description }
                        : { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$', description: option.description },
  ]))
  const required = options.filter(option => option.required).map(option => option.name)
  const extraConstraint = item.action === 'project.create' || item.action === 'project.update' || item.action === 'workspace.create' || item.action === 'workspace.reconcile'
    ? { oneOf: [{ required: ['definition'] }, { required: ['input'] }] }
    : item.action === 'project.membership'
      ? { oneOf: [{ required: ['subjects'] }, { required: ['subject'] }] }
      : item.action === 'binding.match'
        ? { oneOf: [{ required: ['path'] }, { required: ['cwd'] }] }
        : item.action === 'binding.resolve'
          ? { oneOf: [{ required: ['project'] }, { required: ['path'] }, { required: ['cwd'] }] }
          : {}
  return {
    ...item,
    documentation: {
      summary: item.definition.description,
      inputSchema: { type: 'object', properties, required, ...extraConstraint, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          status: { enum: ['ok', 'rejected', 'unknown'] },
          value: { description: projectOutputs[item.action] ?? (() => { throw new Error(`Missing project CLI output documentation: ${item.action}`) })() },
          error: { type: 'object', description: 'Error code and message.' },
        },
        required: ['status'],
      },
      examples: [
        { description: 'Example values', values: projectExamples[item.action]! },
        ...(item.action === 'binding.match' ? [{ description: 'Match the current working directory against bound projects (standalone mode)', values: { path: '.' } }] : []),
        ...(item.action === 'binding.resolve' ? [{ description: 'Resolve the current working directory to its bound project (standalone mode)', values: { path: '.' } }] : []),
      ],
      errors: standardErrors,
    },
  }
}

export const projectCliContributions: PluginCliContribution[] = [
  ...rawContributions.map(buildDocumentation),
]

export function projectCliInvocation(value: unknown): WorkInvocationContext | undefined {
  const input = object(value), values = object(input.values)
  return values.context === undefined ? undefined : checkedWorkInvocationContext(values.context)
}

export function projectCliPathResolveInput(value: unknown): { path: string } | undefined {
  const input = object(value)
  if (input.action !== 'binding.resolve') return undefined
  keys(input, ['action', 'values'])
  const values = object(input.values)
  keys(values, ['project', 'path', 'cwd', 'binding', 'binding-revision'])
  if (values.path !== undefined && values.cwd !== undefined) return fail(400, 'invalid-input', 'specify at most one of --path or --cwd')
  const targetPath = values.path ?? values.cwd
  if (targetPath === undefined) return undefined
  if (values.project !== undefined) return fail(400, 'invalid-input', 'specify at most one of --project or --path/--cwd')
  if (values.binding !== undefined || values['binding-revision'] !== undefined) return fail(400, 'invalid-input', '--binding and --binding-revision cannot be combined with --path or --cwd')
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.length > 4096 || targetPath.includes('\0')) return fail(400, 'invalid-input', 'Invalid path')
  return { path: targetPath }
}

export function projectCliInput(value: unknown, expectedIdentity?: import('@icode-teams/plugin-sdk/host').ClientRequestIdentity): ProjectClientCommand {
  const input = object(value); keys(input, ['action', 'values'])
  const contribution = projectCliContributions.find(c => c.action === input.action)
  if (!contribution) return fail(400, 'unsupported-action', 'Project CLI command is not declared')
  const values = object(input.values), options = contribution.definition.options ?? []
  keys(values, options.map(option => option.name))
  for (const option of options) {
    const raw = values[option.name]
    if (raw === undefined && !option.required) continue
    if (option.repeatable) {
      if (!Array.isArray(raw) || !raw.length || !raw.every(item => typeof item === 'string')) return fail(400, 'invalid-input', `Invalid ${option.name}`)
    } else if (typeof raw !== (option.type === 'integer' ? 'number' : option.type) || typeof raw === 'number' && !Number.isSafeInteger(raw)) {
      return fail(400, 'invalid-input', `Invalid ${option.name}`)
    }
  }
  if (contribution.action === 'binding.match') {
    if (values.path !== undefined && values.cwd !== undefined) return fail(400, 'invalid-input', 'specify at most one of --path or --cwd')
    if (values.path === undefined && values.cwd === undefined) return fail(400, 'invalid-input', 'either --path or --cwd (e.g. --path .) is required')
  }
  if (contribution.action === 'binding.resolve') {
    if (values.path !== undefined && values.cwd !== undefined) return fail(400, 'invalid-input', 'specify at most one of --path or --cwd')
    const hasPath = values.path !== undefined || values.cwd !== undefined
    if (values.project !== undefined && hasPath) return fail(400, 'invalid-input', 'specify at most one of --project or --path/--cwd')
    if (values.project === undefined && !hasPath) return fail(400, 'invalid-input', 'either --project or --path (or --cwd, e.g. --path .) is required')
    if (hasPath) return fail(400, 'invalid-input', '--path/--cwd resolution requires the project-management client binding resolver')
  }
  if (contribution.action === 'project.create' || contribution.action === 'project.update' || contribution.action === 'workspace.create' || contribution.action === 'workspace.reconcile') {
    if (values.definition !== undefined && values.input !== undefined) return fail(400, 'invalid-input', 'specify at most one of --definition or --input')
    if (values.definition === undefined && values.input === undefined) return fail(400, 'invalid-input', 'either --definition or --input is required')
  }
  if (contribution.action === 'project.membership') {
    if (values.subjects !== undefined && values.subject !== undefined) return fail(400, 'invalid-input', 'specify at most one of --subjects or --subject')
    if (values.subjects === undefined && values.subject === undefined) return fail(400, 'invalid-input', 'either --subjects or --subject is required')
  }
  if (contribution.action === 'project.resources' && values['resource-ids'] !== undefined && values['resource-id'] !== undefined) {
    return fail(400, 'invalid-input', 'specify at most one of --resource-ids or --resource-id')
  }
  const names: Record<string, string> = {
    project: 'projectId',
    team: 'teamId',
    repository: 'repositoryId',
    binding: 'bindingId',
    'canonical-root': 'canonicalRoot',
    'operation-id': 'operationId',
    'expected-revision': 'expectedRevision',
    'expected-selection-revision': 'expectedSelectionRevision',
    'binding-revision': input.action === 'binding.verify-snapshot' || input.action === 'binding.repository-resolve' ? 'revision' : 'expectedRevision',
    'resource-ids': 'resourceIds',
    'resource-id': 'resourceIds',
    subject: 'subjects',
    input: 'definition',
    'expected-identity': 'expectedIdentity',
    'repository-identity': 'repositoryIdentity',
    role: 'roleId',
    user: 'userId',
    'role-ids': 'roleIds',
    'source-project': 'sourceProjectId',
    scope: 'scopes',
    'expires-in-days': 'expiresInDays',
    'token-id': 'tokenId',
    ...(input.action === 'binding.match' ? { path: 'cwd' } : {}),
  }
  const mapped: Record<string, unknown> = { action: contribution.action }
  for (const [key, raw] of Object.entries(values)) {
    if (key === 'context') continue
    if (['definition', 'input', 'subjects', 'resource-ids', 'expected-identity', 'capabilities', 'role-ids'].includes(key)) {
      try {
        mapped[names[key] ?? key] = JSON.parse(String(raw))
      } catch {
        return fail(400, 'invalid-input', `Invalid JSON for --${key}`)
      }
      continue
    }
    mapped[names[key] ?? key] = raw
  }
  if (contribution.action === 'project.roles.create' || contribution.action === 'project.roles.update') {
    mapped.description ??= ''
  }
  if (contribution.action === 'workspace.create' || contribution.action === 'workspace.reconcile') {
    mapped.canonicalRoot ??= mapped.root
  }
  if (['workspace.inspect', 'workspace.create', 'workspace.reconcile'].includes(contribution.action) && expectedIdentity) {
    mapped.expectedIdentity = expectedIdentity
  }
  const invocation = projectCliInvocation(value)
  if (invocation) {
    mapped.projectId ??= invocation.scope.projectId
  }
  return command(mapped) as ProjectClientCommand
}

export const projectCliRejectedInput = (error: unknown): PluginCliResult => ({
  status: 'rejected',
  error: { code: 'invalid-input', message: error instanceof Error ? error.message : String(error) },
})

export function projectCliResult(value: unknown): PluginCliResult {
  if (value && typeof value === 'object' && 'valid' in value && value.valid === false) {
    if (!('reason' in value) || typeof value.reason !== 'string' || !value.reason || !('diagnostic' in value) || typeof value.diagnostic !== 'string' || !value.diagnostic) throw new Error('Invalid project directory result')
    const code = value.reason === 'binding-missing' ? 'not-found' : value.reason === 'binding-revision-conflict' ? 'revision-conflict' : 'invalid-input'
    return { status: 'rejected', error: { code, message: `${value.reason}: ${value.diagnostic}` } }
  }
  return { status: 'ok', value }
}

export function projectCliError(error: unknown): PluginCliResult {
  const status = (error as { status?: unknown })?.status
  const code = status === 401 || status === 403 ? 'permission-denied' : status === 400 || status === 422 ? 'invalid-input' : status === 404 ? 'not-found' : status === 409 ? 'revision-conflict' : status === 501 || status === 503 ? 'unsupported' : 'result-unknown'
  return { status: code === 'result-unknown' ? 'unknown' : 'rejected', error: { code, message: error instanceof Error ? error.message : String(error) } }
}

export function registerProjectCommands(registry: { register(command: Registration): void }, call: (input: ProjectClientCommand, invocation?: WorkInvocationContext) => Promise<unknown>) {
  for (const contribution of projectCliContributions) registry.register({
    definition: contribution.definition,
    async execute(values) {
      let input: ProjectClientCommand
      try { input = projectCliInput({ action: contribution.action, values }) } catch (error) { return { exitCode: 1, value: projectCliRejectedInput(error) } }
      let result: PluginCliResult
      try { result = projectCliResult(await call(input, projectCliInvocation({ values }))) } catch (error) { result = projectCliError(error) }
      return { exitCode: result.status === 'ok' ? 0 : result.status === 'unknown' ? 3 : 1, value: result }
    },
  })
}
