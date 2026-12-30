// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ownerCliContributions } from './cli.js'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'


export async function packAgentManagement(version: string, artifactFile: string): Promise<BundleArtifact> {
  const directory = dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  manifest.cliCommands = [{ id: 'context-package', definition: { path: ['agent-work', 'context-package'], description: 'Bind a native session, read fixed continuation materials and confirm reading', options: [{ name: 'operation-id', type: 'string', required: true, description: 'The fixed context requestId; must match the JSON locator' }, { name: 'input', type: 'string', required: true, description: 'JSON {componentId,requestId,operation,source}; read also requires materialId and the previous page acknowledgedToken' }] }, action: 'context.entry', effect: 'write', output: { kind: 'record' }, inputContract: 'agent-context.entry.input.v1', outputContract: 'agent-context.entry.output.v1', documentation: {
    summary: 'Bind, read or confirm an exact prepared context package for its original native session.',
    inputSchema: { type: 'object', properties: { 'operation-id': { type: 'string', description: 'Exactly the requestId in input.' }, input: { type: 'string', maxLength: 16384, description: 'JSON {componentId,requestId,source,operation}. componentId is the owning business plugin componentId; source is {sessionId,cwd,owner:{adapterId:chrys,instanceId,environment:local}} with optional launch {requestId,componentId}. operation is bind, read or confirm. Only read accepts materialId (required) and acknowledgedToken (optional prior acknowledgement).' } }, required: ['operation-id', 'input'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status', 'value'], properties: { status: { const: 'ok' }, value: { type: 'object', description: 'bind returns requestId, manifestSha256, materials [{id,version,bytes,mediaType,required}] and native {sessionId,cwd}. read of text returns requestId, manifestSha256, materialId, version, offset, nextOffset, text, optional acknowledge and complete; read of binary returns requestId, manifestSha256, materialId, version, mediaType, bytes, sha256, optional localFile and acknowledge, and complete. confirm returns the ContextPackageReceipt with context=loaded and loadingEvidence=business-cli-read-confirmation.' } } },
    examples: [{ description: 'Bind the original native session', values: { 'operation-id': 'request-1', input: JSON.stringify({ componentId: 'team-collaboration', requestId: 'request-1', operation: 'bind', source: { sessionId: 'session-1', cwd: '/work/project', owner: { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' } } }) } }],
    errors: { 'invalid-input': 'Locator, operation, reader identity or acknowledgement is invalid.', 'permission-denied': 'Business authority or exact native owner no longer matches.', 'not-found': 'The pinned package or material is unavailable.', 'revision-conflict': 'The package, page acknowledgement or native identity changed.', 'result-unknown': 'Inspect the original fixed request and retain the same requestId.' },
  } }]
  manifest.cliCommands.push(...ownerCliContributions)
  const define = { BUNDLE_VERSION: JSON.stringify(version) , 'process.env.NODE_ENV': '"production"' }
  const business = await build({
    ...clientPluginNodeBuildOptions,
    entryPoints: { business: `${directory}/index.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'], define,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  })
  const browser = await build({
    ...clientPluginBrowserBuildOptions,
    entryPoints: { ui: `${directory}/ui/index.ts`, contract: `${directory}/../contract.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser', define,
  })
  const files = Object.fromEntries([...business.outputFiles, ...browser.outputFiles].map(output => [basename(output.path), output.text]))
  const artifact = { manifest, files }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
