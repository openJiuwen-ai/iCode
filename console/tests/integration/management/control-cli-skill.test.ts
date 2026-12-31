// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { caseTest, checkpoint, type Flow } from '../../../../engineering/testing/flow-test.js'
import { executablePath, parseArgs, compareVersions } from '../../../../engineering/release/install-control-cli.mjs'
import { installedBusinessControlCli } from '../../../../operations/applications/deployment/install/business/deploy.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { npmRegistryFixture } from '../../../../engineering/tests/support/release/npm-registry.js'
import { publishNpmArtifact } from '../../../../engineering/release/src/npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog, type NpmCatalogRevision } from '../../../../engineering/release/src/npm-release-catalog.js'
import { releaseSnapshotBytes } from '../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { seedLegacyCatalog } from '../../../../engineering/tests/support/release/legacy-catalog.js'

const installer = join(process.cwd(), 'engineering/release/install-control-cli.mjs')
const run = promisify(execFile)

caseTest('Control Skill refuses a legacy catalog before npm lookup or installation', {
  category: 'harness', reason: 'The actual preparer receives historical storage and must require explicit migration instead of selecting a frozen legacy head.',
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow)
  try {
    await seedLegacyCatalog(fixture, { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })
    await checkpoint.rejects(run(process.execPath, [installer, '--registry', fixture.config.registry, '--prefix', join(fixture.root, 'installed')]), /one-time migration/)
  } finally { await fixture.close() }
})

caseTest('Control Skill preparation defaults to automatic selection with an explicit private registry', {
  category: 'unit', reason: 'Bootstrap argument and standalone SemVer contracts; no installation or network requests.',
}, () => {
  const prefix = join(process.cwd(), 'control-cli-skill-test'), registry = 'https://registry.example.invalid/'
  checkpoint.deepEqual(parseArgs(['--help']), { help: true })
  checkpoint.throws(() => parseArgs([]), /registry is required/)
  checkpoint.throws(() => parseArgs(['--version', 'latest']), /exact semantic version/)
  checkpoint.throws(() => parseArgs(['--registry', 'https://user:secret@registry.example.invalid/']), /without credentials/)
  checkpoint.deepEqual(parseArgs(['--registry', registry, '--prefix', prefix]), { help: false, registry, prefix })
  checkpoint.deepEqual(parseArgs(['--version', '1.2.3-test.4', '--registry', registry, '--prefix', prefix]), { help: false, version: '1.2.3-test.4', registry, prefix })
  checkpoint.throws(() => parseArgs(['--registry', registry, '--registry', registry]), /duplicate argument/)
  checkpoint.match(executablePath(prefix), /icode-teams-control(?:\.cmd)?$/)
  const versions = ['0.9.0', '1.0.0-alpha', '1.0.0-test.9', '1.0.0-test.10', '1.0.0-test.a', '1.0.0', '1.1.0-test.1', '2.0.0', '10.0.0']
  for (const a of versions) for (const b of versions) checkpoint.equal(compareVersions(a, b), compareReleaseVersions(a, b))
  for (const invalid of ['01.0.0', '1.0.0-test.01', '1.0.0+', '../1.0.0']) checkpoint.throws(() => compareVersions(invalid, '1.0.0'), /exact semantic version/)
})

