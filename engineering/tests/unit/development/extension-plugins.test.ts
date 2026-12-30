// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { demoAdmin, devLogText } from '../../../development/demo-admin.js'
import {
  assertExtensionsDirectory,
  buildExtensionPlugins,
  buildServerReleaseManifest,
  discoverExtensionArtifacts,
  parseDevArgs,
  parseDevPluginArgs,
  parsePluginArtifact,
  stageExtensionPlugins,
} from '../../../development/extension-plugins.js'
import {
  loadLocalBusinessToken,
  loadLocalBusinessUrl,
  loadLocalCoreUrl,
  loadLocalCredential,
  saveLocalBusinessToken,
  saveLocalBusinessUrl,
  saveLocalCoreUrl,
  saveLocalCredential,
} from '../../../development/local-credential.js'
import { checkPluginReleaseMetadata } from '../../../release/contracts/plugin-release-validation.js'
import { sha256 } from '../../../release/src/releases.js'

const execFileAsync = promisify(execFile)

caseTest('local Control initialization protects credentials across restarts and logs', {
  category: 'harness', reason: 'Checks generated local credentials and explicit administration without contacting another host.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-local-admin-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const first = await demoAdmin(root, {})
  const file = join(root, 'local-admin-password')
  checkpoint.equal(first.username, 'admin')
  checkpoint.equal((await readFile(file, 'utf8')) === first.password, true)
  if (process.platform !== 'win32') checkpoint.equal((await stat(file)).mode & 0o777, 0o600)
  checkpoint.equal((await demoAdmin(root, {})).password === first.password, true)
  const next = await demoAdmin(join(root, 'next'), {})
  checkpoint.equal(next.password === first.password, false)
  const remote = { ICODE_SERVER_URL: 'https://control.example.com' }
  await checkpoint.rejects(demoAdmin(root, remote), /loopback/)
  await checkpoint.rejects(demoAdmin(root, { ICODE_SERVER_HOST: '0.0.0.0' }), /loopback/)
  await checkpoint.rejects(demoAdmin(root, { ICODE_DEMO_PASSWORD: '' }), /ICODE_DEMO_PASSWORD/)
  const override = await demoAdmin(root, { ...remote, ICODE_DEMO_USER: 'operator', ICODE_DEMO_PASSWORD: next.password })
  checkpoint.equal(override.username, 'operator')
  checkpoint.equal(override.password === next.password, true)
  checkpoint.equal((await readFile(file, 'utf8')) === first.password, true)
  const log = devLogText(`received ${first.password} at postgresql://db:${next.password}@host/test`, new Set([first.password]))
  checkpoint.equal(log.includes(first.password) || log.includes(next.password), false)
  await writeFile(file, '')
  await checkpoint.rejects(demoAdmin(root, {}), /credential file/)
  await rm(file)
  await writeFile(join(root, 'server.json'), '{}')
  await checkpoint.rejects(demoAdmin(root, {}), /existing|Existing/)
})

function makeClientArtifact(
  id: string,
  overrides: {
    manifest?: Record<string, unknown>
    files?: Record<string, string>
  } = {},
): Record<string, unknown> {
  const version = typeof overrides.manifest?.version === 'string' ? overrides.manifest.version : '1.0.0'
  return {
    manifest: {
      id,
      version,
      hostApi: '4',
      startup: 'optional',
      activation: 'eager',
      business: 'business.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id },
      ...overrides.manifest,
    },
    files: {
      'business.js': `export const version = ${JSON.stringify(version)}\nexport default function() {}\n`,
      'contract.js': `export const version = ${JSON.stringify(version)}\n`,
      ...overrides.files,
    },
  }
}

