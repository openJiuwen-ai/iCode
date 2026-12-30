// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import type { ReleaseManifest } from '../contracts/releases.js'
import { checkedDeploymentMigrations, type DeploymentMigration, type PreparedDeploymentMigration } from '../contracts/deployment-migration.js'

const exec = promisify(execFile)
export async function prepareDeploymentMigration(input: {
  migration: DeploymentMigration; release: ReleaseManifest; repository: string; output: string
  installPublishedDependencies?: boolean
}): Promise<PreparedDeploymentMigration> {
  const { migration, release, repository, output } = input
  const sourceCommit = release.source?.commit
  checkedDeploymentMigrations([migration])
  if (release.componentId !== migration.componentId || !sourceCommit || !/^[a-f0-9]{40}$/.test(sourceCommit) || !/^[a-f0-9]{64}$/.test(release.sha256)) throw new Error('migration requires the exact published component identity')
  const scratch = await mkdtemp(join(tmpdir(), 'teams-deployment-migration-'))
  try {
    const archive = join(scratch, 'source.tar'), tree = join(scratch, 'tree')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(tree)
    await exec('git', ['archive', '--format=tar', '--output', archive, sourceCommit], { cwd: repository })
    await exec('tar', ['-xf', archive, '-C', tree])
    const publishedLock = await readFile(join(tree, 'package-lock.json'))
    const sameLock = publishedLock.equals(await readFile(join(repository, 'package-lock.json')))
    if (!sameLock && !input.installPublishedDependencies) throw new Error('migration source dependency lock differs; prepare its exact dependencies before deployment')
    const entry = join(tree, migration.entrypoint)
    for (let path = entry; path.startsWith(tree + sep); path = dirname(path)) {
      const info = await lstat(path)
      if (info.isSymbolicLink() || path === entry && !info.isFile()) throw new Error('migration source must not traverse symbolic links')
    }
    if (!sameLock) {
      await exec('npm', ['ci', '--strict-ssl', '--ignore-scripts', '--include=dev', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: tree })
    }
    const modules = join(sameLock ? repository : tree, 'node_modules')
    const result = await build({ entryPoints: [entry], absWorkingDir: tree, bundle: true, write: false,
      platform: 'node', format: 'esm', target: 'node22', nodePaths: [modules],
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      metafile: true })
    for (const path of Object.keys(result.metafile!.inputs)) {
      const full = resolve(tree, path)
      if (!full.startsWith(tree + sep) && !full.startsWith(modules + sep)) throw new Error('migration imports source outside its published tree')
    }
    const bytes = result.outputFiles[0].contents, sha256 = createHash('sha256').update(bytes).digest('hex')
    const source = join(output, `migration-${migration.componentId}-${sha256}.mjs`)
    try {
      const info = await lstat(source)
      if (!info.isFile() || info.mode & 0o077 || !(await readFile(source)).equals(Buffer.from(bytes))) throw new Error('prepared migration program changed')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const pending = `${source}.${randomBytes(8).toString('hex')}.tmp`
      try { await writeFile(pending, bytes, { flag: 'wx', mode: 0o600, flush: true }); await rename(pending, source) }
      finally { await rm(pending, { force: true }) }
    }
    return { ...migration, source, sha256, version: release.version, artifactSha256: release.sha256, sourceCommit }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