caseTest('Control Skill installs and verifies CLI versions through batches-v1 publication', {
  category: 'harness', reason: 'Runs the standalone installer and real npm against an isolated registry using the real publication catalog; does not exercise a live Control environment.', timeout: 120_000,
}, async () => {
  const claims: Record<string, unknown> = {}, fixture = await npmRegistryFixture({} as Flow, { githubOidc: claims })
  const prefix = join(fixture.root, 'user-cli'), npmrc = join(fixture.root, 'user.npmrc')
  if (process.platform !== 'win32') {
    const target = join(fixture.root, 'physical-user-cli')
    await mkdir(target)
    await symlink(target, prefix, 'dir')
  }
  await writeFile(npmrc, '@icode-teams:registry=https://wrong-registry.example.invalid/\n')
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: npmrc, NPM_CONFIG_CACHE: join(fixture.root, 'npm-cache') }
  const args = [installer, '--registry', fixture.config.registry, '--prefix', prefix]
  const prepare = async (...extra: string[]) => JSON.parse((await run(process.execPath, [...args, ...extra], { env, cwd: fixture.root })).stdout) as {
    package: string; version: string; executable: string; reused: boolean; catalogRevision: string
  }
  const payloadPath = (executable: string) => join(dirname(dirname(executable)), '@icode-teams', 'component-control-cli', 'payload', 'icode-teams-control.js')
  const produce = async (version: string): Promise<ReleaseManifest> => {
    const source = join(fixture.root, 'source', version)
    await mkdir(source, { recursive: true })
    const bytes = Buffer.from(`#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)})\n`)
    const release: ReleaseManifest = { componentId: 'control-cli', version, hostApi: 'operator-cli-v1', publisher: 'icode-teams-official',
      artifact: 'icode-teams-control.js', size: bytes.length, sha256: sha256(bytes), dependencies: [], source: { ref: 'fixture', commit: 'a'.repeat(40) } }
    await writeFile(join(source, release.artifact), bytes)
    const description = releaseSnapshotBytes(release)
    await writeFile(join(source, 'release.json'), description)
    release.npmArtifact = await publishNpmArtifact(fixture.config, { source, metadata: { kind: 'component', componentId: release.componentId, version,
      hostApi: release.hostApi!, dependencies: [], publication: { source: release.source!, metadataSha256: sha256(description) } } })
    return release
  }
  let previous: NpmCatalogRevision | undefined
  const commit = async (releases: ReleaseManifest[], withdrawn: string[] = []) => {
    const catalog = structuredClone(previous?.catalog ?? { schemaVersion: 2 as const, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })
    for (const release of releases) (catalog.releases['control-cli'] ??= {})[release.version] = release
    catalog.withdrawn = withdrawn.map(version => ({ componentId: 'control-cli', version, channel: 'prod' as const, reason: 'fixture withdrawal', at: new Date().toISOString() }))
    previous = await commitNpmReleaseCatalog(fixture.config, { previous, catalog })
  }
  try {
    await checkpoint.rejects(prepare(), /no committed batches-v1/)
    const old = await produce('1.0.0')
    await commit([old])
    const first = await prepare()
    checkpoint.equal(first.version, old.version)
    checkpoint.equal(first.reused, false)
    checkpoint.equal(first.catalogRevision, previous!.catalog.revision)
    const deployedCli = installedBusinessControlCli(JSON.stringify(first), prefix, old.version)
    const payload = join(deployedCli.prefix, 'node_modules/@icode-teams/component-control-cli/payload/icode-teams-control.js')
    checkpoint.equal((await run(process.execPath, [payload])).stdout.trim(), old.version)
    checkpoint.notEqual(deployedCli.prefix, prefix, 'deployment consumes the verified installation rather than the cache root')
    checkpoint.throws(() => installedBusinessControlCli(JSON.stringify({ ...first, version: '9.0.0' }), prefix, old.version), /invalid identity/)
    checkpoint.throws(() => installedBusinessControlCli(JSON.stringify(first), join(prefix, 'another-cache'), old.version), /outside/)
    checkpoint.throws(() => installedBusinessControlCli(JSON.stringify({ ...first, executable: payload }), prefix, old.version), /outside/)
    const firstBytes = await readFile(first.executable)

    const ninth = await produce('1.1.0-test.9'), tenth = await produce('1.1.0-test.10'), withdrawn = await produce('2.0.0')
    await produce('9.0.0')
    await commit([ninth, tenth, withdrawn], [withdrawn.version])
    const updated = await prepare()
    checkpoint.equal(updated.version, tenth.version)
    checkpoint.equal(updated.reused, false)
    checkpoint.notEqual(updated.executable, first.executable)
    checkpoint.deepEqual(await readFile(first.executable), firstBytes)
    checkpoint.equal((await run(process.execPath, [payloadPath(first.executable)])).stdout.trim(), old.version)
    checkpoint.equal((await run(process.execPath, [payloadPath(updated.executable)])).stdout.trim(), tenth.version)
    const before = await stat(updated.executable)
    const reused = await prepare()
    checkpoint.equal(reused.executable, updated.executable)
    checkpoint.equal(reused.reused, true)
    checkpoint.equal((await stat(updated.executable)).mtimeMs, before.mtimeMs)
    checkpoint.equal((await prepare('--version', old.version)).executable, first.executable)
    await checkpoint.rejects(prepare('--version', '9.0.0'), /no eligible committed/)
    await checkpoint.rejects(prepare('--version', withdrawn.version), /no eligible committed/)

    const actualPayload = payloadPath(updated.executable)
    const original = await readFile(actualPayload)
    await writeFile(actualPayload, 'corrupt local CLI')
    await checkpoint.rejects(prepare(), /payload differs/)
    await writeFile(actualPayload, original)
    checkpoint.deepEqual(await readFile(first.executable), firstBytes)

    const lockFile = join(dirname(dirname(dirname(updated.executable))), 'package-lock.json')
    const originalLock = await readFile(lockFile)
    const lock = JSON.parse(originalLock.toString('utf8'))
    checkpoint.ok(lock.packages['node_modules/@icode-teams/component-control-cli'], 'canonical install retains the exact expected package key')
    try {
      for (const field of ['integrity', 'resolved']) {
        const changed = structuredClone(lock)
        changed.packages['node_modules/@icode-teams/component-control-cli'][field] = field === 'integrity'
          ? `sha512-${Buffer.alloc(64, 1).toString('base64')}` : 'https://other-registry.example.invalid/untrusted.tgz'
        await writeFile(lockFile, JSON.stringify(changed))
        await checkpoint.rejects(prepare(), /installed CLI package identity or integrity differs/)
      }
    } finally { await writeFile(lockFile, originalLock) }

    const bad = await run(process.execPath, args, { env: { ...env, NPM_CONFIG_OFFLINE: 'true' }, cwd: fixture.root }).then(() => null, error => error)
    checkpoint.ok(bad)
    checkpoint.match(bad.stderr, /npm install failed/)
    checkpoint.doesNotMatch(bad.stderr, /127\.0\.0\.1|wrong-registry/)
  } finally { await fixture.close() }
})
