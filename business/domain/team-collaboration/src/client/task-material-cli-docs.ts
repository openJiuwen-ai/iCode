// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliActionDocumentation } from '@icode-teams/plugin-sdk/host'

type Schema = Record<string, unknown>
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({ type: 'object', properties, required, additionalProperties: false })
const text: Schema = { type: 'string', minLength: 1, maxLength: 128, description: 'No control characters or unpaired surrogates.' }
const ver: Schema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
const scope = { ...obj({ projectId: text, taskId: text }), description: 'Required in standalone mode; supplied and pinned by the bound session when omitted.' }
const version = { materialId: text, version: ver }
const sourceFields = {
  sourcePath: { type: 'string', minLength: 1, maxLength: 512, description: 'Actual relative source path; requires repositoryRoot. Omit all repository fields for temporary/generated files.' },
  repositoryRoot: { type: 'string', description: 'Explicit absolute Git worktree root. Source is recorded as client-observed, never server-verified.' },
  sourceCommit: { type: 'string', pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$', description: 'Optional full Git commit; requires sourcePath and repositoryRoot. The commit blob must match the uploaded bytes, including for temporary copies or historical paths.' },
}
const materialRef = obj({ kind: { const: 'task-material' }, scope: obj({ projectId: text, taskId: text }), ...version })
const list = obj({ limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: { type: 'string', minLength: 1, maxLength: 2048 }, nodeId: text, query: {type:'string',minLength:1,maxLength:240,description:'All keywords (Han word boundaries, other terms literal) in name or URL; listing never reads bytes.'}, kind:{enum:['file','url','reference']}, createdBy:text }, ['limit'])
const reference: Schema = { oneOf: [obj({ ...version, name: { type: 'string', minLength: 1, maxLength: 255 }, kind: { const: 'url' }, url: { type: 'string', maxLength: 4096, description: 'Credential-free HTTP(S) URL.' } }), obj({ ...version, name: { type: 'string', minLength: 1, maxLength: 255 }, kind: { const: 'reference' }, reference: materialRef })] }
const link = { ...obj({ ...version, linkId: text, expectedLinkId: { ...text, description: 'Current link identity from the previous receipt/list; required when replacing the current submission.' }, nodeId: { ...text, description: 'Target node ID; defaults to the launch node unless explicitly selected.' }, roundId: text, resultId: text, resultVersion: { const: 1 }, deliverableKey: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]*$', description: 'Optional node deliverable key declared by the node standard or flow.' } }, ['materialId', 'version', 'linkId', 'roundId']), allOf: [{ if: { anyOf: [{ required: ['resultId'] }, { required: ['resultVersion'] }] }, then: { required: ['resultId', 'resultVersion'] } }] }
const scopeExample = { projectId: 'project-1', taskId: 'task-1' }, versionExample = { materialId: 'material-1', version: 1 }
const fields: Record<string, Schema> = { reference, complete: obj(version), publish: obj(version), get: obj(version), list, link }
const examples: Record<string, object> = { reference: { ...versionExample, name: 'Reference', kind: 'url', url: 'https://example.com/evidence' }, complete: versionExample, publish: versionExample, get: versionExample, list: { limit: 20 }, link: { ...versionExample, linkId: 'link-1', nodeId: 'node-1', roundId: 'round-1' } }
const downloadFields = obj({ materialId: text, version: ver }, ['materialId'])
const errors = { 'invalid-input': 'The material command, selected file or reference is invalid.', 'permission-denied': 'Current target task access and material author authority are required.', 'not-found': 'The fixed task, material version or target was not found.', 'revision-conflict': 'The operation identity, immutable version or current state conflicts.', unsupported: 'Required object storage capability is unavailable or the material is an external URL.', 'result-unknown': 'Reconcile the original operation and immutable version before retrying.' }
export function taskMaterialDocumentation(action: string): PluginCliActionDocumentation {
  const upload = action === 'upload', download = action === 'download', deliver = action === 'deliver', write = !['get', 'list', 'download'].includes(action)
  if (!upload && !download && !deliver && !fields[action]) throw new Error('Missing task material action documentation')
  const inputSchema = upload
    ? obj({ scope, ...version, path: { type: 'string', description: 'Absolute path to an owned, regular file of at most 20 MiB; symlinks are rejected.' }, contentType: { type: 'string', description: 'Valid media type.' }, ...sourceFields, operationId: text }, ['materialId', 'version', 'path', 'contentType'])
    : deliver
      ? { ...obj({ scope, ...version, path: { type: 'string', description: 'Absolute path to an owned, regular file of at most 20 MiB; symlinks are rejected.' }, contentType: { type: 'string', description: 'Valid media type.' }, ...sourceFields, expectedLinkId: { ...text, description: 'Current link identity; required to replace a previous submitted version.' }, linkId: { ...text, description: 'Optional link identity; deterministically derived from operation-id when omitted.' }, nodeId: { ...text, description: 'Target node ID; defaults to the launch node unless explicitly selected.' }, roundId: text, resultId: text, resultVersion: { const: 1 }, deliverableKey: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]*$', description: 'Optional node deliverable key declared by the node standard or flow.' }, operationId: text }, ['materialId', 'version', 'path', 'contentType', 'roundId']), allOf: [{ if: { required: ['resultVersion'] }, then: { required: ['resultId'] } }] }
      : download
        ? obj({ contractVersion: { const: 1 }, action: { const: 'task.material.download' }, scope, input: downloadFields, output: { type: 'string', description: 'Optional absolute file path for atomic save; required for binary or >256 KiB materials.' } }, ['input'])
        : obj({ contractVersion: { const: 1 }, action: { const: `task.material.${action}` }, scope, input: fields[action], ...(write ? { operationId: text } : {}) }, ['input'])
  const body = upload
    ? { scope: scopeExample, ...versionExample, path: '/absolute/path/evidence.txt', contentType: 'text/plain' }
    : deliver
      ? { scope: scopeExample, ...versionExample, path: '/absolute/path/evidence.txt', contentType: 'text/plain', nodeId: 'node-1', roundId: 'round-1' }
      : download
        ? { scope: scopeExample, input: versionExample }
        : { contractVersion: 1, action: `task.material.${action}`, scope: scopeExample, input: examples[action] }
  return {
    summary: upload
      ? 'Upload a selected file; completion and publication are separate actions.'
      : deliver
        ? 'Upload, verify, publish and link a selected file in one idempotent command (upload -> complete -> publish -> link). Derives deterministic sub-operation IDs from --operation-id; any stage failure reports the failed stage and committed receipts explicitly.'
        : download
          ? 'Read or download a published task material body via authorized content streaming. Use --material <id> [--version <n>] [--output <path>] (or --input JSON); omits --output to return UTF-8 text inline for lightweight text/Markdown/JSON files (<=256 KiB).'
          : `${action} an immutable task material version`,
    inputSchema,
    outputSchema: {
      type: 'object',
      required: ['status'],
      properties: {
        status: { enum: ['ok', 'rejected', 'unknown'] },
        value: {
          type: 'object',
          description: action === 'list'
            ? 'contractVersion, materials, links, nextCursor and hasMore.'
            : action === 'get'
              ? 'contractVersion and the fixed material metadata.'
              : download
                ? 'contractVersion, material, contentType, sizeBytes, sha256, and either encoding+text (inline UTF-8) or outputPath (atomic disk write).'
                : upload
                  ? 'contractVersion, operationId, material and transfer (uploaded, already-present or already-verified); upload is not publication.'
                  : deliver
                    ? 'contractVersion, operationId, stage="linked", completedStages, transfer, material, link, optional changeSequence and per-stage receipts {upload,complete,publish,link}.'
                    : 'contractVersion, operationId, material and optional link/changeSequence.',
        },
        error: { type: 'object', description: 'code and message' },
      },
    },
    examples: [{ description: `Use material ${action}`, values: { input: JSON.stringify(body), ...(write ? { 'operation-id': 'material-op-1' } : {}) } }],
    errors,
  }
}
