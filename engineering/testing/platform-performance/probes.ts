// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { currentClientPlatformApis } from '../client-platform-fixture.js'
import { build } from 'esbuild'
import { join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { describePlugin } from '../../release/plugin-release.js'
import type { FeatureBundleManifest } from '../../../framework/shared/plugin-contracts/declarations.js'

export async function packedSource(kind: 'service' | 'client' | 'ui') {
  const result = await build({ entryPoints: [`framework/tests/fixtures/platform-performance/${kind}.ts`], bundle: true, write: false, format: 'esm', platform: 'node' })
  return result.outputFiles[0]!.text
}
export async function serviceProbe(url: string, id: string, database = false, version = '1.0.0') {
  const source = (await packedSource('service')).replaceAll('1.0.0', version)
  const artifact = Buffer.from(JSON.stringify({ componentId: id, featureId: id, version, hostApi: 'server-v5',
    entry: 'server.js', contract: 'contract.js', ...(database ? { database: { schema: id.replaceAll('-', '_') } } : {}),
    ...(id === 'performance-jobs' ? { backgroundJobs: { startAction: 'start', statusAction: 'status', cancelAction: 'cancel', retryAction: 'retry' } } : {}),
    files: { 'server.js': source.replace('const id = config.probeId;', `const id = ${JSON.stringify(id)};`), 'contract.js': 'export {}' } }))
  const response = await fetch(url + '/components/apply', { method: 'POST', headers: { authorization: 'Bearer performance-management', 'content-type': 'application/json' },
    body: JSON.stringify({ release: describePlugin(artifact, { artifact: 'artifact.json', publisher: 'performance' }), artifact: artifact.toString('base64') }) })
  if (!response.ok) throw new Error(`probe apply ${id}: ${response.status} ${await response.text()}`)
  await response.arrayBuffer()
}
export async function clientProbe(directory: string, id = 'performance-client') {
  await mkdir(directory, { recursive: true })
  const manifest: FeatureBundleManifest = { id, version: '1.0.0', hostApi: '5', business: 'business.js', contract: 'contract.js', ...(id === 'performance-client' ? { ui: 'ui.js', uiApi: '5' as const, contributions: [{ id: 'performance-startup', slot: 'startup' as const, title: 'Mechanism startup' }, { id: 'performance-page', slot: 'page' as const, title: 'Performance probe' }], cliCommands: [{ id: 'echo', action: 'cli.echo', effect: 'read' as const, inputContract: 'probe.in.v1', outputContract: 'probe.out.v1', definition: { path: ['performance', 'echo'], description: 'Mechanism echo', options: [{ name: 'sequence', type: 'integer' as const, description: 'Sequence' }] } }] } : {}) }
  const source = await packedSource('client')
  await writeFile(join(directory, 'business.js'), source.replace('config.probeId', JSON.stringify(id)))
  await writeFile(join(directory, 'contract.js'), 'export {}')
  if (id === 'performance-client') await writeFile(join(directory, 'ui.js'), await packedSource('ui'))
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
  return { manifest, artifactPath: directory }
}
export async function jsonCall(url: string, path: string, input: unknown, token: string) {
  const response = await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(20_000) })
  const value = await response.json()
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(value)}`)
  return value
}

export const sourceUiHostCapabilities = () => Object.entries(currentClientPlatformApis).map(([componentId, supportedUiApis]) => ({ componentId, version: '2.0.0', hostApi: 'component-v1', supportedUiApis: [...supportedUiApis] }))
