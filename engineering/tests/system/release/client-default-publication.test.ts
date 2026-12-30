// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../testing/flow-test.js'
import { checkpoint } from '../../../testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { sha256 } from '../../../release/src/releases.js'
const exec = promisify(execFile)

async function buildSnapshot(directory: string): Promise<Record<string, string>> {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const files: Record<string, string> = {}
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) Object.assign(files, await buildSnapshot(path))
    else files[path] = sha256(await readFile(path))
  }
  return files
}

for (const independent of [true, false]) {
flowTest(independent
  ? 'component publication archives every packaged default client plugin independently of Core'
  : 'automatic component publication passes the delivery version to client-configuration', { category: 'business', timeout: 180_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-default-publication-'))
  const traced = processTrace(flow, root, { name: 'release.publish.batch', terminal: 'ok', checkpoints: {
    published: { event: 'release.publish.completed', attributes: { mode: 'batch' } },
  } })
  const workspace = join(root, 'workspace')
  const originalBuild = await buildSnapshot(resolve('dist'))
  const version = '3.0.0-test.1'
  const independentVersion = '2.0.0-test.1'
  await traced.operation.checkpoint('published', async (assert: Assertions) => {
  const checkpoint: Assertions = assert
  try {
    await mkdir(workspace)
    const basePaths = ['.agents', 'business', 'framework', 'operations', 'observability', 'engineering', 'console', 'packages', 'package.json', 'tsconfig.json', 'LICENSE', 'NOTICE']
    const baseRoots = new Set(basePaths)
    const releaseInventory = JSON.parse(await readFile('engineering/release/release-components.json', 'utf8')) as {
      components: Record<string, { buildInputs?: string[]; sourceRoots?: string[] }>
    }
    const extraInputs = new Set<string>()
    for (const component of Object.values(releaseInventory.components)) {
      for (const entry of [...(component.buildInputs ?? []), ...(component.sourceRoots ?? [])]) {
        const normalized = entry.replace(/\/+$/, '')
        if (!baseRoots.has(normalized.split('/')[0])) extraInputs.add(normalized)
      }
    }
    for (const path of [...basePaths, ...[...extraInputs].sort()]) {
      await mkdir(dirname(join(workspace, path)), { recursive: true })
      await cp(path, join(workspace, path), {
        recursive: true, filter: source => !/(^|\/)(node_modules|dist)(\/|$)/.test(source),
      })
    }
    await symlink(resolve('node_modules'), join(workspace, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    const env = { ...traced.env, ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256'), ICODE_RELEASE_PUBLISH: '0',
      ICODE_GIT_REF: 'publication-test', ICODE_GIT_COMMIT: 'a'.repeat(40), ICODE_BUILD_TIME: '2026-01-01T00:00:00Z',
      ICODE_PLATFORM_VERSION: version, ICODE_CLIENT_CONFIGURATION_VERSION: independentVersion, ICODE_RELEASE_PLAN_FILE: undefined }
    if (independent) await exec(process.execPath, ['--import', 'tsx', 'engineering/release/build/package.ts', '--quiet'], {
      cwd: workspace, env, maxBuffer: 4 * 1024 * 1024,
    })
    await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', '--components', version, ...(independent ? ['--skip-build'] : [])], {
      cwd: workspace,
      env,
      maxBuffer: 4 * 1024 * 1024,
    })
    await traced.collect()
    const built = new Map<string, { version: string; bytes: Buffer }>()
    for (const directory of ['components', 'plugins', 'server-plugins', 'skills']) {
      const path = join(workspace, 'dist', directory)
      for (const name of await readdir(path, { recursive: true })) {
        if (!name.endsWith('artifact.json')) continue
        const bytes = await readFile(join(path, name))
        const artifact = JSON.parse(bytes.toString())
        const metadata = artifact.manifest ?? artifact
        const id = artifact.manifest ? metadata.id : metadata.componentId
        checkpoint.equal(typeof id, 'string')
        checkpoint.equal(typeof metadata.version, 'string')
        checkpoint.ok(!built.has(id), `${id} has one built publication identity`)
        built.set(id, { version: metadata.version, bytes })
      }
    }
    for (const id of await readdir(join(root, 'releases'))) {
      if (['bootstrap', 'platform', 'features'].includes(id)) continue
      const versions = await readdir(join(root, 'releases', id))
      checkpoint.equal(versions.length, 1, `${id} has one published version`)
      const release = JSON.parse(await readFile(join(root, 'releases', id, versions[0], 'manifest.json'), 'utf8'))
      checkpoint.equal(release.componentId, id)
      checkpoint.equal(release.version, versions[0])
      const bytes = await readFile(join(root, 'sha256', release.sha256))
      if (release.hostApi === 'operator-cli-v1') {
        checkpoint.equal(release.version, version, `${id} manifest version matches its publication`)
        checkpoint.match(bytes.toString('utf8', 0, 64), /^#!\/usr\/bin\/env node\n/, `${id} payload is directly executable`)
        continue
      }
      const expected = built.get(id)
      checkpoint.ok(expected, `${id} has an actual built artifact`)
      const artifact = JSON.parse(bytes.toString())
      checkpoint.equal(release.version, expected!.version, `${id} preserves its own built version`)
      checkpoint.equal(artifact.manifest?.version ?? artifact.version, expected!.version, `${id} payload version matches its publication`)
      checkpoint.equal(sha256(bytes), sha256(expected!.bytes), `${id} publishes the actual built bytes`)
    }
    checkpoint.equal(built.get('client-configuration')!.version, independent ? independentVersion : version, 'client configuration preserves independent versions and participates in automatic delivery')
    if (independent) checkpoint.notEqual(built.get('client-configuration')!.version, version, 'covers independent plugin and delivery versions')
    const defaults: string[] = []
    for (const directory of await readdir(join(workspace, 'dist/plugins'))) {
      const bundle = JSON.parse(await readFile(join(workspace, 'dist/plugins', directory, 'artifact.json'), 'utf8'))
      if (bundle.manifest?.clientInstall?.default !== true) continue
      defaults.push(bundle.manifest.id)
      const release = JSON.parse(await readFile(join(root, 'releases', bundle.manifest.id, bundle.manifest.version, 'manifest.json'), 'utf8'))
      checkpoint.equal(release.version, bundle.manifest.version)
      checkpoint.deepEqual(release.clientInstall, bundle.manifest.clientInstall)
      const bytes = await readFile(join(root, 'client-sha256', release.sha256))
      checkpoint.equal(sha256(bytes), release.sha256)
      checkpoint.equal(bytes.length, release.size)
      checkpoint.equal(JSON.parse(bytes.toString()).manifest.id, bundle.manifest.id)
    }
    checkpoint.ok(defaults.includes('client-configuration'), 'client configuration is published and archived as an actual default')
    checkpoint.ok(defaults.length > 0, 'published actual packaged defaults')
    const core = JSON.parse(await readFile(join(root, 'releases/client-core', version, 'artifact.json'), 'utf8'))
    checkpoint.deepEqual(Object.keys(core.files).sort(), ['core/index.js', 'core/plugin-worker.js', 'core/pnpm.mjs', 'core/windows-usage.exe'])
  } finally {
    await rm(root, { recursive: true, force: true })
    checkpoint.deepEqual(await buildSnapshot(resolve('dist')), originalBuild, 'publication must preserve shared build bytes and CI receipts')
  }
  })
})
}
