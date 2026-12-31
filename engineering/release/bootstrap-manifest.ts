// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { archiveClientArtifact } from './archive-client-artifact.js'
import { checkedClientBootstrapContract, type ClientBootstrapPlatform } from './contracts/client-install.js'
import { execFileSync } from 'node:child_process'
import { chmod, link, lstat, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createTarArchive } from '../../framework/shared/archive/safe-tar.js'
import { sha256 } from './src/releases.js'
import { observeLocal } from '../../observability/telemetry/src/observe-local.js'
import { releaseSource } from './release-source.js'

async function packNode(directory: string, platform: string, version: string, app: string, archive: string) {
  const windows = platform === 'win32-x64'
  const root = `node-v${version}-${windows ? 'win-x64' : platform}`
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length !== 2 || !entries.some(entry => entry.name === app && entry.isFile())
    || !entries.some(entry => entry.name === root && entry.isDirectory())
    || (!windows && !(await lstat(resolve(directory, root, 'bin'))).isDirectory())) {
    throw new Error(`unexpected bootstrap staging contents: ${platform}`)
  }
  const binary = `${root}/${windows ? 'node.exe' : 'bin/node'}`
  const license = `${root}/LICENSE`
  const paths = [binary, license]
  const epoch = new Date('2000-01-01T00:00:00.000Z')
  const components = []
  for (const path of paths) {
    const file = resolve(directory, path)
    const info = await lstat(file)
    if (!info.isFile() || !info.size) throw new Error(`invalid Node runtime member: ${path}`)
    await chmod(file, path === binary ? 0o755 : 0o644)
    await utimes(file, epoch, epoch)
    components.push({ type: path === binary ? 'application' : 'file', name: path, version,
      hashes: [{ alg: 'SHA-256', content: sha256(await readFile(file)) }] })
  }
  if (windows) {
    execFileSync('zip', ['-X', '-q', archive, ...paths], { cwd: directory, env: { ...process.env, TZ: 'UTC' } })
  } else {
    await createTarArchive({ file: resolve(directory, archive), cwd: directory, gzip: true, portable: true, mtime: epoch }, paths)
  }
  await rm(resolve(directory, root), { recursive: true })
  return { bomFormat: 'CycloneDX', specVersion: '1.5', version: 1, components }
}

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
const platforms: Record<string, { nodeSbom: Awaited<ReturnType<typeof packNode>>; files: Record<string, { sha256: string; size: number }> }> = {}
await mkdir(artifactRoot, { recursive: true })
for (const [platform, names] of Object.entries(layout)) {
  const files: Record<string, { sha256: string; size: number }> = {}
  const [app, runtime, sums] = names
  const nodeSbom = await packNode(resolve(directory, platform), platform, nodeVersion, app, runtime)
  for (const name of names) {
    if (name === sums) {
      await writeFile(resolve(directory, platform, sums), `${files[app].sha256}  ${app}\n${files[runtime].sha256}  ${runtime}\n`, { flag: 'wx', flush: true })
    }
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
  platforms[platform] = { files, nodeSbom }
}
await writeFile(`${directory}/manifest.json`, JSON.stringify({ schemaVersion: 1, version, maturity, source: releaseSource(ref, commit), builtAt, bom, nodeVersion, platforms }))
operation.event('client.bootstrap.published', { version, platforms: Object.keys(platforms).length, files: Object.values(platforms).reduce((total, item) => total + Object.keys(item.files).length, 0) })
})
