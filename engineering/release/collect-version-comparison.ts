// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { checkedNpmRegistry } from './src/npm-artifacts.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { collectVersionSource, writeVersionSourceSnapshot } from './src/version-source.js'

const usage = 'Run only in a trusted development/CI checkout: inspected revisions execute analyzer code.\n'
  + 'Usage: collect-version-comparison --trusted-repository PATH --branch main --registry URL --cache PATH --output FILE [--token-file FILE] [--python PATH]'
export async function runVersionComparisonCollector(args: string[], report: (message: string) => void = console.log): Promise<void> {
  const { values } = parseArgs({ args, options: {
    'trusted-repository': { type: 'string' }, branch: { type: 'string', default: 'main' }, registry: { type: 'string' },
    cache: { type: 'string' }, output: { type: 'string' }, 'token-file': { type: 'string' }, python: { type: 'string' }, help: { type: 'boolean' },
  }, strict: true, allowPositionals: false })
  if (values.help) { report(usage); return }
  if (!values['trusted-repository'] || !values.registry || !values.cache || !values.output) throw new Error(usage)
  const token = values['token-file'] ? (await readFile(resolve(values['token-file']), 'utf8')).trim() : undefined
  if (token !== undefined && (!token || /[\r\n]/.test(token))) throw new Error('invalid npm token file')
  const telemetry = setupTelemetry({ serviceName: 'version-source-collection' })
  try {
    const captured = await fetchNpmReleaseCatalog({ registry: checkedNpmRegistry(values.registry), cache: resolve(values.cache),
      ...(token ? { token } : {}), ...(process.env.NO_PROXY ? { noProxy: process.env.NO_PROXY } : {}), observe: telemetry.observe })
    if (!captured) throw new Error('npm publication catalog is not initialized')
    const snapshot = await collectVersionSource({ repository: values['trusted-repository'], branch: values.branch,
      catalog: captured.catalog, ...(values.python ? { python: values.python } : {}) })
    await writeVersionSourceSnapshot(values.output, snapshot)
    report(JSON.stringify({ output: resolve(values.output), branch: snapshot.branch, commit: snapshot.commit,
      collectedAt: snapshot.collectedAt, components: snapshot.components.length,
      changed: snapshot.components.filter(item => item.status === 'changed').map(item => item.componentId) }))
  } finally { await telemetry.shutdown() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runVersionComparisonCollector(process.argv.slice(2))
