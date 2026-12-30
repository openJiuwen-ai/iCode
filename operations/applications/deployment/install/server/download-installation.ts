// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { npmRegistryArguments } from '../../../../../engineering/release/npm-registry-config.js'
import { fetchNpmReleaseCatalog } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { exportNpmArtifact } from '../../../../../engineering/release/src/npm-artifact-export.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../../../observability/telemetry/src/operation-journal.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

const journal = operationJournal(process.env.ICODE_OBSERVATION_DIR ?? '.demo-data/logs/npm-download')
const telemetry = setupTelemetry({ serviceName: 'release-download', record: record => journal.record(record) })
try {
  const parsed = await npmRegistryArguments(process.argv.slice(2), telemetry.observe)
  if (!parsed.registry || parsed.assembleOnly) throw new Error('installation download requires an explicit npm registry')
  const values = new Map<string, string>()
  for (let index = 0; index < parsed.args.length; index += 2) {
    const [key, value] = parsed.args.slice(index, index + 2)
    if (!['--component', '--version', '--output'].includes(key!) || !value || value.startsWith('--') || values.has(key!)) throw new Error('usage: --registry URL --component server-install --version VERSION --output FILE')
    values.set(key!, value)
  }
  const component = values.get('--component'), version = values.get('--version'), output = values.get('--output')
  if (component !== 'server-install' || !version || !output) throw new Error('server installation identity and output are required')
  const catalog = await fetchNpmReleaseCatalog(parsed.registry, undefined, { releases: [{ componentId: component, version }] })
  const release = catalog?.catalog.releases[component]?.[version] as ReleaseManifest | undefined
  if (!release?.npmArtifact || (catalog?.catalog.withdrawn ?? []).some(item => item.componentId === component && item.version === version)) throw new Error('installation version is missing or withdrawn')
  const exported = await exportNpmArtifact(parsed.registry, { npmArtifact: release.npmArtifact, filename: release.artifact, sha256: release.sha256, size: release.size! }, resolve(parsed.registry.cache, 'exports'))
  const target = resolve(output)
  await mkdir(dirname(target), { recursive: true })
  await copyFile(exported, target, constants.COPYFILE_EXCL)
  await writeFile(`${target}.manifest.json`, JSON.stringify(release, null, 2) + '\n', { flag: 'wx' })
  process.stdout.write(JSON.stringify({ file: target, manifest: `${target}.manifest.json`, version, sha256: release.sha256, catalogRevision: catalog!.catalog.revision }) + '\n')
} finally { await telemetry.shutdown(); await journal.close() }