function makeServerArtifact(
  componentId: string,
  featureId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const version = typeof overrides.version === 'string' ? overrides.version : '1.0.0'
  const baseFiles = {
    'server.js': `export const version = ${JSON.stringify(version)}\nexport default function() {}\n`,
    'contract.js': `export const version = ${JSON.stringify(version)}\n`,
  }
  const files = overrides.files && typeof overrides.files === 'object' && !Array.isArray(overrides.files)
    ? overrides.files
    : baseFiles
  return {
    componentId,
    featureId,
    version,
    hostApi: 'server-v2',
    entry: 'server.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: featureId },
    ...overrides,
    files,
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

caseTest('parseDevArgs parses --extensions, ICODE_DEV_EXTENSIONS_DIR, and --no-build-extensions strictly', {
  category: 'unit',
  reason: 'Verifies local dev CLI and environment parsing preserves default behavior when unset and rejects malformed flags explicitly.',
}, () => {
  checkpoint.deepEqual(parseDevArgs([], {}), { buildExtensions: true })
  checkpoint.deepEqual(parseDevArgs([], { ICODE_DEV_EXTENSIONS_DIR: '   ' }), { buildExtensions: true })
  checkpoint.deepEqual(parseDevArgs(['--extensions', '../ext-repo'], {}), {
    extensionsDir: resolve('../ext-repo'),
    buildExtensions: true,
  })
  checkpoint.deepEqual(parseDevArgs(['--extensions=../ext-repo', '--no-build-extensions'], {}), {
    extensionsDir: resolve('../ext-repo'),
    buildExtensions: false,
  })
  checkpoint.deepEqual(parseDevArgs([], { ICODE_DEV_EXTENSIONS_DIR: '../from-env' }), {
    extensionsDir: resolve('../from-env'),
    buildExtensions: true,
  })
  checkpoint.deepEqual(parseDevArgs([], {
    ICODE_DEV_EXTENSIONS_DIR: '../from-env',
    ICODE_DEV_NO_BUILD_EXTENSIONS: '1',
  }), {
    extensionsDir: resolve('../from-env'),
    buildExtensions: false,
  })
  checkpoint.deepEqual(parseDevArgs([], {
    ICODE_DEV_EXTENSIONS_DIR: '../from-env',
    ICODE_DEV_NO_BUILD_EXTENSIONS: '0',
  }), {
    extensionsDir: resolve('../from-env'),
    buildExtensions: true,
  })
  checkpoint.deepEqual(parseDevArgs(['--extensions', '../from-cli'], {
    ICODE_DEV_EXTENSIONS_DIR: '../from-env',
  }), {
    extensionsDir: resolve('../from-cli'),
    buildExtensions: true,
  })

  checkpoint.throws(() => parseDevArgs(['--extensions'], {}), /--extensions requires a directory path/)
  checkpoint.throws(() => parseDevArgs(['--extensions='], {}), /--extensions requires a directory path/)
  checkpoint.throws(() => parseDevArgs(['--extensions', '--no-build-extensions'], {}), /--extensions requires a directory path/)
  checkpoint.throws(() => parseDevArgs(['--extensions', 'a', '--extensions', 'b'], {}), /cannot be specified more than once/)
  checkpoint.throws(() => parseDevArgs(['--extensions=a', '--extensions=b'], {}), /cannot be specified more than once/)
  checkpoint.throws(() => parseDevArgs(['--extensions', 'a', '--no-build-extensions', '--no-build-extensions'], {}), /cannot be specified more than once/)
  checkpoint.throws(() => parseDevArgs(['--unknown'], {}), /Unknown dev option: --unknown/)
  checkpoint.throws(() => parseDevArgs(['--no-build-extensions'], {}), /requires --extensions <dir> or ICODE_DEV_EXTENSIONS_DIR/)
  checkpoint.throws(() => parseDevArgs([], { ICODE_DEV_NO_BUILD_EXTENSIONS: '1' }), /requires --extensions <dir> or ICODE_DEV_EXTENSIONS_DIR/)
  checkpoint.throws(() => parseDevArgs([], {
    ICODE_DEV_EXTENSIONS_DIR: '../ext',
    ICODE_DEV_NO_BUILD_EXTENSIONS: 'yes',
  }), /Invalid ICODE_DEV_NO_BUILD_EXTENSIONS/)
})

caseTest('assertExtensionsDirectory rejects missing paths and non-directory paths explicitly', {
  category: 'unit',
  reason: 'Prevents silent fallback when an explicitly requested extensions repository path does not exist or points to a file.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dev-ext-dir-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  checkpoint.equal(await assertExtensionsDirectory(root), resolve(root))
  const filePath = join(root, 'not-a-dir.txt')
  await writeFile(filePath, 'hello')
  await checkpoint.rejects(assertExtensionsDirectory(join(root, 'missing-dir')), /does not exist or cannot be accessed/)
  await checkpoint.rejects(assertExtensionsDirectory(filePath), /is not a directory/)
})

caseTest('discoverExtensionArtifacts classifies, orders, and strictly validates mock extension dist artifacts', {
  category: 'unit',
  reason: 'Ensures extension dist discovery splits server/client artifacts in dependency order and rejects malformed, incomplete, cyclic, or duplicate component IDs.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dev-ext-discover-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  const extRepo = join(root, 'valid-ext')
  const distDir = join(extRepo, 'dist')
  await mkdir(distDir, { recursive: true })
  await writeFile(join(distDir, 'ext-b-server.json'), JSON.stringify(makeServerArtifact('ext-b-server', 'ext-b', {
    version: '1.2.0',
    dependencies: [{ componentId: 'ext-a-server', range: '>=1.0.0-0 <2.0.0-0' }],
  })))
  await writeFile(join(distDir, 'ext-a-server.json'), JSON.stringify(makeServerArtifact('ext-a-server', 'ext-a', {
    version: '1.1.0',
    dependencies: [{ componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }],
  })))
  await writeFile(join(distDir, 'ext-b.json'), JSON.stringify(makeClientArtifact('ext-b', {
    manifest: {
      version: '1.2.0',
      ui: 'ui.js',
      uiApi: '8',
      assets: ['guide.json'],
      dependencies: [
        { componentId: 'ext-a', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'ext-b-server', host: 'service', range: '>=1.0.0-0 <2.0.0-0' },
      ],
    },
    files: {
      'business.js': 'export const version = "1.2.0"\nexport default function() {}\n',
      'contract.js': 'export const version = "1.2.0"\n',
      'ui.js': 'export const version = "1.2.0"\nexport default function() {}\n',
      'guide.json': '{"ok":true}',
    },
  })))
  await writeFile(join(distDir, 'ext-a.json'), JSON.stringify(makeClientArtifact('ext-a', {
    manifest: {
      version: '1.1.0',
      dependencies: [
        { componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' },
        { componentId: 'ext-a-server', host: 'service', range: '>=1.0.0-0 <2.0.0-0' },
      ],
    },
  })))

  const discovered = await discoverExtensionArtifacts(extRepo, {
    existingComponentIds: new Set(['account-access', 'account-access-server']),
  })
  checkpoint.deepEqual(discovered.server.map(item => item.componentId), ['ext-a-server', 'ext-b-server'])
  checkpoint.deepEqual(discovered.client.map(item => item.componentId), ['ext-a', 'ext-b'])

  await checkpoint.rejects(
    discoverExtensionArtifacts(extRepo, { existingComponentIds: new Set(['ext-a-server']) }),
    /collides with built-in plugin: ext-a-server/,
  )
  await checkpoint.rejects(
    discoverExtensionArtifacts(extRepo, { existingComponentIds: new Set(['ext-b']) }),
    /collides with built-in plugin: ext-b/,
  )

  const missingDist = join(root, 'missing-dist')
  await mkdir(missingDist, { recursive: true })
  await checkpoint.rejects(discoverExtensionArtifacts(missingDist), /dist directory does not exist/)

  const emptyDist = join(root, 'empty-dist')
  await mkdir(join(emptyDist, 'dist'), { recursive: true })
  await checkpoint.rejects(discoverExtensionArtifacts(emptyDist), /No extension plugin artifacts/)

  const duplicateRepo = join(root, 'dup-ext')
  await mkdir(join(duplicateRepo, 'dist'), { recursive: true })
  await writeFile(join(duplicateRepo, 'dist', 'first.json'), JSON.stringify(makeClientArtifact('dup-id')))
  await writeFile(join(duplicateRepo, 'dist', 'second.json'), JSON.stringify(makeClientArtifact('dup-id')))
  await checkpoint.rejects(discoverExtensionArtifacts(duplicateRepo), /Duplicate extension componentId: dup-id/)

  const crossRoleDupRepo = join(root, 'cross-dup-ext')
  await mkdir(join(crossRoleDupRepo, 'dist'), { recursive: true })
  await writeFile(join(crossRoleDupRepo, 'dist', 'client.json'), JSON.stringify(makeClientArtifact('same-id')))
  await writeFile(join(crossRoleDupRepo, 'dist', 'server.json'), JSON.stringify(makeServerArtifact('same-id', 'same-id')))
  await checkpoint.rejects(discoverExtensionArtifacts(crossRoleDupRepo), /Duplicate extension componentId: same-id/)

  const cyclicRepo = join(root, 'cyclic-ext')
  await mkdir(join(cyclicRepo, 'dist'), { recursive: true })
  await writeFile(join(cyclicRepo, 'dist', 'cyc-a-server.json'), JSON.stringify(makeServerArtifact('cyc-a-server', 'cyc-a', {
    dependencies: [{ componentId: 'cyc-b-server', range: '>=1.0.0-0 <2.0.0-0' }],
  })))
  await writeFile(join(cyclicRepo, 'dist', 'cyc-b-server.json'), JSON.stringify(makeServerArtifact('cyc-b-server', 'cyc-b', {
    dependencies: [{ componentId: 'cyc-a-server', range: '>=1.0.0-0 <2.0.0-0' }],
  })))
  await checkpoint.rejects(discoverExtensionArtifacts(cyclicRepo), /form a cycle/)

  const malformedRepo = join(root, 'malformed-ext')
  await mkdir(join(malformedRepo, 'dist'), { recursive: true })
  await writeFile(join(malformedRepo, 'dist', 'broken.json'), '{not-valid-json')
  await checkpoint.rejects(discoverExtensionArtifacts(malformedRepo), /Invalid JSON in plugin artifact/)

  checkpoint.throws(() => parsePluginArtifact('[]', 'array.json'), /must be a JSON object/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { id: 'Bad_ID' } })), 'bad-id.json'), /invalid manifest\.id/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { version: 'latest' } })), 'bad-ver.json'), /invalid manifest\.version/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { hostApi: '99' } })), 'bad-api.json'), /unsupported manifest\.hostApi/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { business: 'missing.js' } })), 'bad-entry.json'), /missing business entry/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { ui: 'missing-ui.js' } })), 'bad-ui.json'), /missing declared ui entry/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { assets: ['missing.json'] } })), 'bad-asset.json'), /missing or invalid declared assets/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { manifest: { hostApi: '6' } })), 'bad-h6.json'), /hostApi 6 requires manifest\.sourceKind/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { files: { 'manifest.json': '{}', 'business.js': '', 'contract.js': '' } })), 'bad-manifest-file.json'), /invalid file entry: manifest\.json/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeClientArtifact('bad', { files: { '../escape.js': '', 'business.js': '', 'contract.js': '' } })), 'bad-path.json'), /invalid file entry/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeServerArtifact('bad-srv', 'bad', { featureId: '' })), 'bad-feature.json'), /invalid featureId/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeServerArtifact('bad-srv', 'bad', { hostApi: 'server-v99' })), 'bad-srv-api.json'), /unsupported hostApi/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeServerArtifact('bad-srv', 'bad', { entry: 'missing.js' })), 'bad-srv-entry.json'), /missing entry/)
  checkpoint.throws(() => parsePluginArtifact(JSON.stringify(makeServerArtifact('bad-srv', 'bad', { sourceKind: 'unknown' })), 'bad-kind.json'), /invalid sourceKind/)
})

