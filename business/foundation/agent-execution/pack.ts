// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { BundleArtifact } from '@icode-teams/plugin-sdk/host'
import { clientPluginBrowserBuildOptions, clientPluginNodeBuildOptions } from '@icode-teams/plugin-sdk/node/bundle-build'

const root = dirname(fileURLToPath(import.meta.url))
export async function packAgentExecution(version: string, artifactFile: string): Promise<BundleArtifact> {
  const manifest = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8')).client as BundleArtifact['manifest']
  manifest.version = version
  manifest.cliCommands = [{ id: 'work-context', definition: { path: ['agent-work', 'context'], description: 'Read the authorized Teams launch context through CLI', options: [{ name: 'input', type: 'string', required: true, description: 'Launch locator JSON {requestId,componentId}; available in ICODE_TEAMS_WORK_CONTEXT' }] }, action: 'work.context', effect: 'read', output: { kind: 'record' }, inputContract: 'agent-work.context.input.v1', outputContract: 'agent-work.context.output.v1', documentation: {
    summary: 'Read the authorized fixed launch context for this account and business owner.',
    inputSchema: { type: 'object', properties: { input: { type: 'string', maxLength: 4096, description: 'JSON object with exactly requestId and componentId. componentId is the owning business plugin componentId; requestId is the original fixed identifier.' } }, required: ['input'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['status', 'value'], properties: { status: { const: 'ok' }, value: { type: 'object', required: ['projectId', 'business', 'context', 'owner', 'launch'], properties: { projectId: { type: 'string' }, business: { type: 'object', description: 'Fixed business selection from WorkLaunchIntent.' }, context: { type: 'object', description: 'WorkContext: summary, sources, basis, guidance, reads, returns and skills.' }, owner: { type: 'object', description: 'Selected adapterId, instanceId and environment.' }, cwd: { type: 'string', description: 'Local bound directory when available.' }, launch: { type: 'object', description: 'Original componentId and requestId.' }, cli: { type: 'string', description: 'Local CLI path when configured.' } } } } },
    examples: [{ description: 'Read an existing launch context', values: { input: JSON.stringify({ componentId: 'team-collaboration', requestId: 'request-1' }) } }],
    errors: { 'invalid-input': 'The locator must contain the exact declared fields.', 'permission-denied': 'Current business authority must still match.', 'not-found': 'The fixed launch receipt must exist for this account and service.', 'result-unknown': 'A host or transport failure does not establish the outcome.' },
  } }]
  const node = await build({
    ...clientPluginNodeBuildOptions,
    entryPoints: { business: `${root}/src/client/index.ts`, contract: `${root}/src/contract.ts` },
    outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', mainFields: ['module', 'main'],
    define: { BUNDLE_VERSION: JSON.stringify(version) },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  })
  const browser = await build({
    ...clientPluginBrowserBuildOptions,
    entryPoints: { ui: `${root}/src/client/ui/index.ts` }, outdir: 'bundle', bundle: true, write: false, format: 'esm', platform: 'browser',
    define: { BUNDLE_VERSION: JSON.stringify(version) , 'process.env.NODE_ENV': '"production"' },
  })
  const artifact = { manifest, files: { ...Object.fromEntries([...node.outputFiles, ...browser.outputFiles].map(file => [basename(file.path), file.text])) } }
  await writeFile(artifactFile, JSON.stringify(artifact))
  return artifact
}
