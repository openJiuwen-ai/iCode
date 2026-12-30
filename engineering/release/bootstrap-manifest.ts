// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { archiveClientArtifact } from './archive-client-artifact.js'
import { checkedClientBootstrapContract, type ClientBootstrapPlatform } from './contracts/client-install.js'
import { execFileSync } from 'node:child_process'
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { sha256 } from './src/releases.js'
import { observeLocal } from '../../observability/telemetry/src/observe-local.js'
import { releaseSource } from './release-source.js'

const [version, directoryArgument, bomFile] = process.argv.slice(2)
if (!version || !directoryArgument || !bomFile || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('usage: bootstrap-manifest.ts VERSION DIRECTORY BOM_FILE')
const directory = resolve(directoryArgument)
await observeLocal(resolve(directory, '../../..'), 'client.bootstrap.publish', { version }, async operation => {
const artifactRoot = resolve(process.env.ICODE_ARTIFACT_ARCHIVE_DIR ?? resolve(directory, '../../..', 'sha256'))
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const ref = process.env.ICODE_GIT_REF ?? git('rev-parse', '--abbrev-ref', 'HEAD')
const commit = process.env.ICODE_GIT_COMMIT ?? git('rev-parse', 'HEAD')
const builtAt = process.env.ICODE_BUILD_TIME ?? git('show', '-s', '--format=%cI', commit)
const maturity = version.includes('-') ? 'prerelease' : 'stable'
if (!/^[a-f0-9]{40}$/.test(commit) || !ref || !Number.isFinite(Date.parse(builtAt))) throw new Error('valid Git ref, commit and build time are required')
if (process.env.ICODE_RELEASE_PUBLISH === '1' && maturity === 'stable' && !['main', 'refs/heads/main'].includes(ref)) throw new Error('stable releases must be published from main')

const bom = JSON.parse(await readFile(bomFile, 'utf8'))
if (bom.product !== 'icode-teams-client' || bom.version !== version) throw new Error('bootstrap BOM identity mismatch')
checkedClientBootstrapContract(bom.bootstrap)
const nodeVersion = process.env.ICODE_NODE_VERSION
if (!nodeVersion || !/^\d+\.\d+\.\d+$/.test(nodeVersion)) throw new Error('bootstrap Node runtime version is required')

const layout = {
  'darwin-arm64': ['app.zip', 'runtime.tar.gz', 'SHA256SUMS.txt'],
  'darwin-x64': ['app.zip', 'runtime.tar.gz', 'SHA256SUMS.txt'],
  'linux-x64': ['app.tar.gz', 'runtime.tar.gz', 'SHA256SUMS.txt'],
  'linux-arm64': ['app.tar.gz', 'runtime.tar.gz', 'SHA256SUMS.txt'],
  'win32-x64': ['app.zip', 'runtime.zip', 'SHA256SUMS.txt'],
} as const satisfies Record<ClientBootstrapPlatform, readonly string[]>
const platforms: Record<string, { files: Record<string, { sha256: string; size: number }> }> = {}
await mkdir(artifactRoot, { recursive: true })
for (const [platform, names] of Object.entries(layout)) {
  const files: Record<string, { sha256: string; size: number }> = {}
  for (const name of names) {
    const file = `${directory}/${platform}/${name}`
    const bytes = await readFile(file)
    const digest = sha256(bytes)
    const blob = `${artifactRoot}/${digest}`
    try { await writeFile(blob, bytes, { flag: 'wx', mode: 0o644 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (sha256(await readFile(blob)) !== digest) throw new Error(`corrupt artifact archive entry: ${digest}`)
    }
    await archiveClientArtifact(resolve(artifactRoot, '..', 'client-sha256'), bytes, digest)
    await rm(file)
    await link(blob, file)
    files[name] = { sha256: digest, size: bytes.byteLength }
  }
  platforms[platform] = { files }
}
await writeFile(`${directory}/manifest.json`, JSON.stringify({ schemaVersion: 1, version, maturity, source: releaseSource(ref, commit), builtAt, bom, nodeVersion, platforms }))
operation.event('client.bootstrap.published', { version, platforms: Object.keys(platforms).length, files: Object.values(platforms).reduce((total, item) => total + Object.keys(item.files).length, 0) })
})