caseTest('stageExtensionPlugins builds via npm run package with ICODE_DEV_SOURCE_TAG and stages cleanly outside dist', {
  category: 'unit',
  reason: 'Verifies extension packaging integration, --no-build-extensions bypass, non-mutation of dist/, and explicit failure on broken package scripts.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dev-ext-stage-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  const extRepo = join(root, 'buildable-ext')
  await mkdir(extRepo, { recursive: true })
  await writeFile(join(extRepo, 'build-mock.mjs'), [
    "import { mkdirSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "const tag = process.env.ICODE_DEV_SOURCE_TAG",
    "const version = tag ? `1.0.0-dev.${tag}` : '1.0.0'",
    "mkdirSync(join(process.cwd(), 'dist'), { recursive: true })",
    "writeFileSync(join(process.cwd(), 'dist', 'demo-ext-server.json'), JSON.stringify({",
    "  componentId: 'demo-ext-server', featureId: 'demo-ext', version, hostApi: 'server-v2',",
    "  entry: 'server.js', contract: 'contract.js', pluginScope: { layer: 'business', id: 'demo-ext' },",
    "  files: { 'server.js': `export const version = ${JSON.stringify(version)}\\nexport default function() {}`, 'contract.js': '' },",
    "}))",
    "writeFileSync(join(process.cwd(), 'dist', 'demo-ext.json'), JSON.stringify({",
    "  manifest: { id: 'demo-ext', version, hostApi: '4', business: 'business.js', contract: 'contract.js', pluginScope: { layer: 'business', id: 'demo-ext' } },",
    "  files: { 'business.js': `export const version = ${JSON.stringify(version)}\\nexport default function() {}`, 'contract.js': '' },",
    "}))",
  ].join('\n'))
  await writeFile(join(extRepo, 'package.json'), JSON.stringify({
    name: 'mock-extensions',
    private: true,
    scripts: { package: 'node build-mock.mjs' },
  }))

  const stagingDir = join(root, 'staging')
  const staged = await stageExtensionPlugins(extRepo, stagingDir, {
    build: true,
    devTag: '1700000000000.r1234abcd',
    existingComponentIds: new Set(['account-access', 'account-access-server']),
  })
  checkpoint.equal(staged.server.length, 1)
  checkpoint.equal(staged.client.length, 1)
  checkpoint.ok(staged.server[0]!.startsWith(resolve(stagingDir)))
  checkpoint.ok(staged.client[0]!.startsWith(resolve(stagingDir)))
  const stagedServer = JSON.parse(await readFile(staged.server[0]!, 'utf8')) as { version: string }
  const stagedClient = JSON.parse(await readFile(staged.client[0]!, 'utf8')) as { manifest: { version: string } }
  checkpoint.equal(stagedServer.version, '1.0.0-dev.1700000000000.r1234abcd')
  checkpoint.equal(stagedClient.manifest.version, '1.0.0-dev.1700000000000.r1234abcd')
  checkpoint.deepEqual((await readdir(join(extRepo, 'dist'))).sort(), ['demo-ext-server.json', 'demo-ext.json'])

  const prebuiltStaging = join(root, 'staging-nobuild')
  const prebuilt = await stageExtensionPlugins(extRepo, prebuiltStaging, {
    build: false,
    existingComponentIds: new Set(['account-access']),
  })
  checkpoint.equal(prebuilt.server.length, 1)
  checkpoint.equal(prebuilt.client.length, 1)

  const noPkgRepo = join(root, 'no-pkg')
  await mkdir(noPkgRepo, { recursive: true })
  await checkpoint.rejects(buildExtensionPlugins(noPkgRepo), /missing a valid package\.json/)

  const noScriptRepo = join(root, 'no-script')
  await mkdir(noScriptRepo, { recursive: true })
  await writeFile(join(noScriptRepo, 'package.json'), JSON.stringify({ name: 'no-script', scripts: {} }))
  await checkpoint.rejects(buildExtensionPlugins(noScriptRepo), /must define a "package" script/)

  const failingRepo = join(root, 'failing-build')
  await mkdir(failingRepo, { recursive: true })
  await writeFile(join(failingRepo, 'package.json'), JSON.stringify({
    name: 'failing-build',
    scripts: { package: 'node -e "process.exit(3)"' },
  }))
  await checkpoint.rejects(buildExtensionPlugins(failingRepo), /Extension package build failed.*exit code 3/)
})

