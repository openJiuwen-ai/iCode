// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest, flowTest, type Assertions } from '../../../testing/flow-test.js'
import { localOperation } from '../../../../operations/tests/support/applications/deployment/local-operation-flow.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { uiApiPlatformComponentIds } from '../../../release/contracts/ui-api.js'
import { SUPPORTED_UI_API_VERSIONS, UI_BUNDLE_UPLOAD_API_VERSION, UI_DISCOVERY_API_VERSION, UI_PATH_PICKER_API_VERSION } from '../../../../framework/client/ui/src/contracts/ui.js'
import { checkpoint } from '../../../testing/flow-test.js'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { assembleBootstrapApp } from '../../../release/assemble-bootstrap.js'
import { buildReleaseCatalog } from '../../../release/src/release-catalog.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

const exec = promisify(execFile)

flowTest('client package publishes independent platform artifacts and assembles the complete client', { category: 'business',  timeout: 30_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bootstrap-app-'))
  const localVersion = '2.9.0-test.20260913.2'
  const published = processTrace(flow, root, { name: 'release.publish.batch', terminal: 'ok', checkpoints: { result: { event: 'release.publish.batch.completed' } } })
  await published.operation.checkpoint('result', async (checkpoint: Assertions) => {
  if (process.env.ICODE_TEST_ARTIFACT_MANIFEST) {
    const manifest = JSON.parse(await readFile(process.env.ICODE_TEST_ARTIFACT_MANIFEST, 'utf8')) as { files: Record<string, string> }
    checkpoint.deepEqual(Object.keys(manifest.files).sort(), [...clientPlatformIds.map(id => `dist/components/${id}/artifact.json`), 'dist/platform/bom.json'].sort())
    for (const [path, hash] of Object.entries(manifest.files)) checkpoint.equal(createHash('sha256').update(await readFile(path)).digest('hex'), hash)
  } else {
    await exec('npm', ['run', 'package', '--', '--quiet'], { env: { ...process.env, ICODE_PLATFORM_VERSION: localVersion, ICODE_TEAM_COLLABORATION_VERSION: localVersion, ICODE_AGENT_MANAGEMENT_VERSION: localVersion, ICODE_ACCOUNT_VERSION: localVersion, ICODE_TEAM_GROUPS_VERSION: localVersion } })
  }
  const artifacts = await Promise.all(clientPlatformIds.map(async id => JSON.parse(await readFile(`dist/components/${id}/artifact.json`, 'utf8')) as { componentId: string; supportedUiApis?: string[]; clientUpdateProtocol?: 1; files: Record<string, string> }))
  const files = Object.fromEntries(artifacts.flatMap(item => Object.entries(item.files)))
  const core = JSON.parse(await readFile('dist/components/client-core/artifact.json', 'utf8')) as { componentId: string; files: Record<string, string> }
  const bom = JSON.parse(await readFile('dist/platform/bom.json', 'utf8')) as { version: string; components: Array<{ componentId: string }> }

  checkpoint.deepEqual(artifacts.map(item => item.componentId), clientPlatformIds)
  for (const artifact of artifacts) checkpoint.deepEqual(artifact.supportedUiApis, uiApiPlatformComponentIds.some(id => id === artifact.componentId)
    ? artifact.componentId === 'client-cli'
      ? [UI_DISCOVERY_API_VERSION]
      : artifact.componentId === 'client-web-gateway' ? [UI_BUNDLE_UPLOAD_API_VERSION, UI_PATH_PICKER_API_VERSION] : [...SUPPORTED_UI_API_VERSIONS]
    : undefined)
  for (const artifact of artifacts) checkpoint.equal(artifact.clientUpdateProtocol, ['client-core', 'client-daemon', 'client-web-gateway'].includes(artifact.componentId) ? 1 : undefined, 'only the three compiled restart participants declare protocol 1')
  for (const artifact of artifacts) checkpoint.deepEqual(Object.keys(artifact.files).sort(), [...clientPlatformFiles[artifact.componentId as keyof typeof clientPlatformFiles]].sort())
  for (const file of ['daemon/index.js', 'ui/server.js', 'ui/app.js', 'ui/style.css', 'deploy/component-runner.js', 'deploy/client-install.js', 'deploy/plugin-worker.js', 'deploy/install.sh', 'deploy/install.ps1']) checkpoint.ok(files[file], file)
  checkpoint.match(Buffer.from(files['deploy/install.sh'], 'base64').toString(), /"\$tmp\/app\/dist\/deploy\/client-install\.js" full "\$tmp\/install-plan\.json" "\$root" "\$server" "\$tmp\/runtime-ready" "\$binding"/, 'POSIX bootstrap delegates the full installation and binding to the unified installer')
  checkpoint.match(Buffer.from(files['deploy/install.ps1'], 'base64').toString(), /"\$Temp\\app\\dist\\deploy\\client-install\.js" full "\$Temp\\install-plan\.json" \$Root \$ServerUrl \$Transport\.RuntimeRoot\.FullName \$BindingArgument(?:\r?\n|$)/, 'Windows bootstrap delegates the full installation and binding to the unified installer')
  for (const file of ['deploy/posix-start.sh', 'deploy/posix-desktop.sh', 'deploy/windows-start.ps1', 'deploy/windows-desktop.ps1']) {
    checkpoint.ok(files[file], file)
    checkpoint.doesNotMatch(Buffer.from(files[file], 'base64').toString(), /client-core/, `${file} must leave Core startup to Daemon`)
  }
  for (const [arch, cpuType] of [['x64', 0x01000007], ['arm64', 0x0100000c]] as const) {
    const contents = `deploy/darwin-${arch}/ProcessRunner.app/Contents`
    const runner = Buffer.from(files[`${contents}/MacOS/process-runner`], 'base64')
    checkpoint.equal(runner.readUInt32LE(0), 0xfeedfacf, '64-bit Mach-O')
    checkpoint.equal(runner.readUInt32LE(4), cpuType, `native ${arch} process runner`)
    checkpoint.match(Buffer.from(files[`${contents}/Info.plist`], 'base64').toString(), /<string>process-runner<\/string>/)
  }
  checkpoint.equal(core.componentId, 'client-core')
  checkpoint.ok(core.files['core/index.js'])
  checkpoint.ok(core.files['core/plugin-worker.js'])
  checkpoint.deepEqual(Object.keys(core.files).sort(), ['core/index.js', 'core/plugin-worker.js', 'core/windows-usage.exe'], 'Core ships the plugin worker and platform sampler without business plugins')
  checkpoint.equal(Buffer.from(core.files['core/windows-usage.exe'], 'base64').subarray(0, 2).toString(), 'MZ')
  const coreSource = Buffer.from(core.files['core/index.js'], 'base64').toString()
  checkpoint.doesNotMatch(coreSource, /pnpm\.mjs|openpgp@|next-path@|ICODE_PNPM_EXECUTABLE|libnpmpublish@|make-fetch-happen@|npm-registry-fetch@/)
  checkpoint.doesNotMatch(coreSource, /\btar@\d|pacote@\d/)
  for (const notice of ['undici@6.29.2 (MIT)',
    'acorn@8.18.0 (MIT)', 'tar-stream@3.2.0 (MIT)', 'streamx@', 'fast-fifo@', 'b4a@', 'Copyright 2009 The Go Authors.']) {
    checkpoint.ok(coreSource.includes(notice), notice)
  }
  checkpoint.match(Buffer.from(files['deploy/client-install.js'], 'base64').toString(), /Copyright 2009 The Go Authors/)
  checkpoint.match(Buffer.from(files['ui/app.js'], 'base64').toString(), /Lucide Contributors/)
  checkpoint.doesNotMatch(Buffer.from(files['ui/app.js'], 'base64').toString(), /libnpmpublish@|make-fetch-happen@|undici@/)
  checkpoint.ok(JSON.parse(await readFile('dist/plugins/agent-management/artifact.json', 'utf8')).manifest.clientInstall.default)
  checkpoint.equal(core.files['daemon/index.js'], undefined)
  checkpoint.deepEqual(bom.components.map(item => item.componentId), clientPlatformIds)
  const publisher = await readFile('engineering/release/publish-bootstrap.sh', 'utf8')
  checkpoint.match(publisher, /assemble-bootstrap-cli\.ts dist/)
  checkpoint.doesNotMatch(publisher, /npm run package/, 'bootstrap publication must not rebuild verified artifacts')
  const releasePublisher = await readFile('engineering/release/publish-release.ts', 'utf8')
  checkpoint.match(releasePublisher, /request\.assembleOnly[\s\S]+assemble-release\.ts[\s\S]+publishNpmRelease/, 'local assembly and actual npm publication have explicit entry paths')
  try {
    await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', '--components', bom.version, '--skip-build'], {
      env: { ...published.env, ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256') },
    })
    await published.collect()
    const journalRoot = join(root, 'logs/operations')
    const records = (await Promise.all((await readdir(journalRoot)).filter(file => file.endsWith('.ndjson')).map(async file =>
      (await readFile(join(journalRoot, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
    const batchSpan = records.find(record => record.kind === 'span' && record.name === 'release.publish.batch')!
    const componentSpans = records.filter(record => record.kind === 'span' && record.name === 'release.publish.component')
    checkpoint.ok(componentSpans.length > 0, 'component operations remain observable within bounded journal retention')
    checkpoint.ok(componentSpans.every(record => record.status === 'ok' && record.traceId === batchSpan.traceId && record.parentSpanId === batchSpan.spanId), 'retained component operations are completed children of the batch')
    const sourceCommit = (await exec('git', ['rev-parse', 'HEAD'])).stdout.trim()
    await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'prepare', root, 'components', bom.version, sourceCommit])
    checkpoint.deepEqual((await buildReleaseCatalog(join(root, 'releases'))).releases, {}, 'prepared releases remain invisible')
    await writeFile(join(root, '.publish.lock'), '')
    await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publication-batch-cli.ts', 'commit', root, join(root, 'publication-batch.json')])
    const catalog = await buildReleaseCatalog(join(root, 'releases'))
    const plugin = JSON.parse(await readFile('dist/plugins/account-access/artifact.json', 'utf8')).manifest
    for (const id of ['sample-tool-management', 'sample-tool-management-server']) {
      checkpoint.equal(catalog.releases[id], undefined, `${id} must not be published`)
    }
    await checkpoint.rejects(stat('dist/plugins/sample-tool-management/artifact.json'), { code: 'ENOENT' })
    await checkpoint.rejects(stat('dist/server-plugins/sample-tool-management-server/artifact.json'), { code: 'ENOENT' })
    const optionalClient = JSON.parse(await readFile('dist/plugins/team-collaboration/artifact.json', 'utf8')).manifest
    const optionalServer = JSON.parse(await readFile('dist/plugins/team-collaboration/server-artifact.json', 'utf8'))
    const publishedPlugin = JSON.parse(await readFile(join(root, 'releases/account-access', plugin.version, 'manifest.json'), 'utf8'))
    const publishedOptionalClient = JSON.parse(await readFile(join(root, 'releases/team-collaboration', optionalClient.version, 'manifest.json'), 'utf8'))
    const publishedOptionalServer = JSON.parse(await readFile(join(root, 'releases/team-collaboration-server', optionalServer.version, 'manifest.json'), 'utf8'))
    checkpoint.equal(publishedPlugin.version, plugin.version, 'batch publication retains each plugin built version')
    checkpoint.equal(publishedPlugin.uiApi, plugin.uiApi, 'publication preserves the built plugin UI requirement')
    checkpoint.equal(publishedPlugin.hostApi, plugin.hostApi, 'platform overrides cannot leak into a plugin')
    for (const id of ['control-host', 'business-host']) {
      const host = JSON.parse(await readFile(join(root, 'releases', id, bom.version, 'manifest.json'), 'utf8'))
      checkpoint.equal(host.hostApi, 'server-host-v1')
      checkpoint.equal(host.type, 'platform')
    }
    checkpoint.equal(publishedOptionalClient.version, optionalClient.version, 'optional client publication retains its built version')
    checkpoint.equal(publishedOptionalServer.version, optionalServer.version, 'optional server publication retains its built version')
    if (!process.env.ICODE_TEST_ARTIFACT_MANIFEST) {
      checkpoint.equal(optionalClient.version, localVersion, 'versioned build must not let optional client use the default stable version')
      checkpoint.equal(optionalServer.version, localVersion, 'versioned build must not let optional server use the default stable version')
    }
    const batch = JSON.parse(await readFile(join(root, 'publication-batch.json'), 'utf8'))
    checkpoint.equal(batch.componentVersions['account-access'], plugin.version)
    checkpoint.equal(batch.componentVersions['team-collaboration'], optionalClient.version)
    checkpoint.equal(batch.componentVersions['team-collaboration-server'], optionalServer.version)
    for (const [id, artifactPath] of [
      ['team-collaboration', 'dist/plugins/team-collaboration/artifact.json'],
      ['team-collaboration-server', 'dist/plugins/team-collaboration/server-artifact.json'],
    ]) {
      const bytes = await readFile(artifactPath)
      const artifact = JSON.parse(bytes.toString())
      const builtVersion = (artifact.manifest ?? artifact).version
      const manifest = JSON.parse(await readFile(join(root, 'releases', id, builtVersion, 'manifest.json'), 'utf8'))
      checkpoint.equal(batch.componentVersions[id], builtVersion, `${id} retains its own built version`)
      checkpoint.equal(manifest.version, builtVersion)
      checkpoint.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'))
      checkpoint.deepEqual(Object.keys(catalog.releases[id]), [builtVersion])
    }
    for (const id of clientPlatformIds) {
      const bytes = await readFile(`dist/components/${id}/artifact.json`)
      const component = JSON.parse(bytes.toString())
      const manifest = JSON.parse(await readFile(join(root, 'releases', id, component.version, 'manifest.json'), 'utf8'))
      checkpoint.equal(manifest.version, component.version)
      checkpoint.deepEqual(manifest.supportedUiApis, component.supportedUiApis, 'publication projects only the actual built platform capabilities')
      checkpoint.equal(manifest.clientUpdateProtocol, component.clientUpdateProtocol, 'publication preserves the exact participant capability from its artifact')
      checkpoint.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'))
      checkpoint.deepEqual(Object.keys(catalog.releases[id]), [component.version])
      checkpoint.deepEqual(catalog.releases[id][component.version], manifest)
    }
    await exec(process.execPath, ['--import', 'tsx', 'engineering/release/assemble-bootstrap-cli.ts', 'dist', join(root, 'cli-app'), bom.version])
    const expected = Object.keys(files).sort()
    let assembled!: Awaited<ReturnType<typeof assembleBootstrapApp>>
    await localOperation(flow, 'dist', 'client.bootstrap.assemble', 'ok', async (assert: Assertions) => {
      assembled = await assembleBootstrapApp('dist', join(root, 'app'), bom.version)
      assert.deepEqual(assembled.files, expected)
    }, { version: bom.version, components: clientPlatformIds.length, files: expected.length }, 'client.bootstrap.assembled')
    for (const [name, encoded] of Object.entries(files)) {
      checkpoint.deepEqual(await readFile(join(root, 'app', 'dist', name)), Buffer.from(encoded, 'base64'), name)
      checkpoint.deepEqual(await readFile(join(root, 'cli-app', 'dist', name)), Buffer.from(encoded, 'base64'), name)
    }
    await checkpoint.rejects(stat(join(root, 'app', 'dist', 'server/index.js')), { code: 'ENOENT' })
    await checkpoint.rejects(stat(join(root, 'app', 'dist', 'plugins/sample-tool-management/artifact.json')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
  await checkpoint.rejects(stat('dist/components/client-base'), { code: 'ENOENT' })
  await checkpoint.rejects(stat('dist/platform/artifact.json'), { code: 'ENOENT' })
  })
})

flowTest('bootstrap assembler rejects mismatched, overlapping or escaping component artifacts', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bootstrap-invalid-'))
  const source = join(root, 'dist')
  await mkdir(source)
  try {
    await Promise.all([
      cp('dist/components', join(source, 'components'), { recursive: true }),
      cp('dist/platform', join(source, 'platform'), { recursive: true }),
    ])
    const basePath = join(source, 'components/client-daemon/artifact.json')
    const corePath = join(source, 'components/client-core/artifact.json')
    const base = JSON.parse(await readFile(basePath, 'utf8'))
    base.version = '9.9.9'
    await writeFile(basePath, JSON.stringify(base))
    await localOperation(flow, source, 'client.bootstrap.assemble', 'error', async (assert: Assertions) => { await assert.rejects(assembleBootstrapApp(source, join(root, 'app')), /invalid client-daemon artifact/) })

    base.version = (JSON.parse(await readFile(join(source, 'platform/bom.json'), 'utf8')) as { version: string }).version
    await writeFile(basePath, JSON.stringify(base))
    const core = JSON.parse(await readFile(corePath, 'utf8'))
    core.files['daemon/index.js'] = base.files['daemon/index.js']
    await writeFile(corePath, JSON.stringify(core))
    await localOperation(flow, source, 'client.bootstrap.assemble', 'error', async (assert: Assertions) => { await assert.rejects(assembleBootstrapApp(source, join(root, 'app')), /file ownership/) })

    delete core.files['daemon/index.js']
    core.files['../escape'] = 'WA=='
    await writeFile(corePath, JSON.stringify(core))
    await localOperation(flow, source, 'client.bootstrap.assemble', 'error', async (assert: Assertions) => {
      await assert.rejects(assembleBootstrapApp(source, join(root, 'app')), /file ownership/)
      await assert.rejects(stat(join(root, 'escape')), { code: 'ENOENT' })
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('platform publisher rejects the retired four-component BOM', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-platform-publish-'))
  const env = { ...process.env, ICODE_RELEASE_DIR: join(root, 'releases') }
  try {
    const version = (JSON.parse(await readFile('dist/platform/bom.json', 'utf8')) as { version: string }).version
    const accepted = processTrace(flow, root, { name: 'release.publish.component', terminal: 'ok', checkpoints: { result: { event: 'release.publish.component.completed' } } })
    await accepted.operation.checkpoint('result', async (assert: Assertions) => { assert.ok(await exec('npm', ['run', 'publish:release', '--', '--assemble-only', version, 'dist/platform/bom.json', 'platform-bom'], { env: { ...env, ...accepted.env } })); await accepted.collect() })
    const retired = join(root, 'retired.json')
    await writeFile(retired, JSON.stringify({ product: 'icode-teams-client', version, components: [
      { componentId: 'client-daemon', version }, { componentId: 'client-core', version },
      { componentId: 'client-ui', version }, { componentId: 'client-web-gateway', version },
    ] }))
    const rejected = processTrace(flow, root, { name: 'release.publish.component', terminal: 'error', checkpoints: { result: { event: 'operation.failed', attributes: { name: 'release.publish.component' } } } })
    await rejected.operation.checkpoint('result', async (assert: Assertions) => { await assert.rejects(exec('npm', ['run', 'publish:release', '--', '--assemble-only', version, retired, 'platform-bom'], { env: { ...env, ...rejected.env } }), /each independent platform component exactly once/); await rejected.collect() })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('component publication is traceable, content-addressed and immutable', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-component-publish-'))
  const releaseDir = join(root, 'releases')
  const archiveDir = join(root, 'sha256')
  const artifact = join(root, 'artifact.json')
  const commit = 'a'.repeat(40)
  const env = { ...process.env, ICODE_RELEASE_DIR: releaseDir, ICODE_ARTIFACT_ARCHIVE_DIR: archiveDir, ICODE_GIT_REF: 'refs/heads/main', ICODE_GIT_COMMIT: commit, ICODE_BUILD_TIME: '2026-09-07T00:00:00.000Z', ICODE_RELEASE_PUBLISH: '1' }
  try {
    await writeFile(artifact, JSON.stringify({ componentId: 'example-component', version: 'ignored', files: { 'index.js': 'YQ==' } }))
    const publish = async (terminal: 'ok' | 'error', publishEnv = env, body: (assert: Assertions, run: () => Promise<unknown>) => Promise<void>) => {
      const traced = processTrace(flow, root, {
        name: 'release.publish.component', terminal,
        checkpoints: { result: { event: terminal === 'ok' ? 'release.publish.component.completed' : 'operation.failed', attributes: terminal === 'ok' ? {} : { name: 'release.publish.component' } } },
      })
      await traced.operation.checkpoint('result', async (assert: Assertions) => { await body(assert, () => exec('npm', ['run', 'publish:release', '--', '--assemble-only', '3.0.0', artifact, 'example-component'], { env: { ...publishEnv, ...traced.env } })); await traced.collect() })
    }
    await publish('ok', env, async (assert: Assertions, run) => { assert.ok(await run()) })
    await publish('ok', env, async (assert: Assertions, run) => {
      await run()
    const directory = join(releaseDir, 'example-component', '3.0.0')
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    assert.deepEqual({ maturity: manifest.maturity, source: manifest.source, builtAt: manifest.builtAt }, {
      maturity: 'stable', source: { ref: 'refs/heads/main', commit }, builtAt: '2026-09-07T00:00:00.000Z',
    })
    const blobs = await readdir(archiveDir)
    assert.equal(blobs.length, 1)
    assert.equal((await stat(join(directory, 'artifact.json'))).ino, (await stat(join(archiveDir, blobs[0]))).ino)
    })
    await writeFile(artifact, JSON.stringify({ componentId: 'example-component', files: { 'index.js': 'Yg==' } }))
    await publish('error', env, async (assert: Assertions, run) => { await assert.rejects(run(), /release is immutable/) })
    const branchTrace = processTrace(flow, root, { name: 'release.publish.component', terminal: 'error', checkpoints: { result: { event: 'operation.failed', attributes: { name: 'release.publish.component' } } } })
    await branchTrace.operation.checkpoint('result', async (assert: Assertions) => {
      await assert.rejects(exec('npm', ['run', 'publish:release', '--', '--assemble-only', '3.0.1', artifact, 'example-component'], { env: { ...env, ...branchTrace.env, ICODE_GIT_REF: 'refs/heads/feature' } }), /stable releases must be published from main/)
      await branchTrace.collect()
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('bootstrap publication records both Mac architectures, both Linux architectures and Windows in the shared content store', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-bootstrap-publish-'))
  const directory = join(root, 'releases', 'bootstrap', '.upload-3.1.0')
  const archiveDir = join(root, 'sha256')
  const layouts = {
    'darwin-arm64': { app: 'app.zip', runtime: 'runtime.tar.gz' },
    'darwin-x64': { app: 'app.zip', runtime: 'runtime.tar.gz' },
    'linux-x64': { app: 'app.tar.gz', runtime: 'runtime.tar.gz' },
    'linux-arm64': { app: 'app.tar.gz', runtime: 'runtime.tar.gz' },
    'win32-x64': { app: 'app.zip', runtime: 'runtime.zip' },
  }
  const env = { ...process.env, ICODE_ARTIFACT_ARCHIVE_DIR: archiveDir, ICODE_GIT_REF: 'refs/heads/main', ICODE_GIT_COMMIT: 'b'.repeat(40), ICODE_NODE_VERSION: '22.22.3', ICODE_BUILD_TIME: '2026-09-07T01:00:00.000Z', ICODE_RELEASE_PUBLISH: '1' }
  try {
    for (const [platform, { app }] of Object.entries(layouts)) {
      await mkdir(join(directory, platform), { recursive: true })
      await writeFile(join(directory, platform, app), `app-${platform}`)
      const runtime = join(directory, platform, `node-v22.22.3-${platform.replace('win32', 'win')}`)
      await mkdir(join(runtime, 'bin'), { recursive: true })
      await writeFile(join(runtime, 'LICENSE'), `complete license ${platform}\nembedded licenses\n`)
      await writeFile(join(runtime, platform === 'win32-x64' ? 'node.exe' : 'bin/node'), `runtime-${platform}`)
      await writeFile(join(runtime, 'bin/npm'), 'build tool')
    }
    const bomFile = join(root, 'bom.json')
    const bom = { product: 'icode-teams-client', version: '3.1.0', components: clientPlatformIds.map(componentId => ({ componentId, version: '3.1.0' })),
      bootstrap: { hostApis: ['5'], requiredCapabilities: ['login'], requiredRuntimes: ['chrys-engine'] } }
    await writeFile(bomFile, JSON.stringify(bom))
    const traced = processTrace(flow, root, { name: 'client.bootstrap.publish', terminal: 'ok', checkpoints: { result: { event: 'client.bootstrap.published', attributes: { version: '3.1.0', platforms: 5, files: 15 } } } })
    await traced.operation.checkpoint('result', async (checkpoint: Assertions) => {
    await exec('node', ['--import', 'tsx', 'engineering/release/bootstrap-manifest.ts', '3.1.0', directory, bomFile], { env: { ...env, ...traced.env } })
    await traced.collect()
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    checkpoint.deepEqual(Object.keys(manifest.platforms), Object.keys(layouts))
    checkpoint.equal(manifest.maturity, 'stable')
    checkpoint.equal(manifest.source.commit, 'b'.repeat(40))
    checkpoint.deepEqual(manifest.bom, bom)
    checkpoint.equal(manifest.nodeVersion, '22.22.3')
    checkpoint.equal((await readdir(archiveDir)).length, 15)
    for (const [platform, { app, runtime }] of Object.entries(layouts)) {
      const proof = manifest.platforms[platform]
      const archive = join(directory, platform, runtime)
      const windows = platform === 'win32-x64'
      const prefix = `node-v22.22.3-${platform.replace('win32', 'win')}`
      const names = [`${prefix}/${windows ? 'node.exe' : 'bin/node'}`, `${prefix}/LICENSE`]
      const listing = windows ? await exec('unzip', ['-Z1', archive]) : await exec('tar', ['-tzf', archive])
      checkpoint.deepEqual(listing.stdout.trim().split('\n'), names)
      checkpoint.deepEqual(proof.nodeSbom.components.map((item: { name: string }) => item.name), names)
      for (const [index, name] of names.entries()) {
        const content = windows ? await exec('unzip', ['-p', archive, name]) : await exec('tar', ['-xOzf', archive, name])
        checkpoint.equal(content.stdout, index ? `complete license ${platform}\nembedded licenses\n` : `runtime-${platform}`)
        checkpoint.equal(createHash('sha256').update(content.stdout).digest('hex'), proof.nodeSbom.components[index].hashes[0].content)
      }
      if (!windows) checkpoint.match((await exec('tar', ['-tvzf', archive])).stdout, /^-rwxr-xr-x/)
      for (const file of [app, runtime, 'SHA256SUMS.txt']) {
        checkpoint.equal(manifest.platforms[platform].files[file].size, (await stat(join(directory, platform, file))).size)
        const digest = manifest.platforms[platform].files[file].sha256
        checkpoint.equal((await stat(join(directory, platform, file))).ino, (await stat(join(archiveDir, digest))).ino)
      }
    }
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('plugin publication carries explicit default policy and actual artifact size', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-client-policy-'))
  try {
    const policy = { default: true, platforms: ['linux-x64'], capabilities: ['renamed-capability'] }
    const artifactFile = join(root, 'artifact.json')
    await writeFile(artifactFile, JSON.stringify({ manifest: { id: 'renamed-plugin', version: '1.0.0-test.1', hostApi: '5', clientInstall: policy }, files: {} }))
    const env = { ...process.env, ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'archive') }
    const traced = processTrace(flow, root, { name: 'release.publish.component', terminal: 'ok', checkpoints: { result: { event: 'release.publish.component.completed' } } })
    await traced.operation.checkpoint('result', async (assert: Assertions) => {
      await exec('node', ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', '1.0.0-test.1', artifactFile, 'renamed-plugin'], { env: { ...env, ...traced.env } })
      await traced.collect()
      const directory = join(root, 'releases', 'renamed-plugin', '1.0.0-test.1')
      const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
      const bytes = await readFile(join(directory, 'artifact.json'))
      assert.deepEqual(manifest.clientInstall, policy)
      assert.equal(manifest.size, bytes.byteLength)
      assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'))
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})


flowTest('client component publication preserves built bytes and rejects version relabeling', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-independent-publish-'))
  const artifact = join(root, 'ui.json')
  const env = { ...process.env, ICODE_RELEASE_DIR: join(root, 'releases'), ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'archive'),
    ICODE_GIT_REF: 'refs/heads/main', ICODE_GIT_COMMIT: 'b'.repeat(40), ICODE_BUILD_TIME: '2026-09-10T00:00:00.000Z' }
  try {
    const bytes = Buffer.from(JSON.stringify({ componentId: 'client-ui', version: '4.2.0', files: {
      'ui/app.js': Buffer.from('export const version="4.2.0"').toString('base64'), 'ui/style.css': Buffer.from('body{}').toString('base64'),
    } }, null, 2) + '\n')
    await writeFile(artifact, bytes)
    const rejected = processTrace(flow, root, { name: 'release.publish.component', terminal: 'error', checkpoints: { result: { event: 'operation.failed', attributes: { name: 'release.publish.component' } } } })
    await rejected.operation.checkpoint('result', async (assert: Assertions) => {
      await assert.rejects(exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', '5.0.0', artifact, 'client-ui'], { env: { ...env, ...rejected.env } }), /does not match its built artifact/)
      await rejected.collect(); await assert.rejects(stat(env.ICODE_ARTIFACT_ARCHIVE_DIR), { code: 'ENOENT' })
    })
    const published = processTrace(flow, root, { name: 'release.publish.component', terminal: 'ok', checkpoints: { result: { event: 'release.publish.component.completed' } } })
    await published.operation.checkpoint('result', async (assert: Assertions) => {
      await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', '4.2.0', artifact, 'client-ui'], { env: { ...env, ...published.env } })
      await published.collect()
      const manifest = JSON.parse(await readFile(join(env.ICODE_RELEASE_DIR, 'client-ui/4.2.0/manifest.json'), 'utf8'))
      assert.equal(manifest.version, '4.2.0')
      assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'))
      assert.deepEqual(await readFile(join(env.ICODE_ARTIFACT_ARCHIVE_DIR, manifest.sha256)), bytes)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})