caseTest('buildServerReleaseManifest propagates server metadata matching checkPluginReleaseMetadata', {
  category: 'unit',
  reason: 'Guarantees local server plugin installation preserves sourceKind, startup, runtimePlatform, tools, and dependencies required by Service validation.',
}, () => {
  const raw = makeServerArtifact('ext-srv', 'ext', {
    version: '1.2.3',
    hostApi: 'server-v5',
    sourceKind: 'teams',
    startup: 'optional',
    runtimePlatform: 'linux-x64',
    dependencies: [{ componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }],
  })
  const text = JSON.stringify(raw)
  const parsed = parsePluginArtifact(text, 'ext-srv.json')
  checkpoint.equal(parsed.role, 'server')
  if (parsed.role !== 'server') throw new Error('expected server artifact')
  const bytes = Buffer.from(text)
  const release = buildServerReleaseManifest(parsed.artifact, bytes, 'local-development')
  checkpoint.equal(release.componentId, 'ext-srv')
  checkpoint.equal(release.version, '1.2.3')
  checkpoint.equal(release.sha256, sha256(bytes))
  checkpoint.equal(release.publisher, 'local-development')
  checkpoint.equal(release.sourceKind, 'teams')
  checkpoint.equal(release.startup, 'optional')
  checkpoint.equal(release.runtimePlatform, 'linux-x64')
  checkPluginReleaseMetadata(parsed.artifact, release)
})

caseTest('local runtime discovery files and dev:plugin --artifact support hot-reloading client and server extension JSON artifacts', {
  category: 'unit',
  reason: 'Verifies local-business-url/token persistence and dev-plugin --artifact CLI contract for extension hot-reload.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dev-plugin-artifact-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'dev plugin artifact cleanup failed')
  })

  checkpoint.deepEqual(parseDevPluginArgs(['--artifact', './dist/demo.json', '--once']), {
    mode: 'artifact',
    once: true,
    artifactPath: resolve('./dist/demo.json'),
  })
  checkpoint.deepEqual(parseDevPluginArgs(['--artifact=./dist/demo.json']), {
    mode: 'artifact',
    once: false,
    artifactPath: resolve('./dist/demo.json'),
  })
  checkpoint.deepEqual(parseDevPluginArgs(['--plugin', './pack.ts', '--export', 'packDemo', '--once']), {
    mode: 'pack',
    once: true,
    input: { module: resolve('./pack.ts'), exportName: 'packDemo' },
  })
  checkpoint.throws(() => parseDevPluginArgs(['--artifact']), /usage:/)
  checkpoint.throws(() => parseDevPluginArgs(['--artifact=']), /usage:/)
  checkpoint.throws(() => parseDevPluginArgs(['--artifact', 'a.json', '--plugin', 'p.ts']), /usage:/)
  checkpoint.throws(() => parseDevPluginArgs(['--artifact', 'a.json', '--once', '--once']), /usage:/)

  const prevEnv = {
    ICODE_DEMO_DATA: process.env.ICODE_DEMO_DATA,
    ICODE_CORE_URL: process.env.ICODE_CORE_URL,
    ICODE_LOCAL_CREDENTIAL: process.env.ICODE_LOCAL_CREDENTIAL,
    ICODE_BUSINESS_URL: process.env.ICODE_BUSINESS_URL,
    ICODE_BUSINESS_TOKEN: process.env.ICODE_BUSINESS_TOKEN,
  }
  const demoDir = join(root, 'demo-data')
  cleanups.push(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  delete process.env.ICODE_CORE_URL
  delete process.env.ICODE_LOCAL_CREDENTIAL
  delete process.env.ICODE_BUSINESS_URL
  delete process.env.ICODE_BUSINESS_TOKEN
  process.env.ICODE_DEMO_DATA = demoDir

  await checkpoint.rejects(loadLocalBusinessUrl(), /Start npm run dev/)
  await checkpoint.rejects(loadLocalBusinessToken(), /Start npm run dev/)

  const receivedCore: Array<{ auth?: string; body: { manifest: { id: string; version: string }; artifactPath: string } }> = []
  const coreServer = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/api/bundles/apply') {
      const payload = JSON.parse(await readBody(request)) as { manifest: { id: string; version: string }; artifactPath: string }
      receivedCore.push({ auth: request.headers.authorization, body: payload })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>(resolveListen => coreServer.listen(0, '127.0.0.1', resolveListen))
  cleanups.push(() => new Promise<void>(resolveClose => coreServer.close(() => resolveClose())))
  const coreUrl = `http://127.0.0.1:${(coreServer.address() as AddressInfo).port}`

  const receivedService: Array<{ auth?: string; body: { release: { componentId: string; version: string; sha256: string }; artifact: string } }> = []
  const serviceServer = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/components/apply') {
      const payload = JSON.parse(await readBody(request)) as { release: { componentId: string; version: string; sha256: string }; artifact: string }
      receivedService.push({ auth: request.headers.authorization, body: payload })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>(resolveListen => serviceServer.listen(0, '127.0.0.1', resolveListen))
  cleanups.push(() => new Promise<void>(resolveClose => serviceServer.close(() => resolveClose())))
  const businessUrl = `http://127.0.0.1:${(serviceServer.address() as AddressInfo).port}`

  await saveLocalCoreUrl(coreUrl)
  await saveLocalCredential('test-local-cred')
  await saveLocalBusinessUrl(businessUrl)
  await saveLocalBusinessToken('test-business-token')

  checkpoint.equal(await loadLocalCoreUrl(), coreUrl)
  checkpoint.equal(await loadLocalCredential(), 'test-local-cred')
  checkpoint.equal(await loadLocalBusinessUrl(), businessUrl)
  checkpoint.equal(await loadLocalBusinessToken(), 'test-business-token')

  const clientArtifactFile = join(root, 'demo-client.json')
  const serverArtifactFile = join(root, 'demo-server.json')
  await writeFile(clientArtifactFile, JSON.stringify(makeClientArtifact('demo-client', { manifest: { version: '1.0.0-dev.hot.1' } })))
  await writeFile(serverArtifactFile, JSON.stringify(makeServerArtifact('demo-server', 'demo', { version: '1.0.0-dev.hot.1' })))

  const devEnv = {
    ...process.env,
    ICODE_DEMO_DATA: demoDir,
    ICODE_DEV_BUNDLE_DIR: join(root, 'dev-bundles'),
  }
  const clientRun = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', 'engineering/development/dev-plugin.ts', '--artifact', clientArtifactFile, '--once'],
    { env: devEnv },
  )
  checkpoint.deepEqual(JSON.parse(clientRun.stdout.trim()), {
    ok: true,
    role: 'client',
    componentId: 'demo-client',
    version: '1.0.0-dev.hot.1',
  })
  checkpoint.equal(receivedCore.length, 1)
  checkpoint.equal(receivedCore[0]?.auth, 'Bearer test-local-cred')
  checkpoint.equal(receivedCore[0]?.body.manifest.id, 'demo-client')
  checkpoint.equal(receivedCore[0]?.body.manifest.version, '1.0.0-dev.hot.1')

  const serverRun = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', 'engineering/development/dev-plugin.ts', '--artifact', serverArtifactFile, '--once'],
    { env: devEnv },
  )
  checkpoint.deepEqual(JSON.parse(serverRun.stdout.trim()), {
    ok: true,
    role: 'server',
    componentId: 'demo-server',
    version: '1.0.0-dev.hot.1',
  })
  checkpoint.equal(receivedService.length, 1)
  checkpoint.equal(receivedService[0]?.auth, 'Bearer test-business-token')
  checkpoint.equal(receivedService[0]?.body.release.componentId, 'demo-server')
  checkpoint.equal(receivedService[0]?.body.release.version, '1.0.0-dev.hot.1')
  const serverBytes = await readFile(serverArtifactFile)
  checkpoint.equal(receivedService[0]?.body.release.sha256, sha256(serverBytes))
  checkpoint.equal(receivedService[0]?.body.artifact, serverBytes.toString('base64'))
})
