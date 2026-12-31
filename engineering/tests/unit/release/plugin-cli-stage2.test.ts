// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest, checkpoint as assert } from '../../../testing/flow-test.js'
import type { PackedSdkTarball } from '../../../../packages/plugin-sdk/scripts/pack-sdk.js'
import { assertSdkOutputs, inspectSdkExports } from '../../../../packages/plugin-sdk/scripts/sdk-exports.js'
import { buildPlugin } from '../../../../packages/plugin-cli/src/build.js'
import { checkPlugin } from '../../../../packages/plugin-cli/src/check.js'
import { runPluginCli } from '../../../../packages/plugin-cli/src/index.js'
import { buildPluginCli } from '../../../release/build/build-plugin-cli.js'
import { checkDeliveryInputs } from '../../../release/build/delivery-check.js'
import { build as buildPluginBundle } from '../../../release/build/plugin-esbuild.js'
import { bundleNotices } from '../../../release/build/package-licenses.js'
import { validatePluginArtifact } from '../../../release/build/plugin.js'
import { pluginRelease, verifyPluginPublication } from '../../../release/src/private-plugins.js'
import { readPluginFeedConfig } from '../../../release/src/plugin-feed.js'
import { buildCoreProcessEnv } from '../../../../framework/client/daemon/src/core-process.js'
import {
  assertSideloadAllowed,
  loadSideloadClientBundles,
  loadSideloadServerBundles,
  parseSideloadArgs,
} from '../../../../framework/shared/plugin-sideload/sideload.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { ServerBundleHost } from '../../../../framework/service/business-host/src/host/host.js'
import { applySideloadedServerBundles } from '../../../../framework/service/business-host/src/runtime/sideload.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')

async function createSampleJsPlugin(dir: string, id = 'demo-notes'): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    client: {
      id,
      version: '1.2.3',
      hostApi: '4',
      startup: 'optional',
      activation: 'eager',
      business: 'client.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id },
    },
    service: {
      componentId: `${id}-api`,
      featureId: id,
      version: '1.2.3',
      hostApi: 'server-v2',
      entry: 'service.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id },
    },
  }, null, 2))
  await writeFile(join(dir, 'client.js'), [
    'export default function plugin(ctx) {',
    '  ctx.provide(componentId, {',
    '    version,',
    '    health: () => true,',
    '    async call(input) {',
    '      return { ok: true, echo: input, clientVersion: version, componentId }',
    '    },',
    '  })',
    '}',
  ].join('\n'))
  await writeFile(join(dir, 'service.js'), [
    'export default async function service(ctx) {',
    '  ctx.provide(componentId, {',
    '    version,',
    '    health: () => true,',
    '    async call(input) {',
    '      return { ok: true, echoed: input, serviceVersion: version, componentId }',
    '    },',
    '  })',
    '}',
  ].join('\n'))
}

caseTest('delivery checks reject actual tool code and data before packaging', {
  category: 'unit', reason: 'Exercises the plugin build with real esbuild output and the common package notice input selection.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-build-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const bundle = (contents: string) => buildPluginBundle({
    stdin: { contents, resolveDir: REPO_ROOT }, bundle: true, write: false, platform: 'node',
  })
  const clean = await bundle("export const note = 'eslint c8 node_modules/caniuse-lite/data.js'")
  assert.ok(clean.outputFiles?.[0].text.includes('eslint'))
  await checkDeliveryInputs([{ inputs: {}, outputs: { 'out.js': {
    bytes: 1, exports: [], imports: [], inputs: {
      'src/eslint/index.js': { bytesInOutput: 1 },
      'node_modules/eslint/LICENSE': { bytesInOutput: 30 },
      'node_modules/eslint/index.d.ts': { bytesInOutput: 20 },
      'node_modules/eslint/index.js': { bytesInOutput: 0 },
    },
  } } }], root)
  await assert.rejects(bundle("export { default as config } from '@eslint/js'"), /Development dependency.*@eslint\/js@/)
  await assert.rejects(bundle("export { default as data } from 'caniuse-lite/data/agents.js'"), /Development dependency.*caniuse-lite@/)
  await assert.rejects(bundle("export { default as cache } from 'lru-cache/package.json'"), /Development dependency.*lru-cache@/)
  await bundle("export { default as version } from 'semver'")
})

caseTest('only shipped inputs contribute to notices and missing license texts block packaging', {
  category: 'unit', reason: 'Checks license coverage for nested dependencies independently of the SDK dependency graph.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-package-licenses-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const dir = 'node_modules/parent/node_modules/@example/library'
  await mkdir(join(root, dir), { recursive: true })
  await writeFile(join(root, dir, 'package.json'), JSON.stringify({ name: '@example/library', version: '1.0.0', license: 'MIT' }))
  const inputs = {
    [dir + '/index.js']: { bytesInOutput: 1 },
    'node_modules/unused/index.js': { bytesInOutput: 0 },
  }
  const outputs = { 'out.js': { inputs, imports: [], exports: [], bytes: 1 } }
  const render = () => bundleNotices([{ outputs }], root)
  await assert.rejects(render, /Missing license text for @example\/library@1\.0\.0/)
  await writeFile(join(root, dir, 'LICENSE'), 'License text')
  await writeFile(join(root, dir, 'NOTICE'), 'Credit')
  assert.equal(await render(), '@example/library@1.0.0 (MIT)\n\nLicense text\n\nCredit')
  const stagedNotice = async (output: string) => {
    const staged = join(root, output, 'node_modules', 'bundled')
    await mkdir(staged, { recursive: true })
    await writeFile(join(staged, 'package.json'), JSON.stringify({ name: 'bundled', version: '1.0.0', license: 'ISC' }))
    await writeFile(join(staged, 'LICENSE'), 'Bundled terms')
    return bundleNotices([{ outputs }], root, [staged])
  }
  const expected = 'bundled@1.0.0 (ISC)\n\nBundled terms\n\n' + await render()
  assert.equal(await stagedNotice('a-output'), expected)
  assert.equal(await stagedNotice('z-output'), expected)
})

caseTest('SDK package exports require both emitted files for each concrete source', {
  category: 'unit', reason: 'Catch nonexistent source entries and missing JS or declarations before staging the manifest.',
}, () => {
  const files = ['./src/ui/view.tsx', './src/node/helper.ts', './src/node/helper.d.ts']
  const plan = inspectSdkExports({ './ui': files[0], './node/*': './src/node/*.ts' }, files)
  assert.deepEqual(plan.errors, [])
  assert.deepEqual(plan.staged['./ui'], { types: './types/packages/plugin-sdk/src/ui/view.d.ts', default: './dist/ui/view.js' })
  assert.deepEqual(plan.staged['./node/*'], { types: './types/packages/plugin-sdk/src/node/*.d.ts', default: './dist/node/*.js' })
  assert.equal(plan.outputs.size, 4)
  assertSdkOutputs(plan.outputs, () => true)
  for (const missing of ['./dist/node/helper.js', './types/packages/plugin-sdk/src/node/helper.d.ts']) {
    assert.throws(() => assertSdkOutputs(plan.outputs, path => path !== missing),
      (error: Error) => error.message.includes('./node/helper') && error.message.includes(missing))
  }
  for (const target of ['./src/node/helper.js', './src/node/helper.d.ts', './src/node/missing.ts',
    { types: files[0], default: files[1] }]) {
    assert.match(inspectSdkExports({ './broken': target }, files).errors.join('\n'), /exports.*broken/)
  }
})

caseTest('packPluginSdkTarball produces a standalone tarball installable offline outside the monorepo', {
  category: 'unit',
  reason: 'Verifies @icode-teams/plugin-sdk compiles to ESM + declarations and installs offline for external TS/TSX plugins.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-sdk-tarball-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  const sdkPkg = JSON.parse(await readFile(resolve('packages/plugin-sdk/package.json'), 'utf8')) as { version: string }
  const pack = (mask: string): PackedSdkTarball => JSON.parse(execFileSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', `
      import { packPluginSdkTarball } from './packages/plugin-sdk/scripts/pack-sdk.ts'
      process.umask(process.argv[1])
      console.log(JSON.stringify(await packPluginSdkTarball(process.argv[2])))
    `, mask, join(root, mask),
  ], { cwd: REPO_ROOT, encoding: 'utf8' }))
  const packed = pack('0022')
  const privateBuild = pack('0077')
  assert.ok((await readFile(packed.tarballPath)).equals(await readFile(privateBuild.tarballPath)))
  assert.equal(packed.version, sdkPkg.version)
  assert.ok(packed.tarballPath.endsWith(`icode-teams-plugin-sdk-${sdkPkg.version}.tgz`), packed.tarballPath)

  const externalDir = join(root, 'external-plugin')
  await mkdir(join(externalDir, 'src/client/ui'), { recursive: true })
  await writeFile(join(externalDir, 'package.json'), JSON.stringify({
    name: 'external-sdk-consumer',
    version: '1.0.0',
    type: 'module',
    dependencies: {
      '@icode-teams/plugin-sdk': `file:${packed.tarballPath}`,
    },
  }))

  execFileSync('npm', ['install', '--offline', '--cache', join(root, 'empty-cache'), '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: externalDir,
    stdio: 'pipe',
  })

  const sdkDir = join(externalDir, 'node_modules/@icode-teams/plugin-sdk')
  const installed = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'))
  assert.equal(installed.license, 'Apache-2.0')
  assert.deepEqual(installed.bundleDependencies, ['yaml'])
  const yamlDir = join(sdkDir, 'node_modules/yaml')
  assert.equal(JSON.parse(await readFile(join(yamlDir, 'package.json'), 'utf8')).version, installed.dependencies.yaml)
  assert.equal(installed.peerDependencies['@ant-design/icons'], '^6.0.0')
  assert.equal(installed.peerDependenciesMeta['@ant-design/icons'].optional, true)
  assert.equal(await readFile(join(sdkDir, 'LICENSE'), 'utf8'), await readFile(resolve('LICENSE'), 'utf8'))
  const notice = await readFile(join(sdkDir, 'NOTICE'), 'utf8')
  assert.match(notice, /Lucide Contributors/)
  assert.match(notice, /Cole Bemis/)
  assert.match(notice, /js-yaml@/)
  assert.ok(notice.includes(`yaml@${installed.dependencies.yaml} (ISC)`))
  assert.ok(notice.includes((await readFile(join(yamlDir, 'LICENSE'), 'utf8')).trim()))
  assert.match(notice, /tar-stream@3\.2\.0 \(MIT\)/)
  assert.match(notice, /Copyright \(c\) 2014 Mathias Buus/)
  assert.doesNotMatch(notice, /\btar@\d/)
  assert.doesNotMatch(notice, /libnpmpublish@/)

  await mkdir(join(externalDir, 'node_modules/@types'), { recursive: true })
  await symlink(join(REPO_ROOT, 'node_modules/@types/node'), join(externalDir, 'node_modules/@types/node'), 'junction')
  const yamlConsumer = join(externalDir, 'sdk-yaml.mts')
  await writeFile(yamlConsumer, [
    "import { skillFrontmatter } from '@icode-teams/plugin-sdk/node/skill-source'",
    "import { inspectMcpOwnership } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'",
    "const parsed = skillFrontmatter('---\\nname: demo\\ndescription: ok\\n---\\nbody')",
    "if (parsed.name !== 'demo' || typeof inspectMcpOwnership !== 'function') throw new Error('SDK YAML parser')",
  ].join('\n'))
  execFileSync(process.execPath, ['--experimental-strip-types', yamlConsumer], { cwd: externalDir })
  execFileSync(resolve(REPO_ROOT, 'node_modules/.bin/tsc'), [
    '--noEmit', '--module', 'NodeNext', '--target', 'ES2023', '--strict', yamlConsumer,
  ], { cwd: externalDir })

  await mkdir(join(externalDir, 'node_modules/@ant-design'), { recursive: true })
  for (const name of ['react', 'react-dom', 'antd', '@ant-design/icons']) {
    await symlink(join(REPO_ROOT, 'node_modules', name), join(externalDir, 'node_modules', name), 'junction')
  }

  await writeFile(join(externalDir, 'manifest.json'), JSON.stringify({
    client: {
      id: 'ext-sdk-demo',
      version: '1.0.0',
      hostApi: '4',
      uiApi: '8',
      uiExtensions: { provides: [], consumes: [] },
      startup: 'optional',
      activation: 'eager',
      business: 'business.js',
      contract: 'contract.js',
      ui: 'ui.js',
      pluginScope: { layer: 'business', id: 'ext-sdk-demo' },
    },
  }))

  await writeFile(join(externalDir, 'src/client/index.ts'), [
    "import { PluginError, type FeatureBundleManifest, type PluginContext } from '@icode-teams/plugin-sdk/host'",
    "import type { UserSummary } from '@icode-teams/plugin-sdk/foundation'",
    'export function formatError(user: UserSummary | null, manifest?: FeatureBundleManifest): string {',
    "  const err = new PluginError('DEMO_ERR', user ? user.id : 'anon')",
    '  return `${err.code}:${err.message}:${manifest?.id ?? ""}`',
    '}',
    'export default function extDemo(ctx: PluginContext) {',
    "  ctx.provide('ext-sdk-demo', {",
    "    version: '1.0.0',",
    '    health: () => true,',
    '    async call(input: unknown) { return { ok: true, input, tag: formatError(null) } },',
    '  })',
    '}',
  ].join('\n'))

  await writeFile(join(externalDir, 'src/client/ui/index.tsx'), [
    "import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'",
    "export { PathInput } from '@icode-teams/plugin-sdk/ui/path-input'",
    'export const demoContributions: SlotContribution[] = []',
    'export default function register() { return demoContributions }',
  ].join('\n'))

  const built = await buildPlugin({ pluginDir: externalDir, outDir: join(externalDir, 'dist') })
  assert.equal(built.length, 1)
  assert.equal(built[0]?.componentId, 'ext-sdk-demo')
  const validated = await validatePluginArtifact(
    await readFile(built[0]!.file, 'utf8'),
    '1.0.0',
    built[0]!.file,
    async () => 'teams',
  )
  assert.equal(validated.componentId, 'ext-sdk-demo')

  const consumer = join(externalDir, 'sdk-node.mts')
  await writeFile(consumer, [
    "import * as node from '@icode-teams/plugin-sdk/node'",
    "import * as index from '@icode-teams/plugin-sdk/node/index'",
    "import * as scanner from '@icode-teams/plugin-sdk/node/secret-scanner'",
    "import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'",
    "import { skillCredentialRisk, type SkillCredentialRisk } from '@icode-teams/plugin-sdk/node/skill-source'",
    "const text = 'hello from an external plugin'",
    'const bytes = new TextEncoder().encode(text)',
    ...['node', 'index', 'scanner'].flatMap(entry => [
      '{',
      `  const result: ${entry}.SecretFinding | undefined = ${entry}.scanTextForSecrets(text)`,
      `  const stream: ${entry}.StreamingSecretScanner = ${entry}.createStreamingSecretScanner()`,
      `  if (result || stream.push(bytes.subarray(0, 5)) || stream.push(bytes.subarray(5)) || stream.finish()) throw new Error('${entry} scan')`,
      '}',
    ]),
    "const risk: SkillCredentialRisk | undefined = skillCredentialRisk('SKILL.md', text)",
    "if (risk || typeof acquireFileLock !== 'function') throw new Error('SDK tool entry')",
    "if (typeof node.analysisProcesses !== 'function' || typeof index.analysisProcesses !== 'function') throw new Error('SDK Node tools')",
  ].join('\n'))
  execFileSync(process.execPath, ['--experimental-strip-types', consumer], { cwd: externalDir, stdio: 'pipe' })
  execFileSync(
    resolve(REPO_ROOT, 'node_modules/.bin/tsc'),
    [
      '--noEmit',
      '--module', 'NodeNext',
      '--moduleResolution', 'NodeNext',
      '--target', 'ES2023',
      '--jsx', 'react-jsx',
      '--strict',
      '--skipLibCheck',
      consumer,
      join(externalDir, 'src/client/index.ts'),
      join(externalDir, 'src/client/ui/index.tsx'),
    ],
    { cwd: externalDir, stdio: 'pipe' },
  )
})

caseTest('teams-plugin check, build, pack --sign, and legacy flag-only mode work end-to-end including built CLI bundle', {
  category: 'unit',
  reason: 'Verifies Guard 6 CLI check, artifact build, Ed25519 signing, third-party prefix rules, and publish.mjs legacy compatibility.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-cli-stage2-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  const pluginDir = join(root, 'demo-plugin')
  await createSampleJsPlugin(pluginDir, 'acme-notes')

  const cleanCheck = await checkPlugin(pluginDir, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(cleanCheck.ok, true)
  assert.equal(cleanCheck.violations.length, 0)

  const badPluginDir = join(root, 'bad-plugin')
  await createSampleJsPlugin(badPluginDir, 'bad-notes')
  await writeFile(join(badPluginDir, 'client.js'), "const color = '#ff0000'; export async function run() { return fetch('https://example.com') }\n")
  const badCheck = await checkPlugin(badPluginDir, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(badCheck.ok, false)
  assert.ok(badCheck.violations.some(v => v.rule === 'style-token'))
  assert.ok(badCheck.violations.some(v => v.rule === 'forbidden-fetch'))
  assert.ok(badCheck.violations.some(v => v.rule === 'third-party-boundary'))

  const badExit = await runPluginCli(['check', badPluginDir, '--source-kind', 'third-party', '--prefix', 'acme-', '--json'])
  assert.equal(badExit, 1)

  const builtDir = join(root, 'dist')
  const built = await buildPlugin({ pluginDir, outDir: builtDir, version: '2.0.0' })
  assert.equal(built.length, 2)
  for (const item of built) {
    const validated = await validatePluginArtifact(
      await readFile(item.file, 'utf8'),
      '2.0.0',
      item.file,
      async () => 'teams',
    )
    assert.equal(validated.componentId, item.componentId)
    assert.equal(validated.version, '2.0.0')
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keyFile = join(root, 'signing.pem')
  await writeFile(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const publicPem = publicKey.export({ format: 'pem', type: 'spki' }).toString()
  const commit = '0123456789abcdef0123456789abcdef01234567'

  const packedDir = join(root, 'packed-dir')
  const packExit = await runPluginCli([
    'pack', pluginDir,
    '--out', packedDir,
    '--sign',
    '--repository', 'acme-org/plugins',
    '--commit', commit,
    '--scope', 'teams-private-acme',
    '--prefix', 'acme-',
    '--source-kind', 'third-party',
    '--key-file', keyFile,
  ])
  assert.equal(packExit, 0)
  const clientPkg = JSON.parse(await readFile(join(packedDir, 'acme-notes', 'package.json'), 'utf8')) as {
    name: string
    version: string
    teamsPlugin: { payload: string; signature: string }
  }
  const verifiedClient = verifyPluginPublication(
    { repository: 'acme-org/plugins', scope: 'teams-private-acme', prefix: 'acme-' },
    publicPem,
    clientPkg.version,
    clientPkg.teamsPlugin,
  )
  assert.equal(verifiedClient.commit, commit)

  const cliDist = join(root, 'dist')
  const cliBundle = await buildPluginCli({ outdir: cliDist, syncPackageDist: false })
  const cliPackage = JSON.parse(await readFile(resolve('packages/plugin-cli/package.json'), 'utf8'))
  assert.equal(cliPackage.license, 'Apache-2.0')
  assert.equal(await readFile(join(cliDist, 'LICENSE'), 'utf8'), await readFile(resolve('LICENSE'), 'utf8'))
  assert.match(await readFile(join(cliDist, 'NOTICE'), 'utf8'), /typescript@/)
  assert.match(await readFile(join(cliDist, 'NOTICE'), 'utf8'), /semver@/)
  assert.doesNotMatch(await readFile(cliBundle, 'utf8'), /sourceMappingURL=teams-plugin\.js\.map/)
  await writeFile(join(root, 'package.json'), JSON.stringify(cliPackage))
  const packedCli = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }))
  const clientDir = join(root, 'external-cli-consumer')
  const toolModules = join(root, 'tools/node_modules')
  await mkdir(toolModules, { recursive: true })
  await cp(join(REPO_ROOT, 'node_modules/esbuild'), join(toolModules, 'esbuild'), { recursive: true })
  await symlink(join(REPO_ROOT, 'node_modules/@esbuild'), join(toolModules, '@esbuild'), 'junction')
  await mkdir(clientDir)
  await writeFile(join(clientDir, 'package.json'), JSON.stringify({
    name: 'external-cli-consumer',
    version: '1.0.0',
    type: 'module',
    dependencies: {
      '@icode-teams/plugin-cli': `file:${join(root, packedCli[0].filename)}`,
      esbuild: `file:${join(toolModules, 'esbuild')}`,
    },
  }))
  execFileSync('npm', ['install', '--offline', '--cache', join(root, 'empty-cache'), '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: clientDir,
  })
  const cliDir = join(clientDir, 'node_modules/@icode-teams/plugin-cli')
  const esbuild = JSON.parse(await readFile(join(REPO_ROOT, 'node_modules/esbuild/package.json'), 'utf8'))
  assert.deepEqual(JSON.parse(await readFile(join(cliDir, 'package.json'), 'utf8')).dependencies, { esbuild: esbuild.version })
  const installedCli = join(cliDir, cliPackage.bin['teams-plugin'])
  const imported = execFileSync(process.execPath, ['--input-type=module', '--eval',
    "import { runPluginCli } from '@icode-teams/plugin-cli'; console.log(typeof runPluginCli)"], { cwd: clientDir, encoding: 'utf8' })
  assert.equal(imported.trim(), 'function')
  await writeFile(join(pluginDir, 'contract.ts'), 'export const mode: string = "standalone"')
  const cliOutput = join(clientDir, 'artifacts')
  execFileSync(process.execPath, [installedCli, 'build', pluginDir, '--out', cliOutput], { cwd: clientDir })
  assert.match(await readFile(join(cliOutput, 'acme-notes.json'), 'utf8'), /standalone/)
  const legacyOut = join(root, 'legacy-out')
  const legacyStdout = execFileSync(
    process.execPath,
    [
      cliBundle,
      '--input', join(builtDir, 'acme-notes.json'),
      '--out', legacyOut,
      '--repository', 'acme-org/plugins',
      '--commit', commit,
      '--scope', 'teams-private-acme',
      '--prefix', 'acme-',
    ],
    {
      cwd: root,
      env: { ...process.env, ICODE_PLUGIN_SIGNING_KEY_FILE: keyFile },
      encoding: 'utf8',
    },
  )
  const legacyResult = JSON.parse(legacyStdout) as { name: string; version: string; release: { componentId: string; version: string } }
  assert.equal(legacyResult.name, '@teams-private-acme/plugins')
  assert.equal(legacyResult.release.componentId, 'acme-notes')
  assert.equal(legacyResult.release.version, '2.0.0')

  const standaloneCheckStdout = execFileSync(
    process.execPath,
    [installedCli, 'check', pluginDir, '--source-kind', 'third-party', '--prefix', 'acme-', '--json'],
    { cwd: clientDir, encoding: 'utf8' },
  )
  assert.equal((JSON.parse(standaloneCheckStdout) as { ok: boolean }).ok, true)

  const cliSource = await readFile(cliBundle, 'utf8')
  assert.ok(cliSource.startsWith('#!/usr/bin/env node\n'))

  const handoffReservedDir = join(root, 'reserved-plugin')
  await createSampleJsPlugin(handoffReservedDir, 'scm-platform')
  await assert.rejects(
    runPluginCli([
      'pack', handoffReservedDir,
      '--out', join(root, 'reserved-out'),
      '--sign',
      '--repository', 'official/extensions',
      '--commit', commit,
      '--scope', 'teams-private-official',
      '--source-kind', 'teams',
      '--ownership-handoff', 'scm-platform',
      '--key-file', keyFile,
    ]),
    /invalid private plugin publisher/,
  )

  await assert.rejects(
    runPluginCli([
      'pack', pluginDir,
      '--out', join(root, 'tp-handoff-out'),
      '--sign',
      '--repository', 'acme-org/plugins',
      '--commit', commit,
      '--scope', 'teams-private-acme',
      '--prefix', 'acme-',
      '--source-kind', 'third-party',
      '--ownership-handoff', 'acme-notes',
      '--key-file', keyFile,
    ]),
    /invalid private plugin publisher/,
  )

  const templateDir = resolve(REPO_ROOT, 'examples/third-party-plugin-template')
  const templateCheck = await checkPlugin(templateDir, { sourceKind: 'third-party', prefix: 'acme-' })
  assert.equal(templateCheck.ok, true, JSON.stringify(templateCheck.violations))
  const templateOut = join(root, 'template-dist')
  const templateBuildExit = await runPluginCli([
    'build',
    '--manifest', join(templateDir, 'manifest.json'),
    '--out', templateOut,
    '--source-kind', 'third-party',
  ])
  assert.equal(templateBuildExit, 0)
  const templateClient = JSON.parse(await readFile(join(templateOut, 'acme-connector.json'), 'utf8')) as {
    manifest: { uiApi: string }
    files: Record<string, string>
  }
  assert.equal(templateClient.manifest.uiApi, '13')
  assert.match(templateClient.files['ui.js'] ?? '', /\bexport\s+(?:const|let|var)\s+version\b|\bexport\s*\{[^}]*\bversion\b/)
  assert.doesNotMatch(templateClient.files['ui.js'] ?? '', /from\s*["'](?:react|react-dom|antd)["']/)
})

caseTest('sideload enforces third-party identity, local input boundaries and immutable prebuilt snapshots', {
  category: 'unit',
  reason: 'Checks admission of source manifests, prebuilt directories and JSON artifacts before running plugin code.',
}, async test => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-sideload-inputs-')))
  test.after(() => rm(root, { recursive: true, force: true }))
  const pluginDir = join(root, 'plugin')
  await createSampleJsPlugin(pluginDir)
  const manifestPath = join(pluginDir, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const writeManifest = (value: unknown) => writeFile(manifestPath, JSON.stringify(value))
  await writeManifest({ ...manifest, sourceKind: 'teams' })
  await assert.rejects(loadSideloadClientBundles([pluginDir]), /sourceKind third-party/)
  await assert.rejects(loadSideloadServerBundles([pluginDir]), /sourceKind third-party/)
  await writeManifest({ ...manifest, service: { ...manifest.service, sourceKind: 'teams' } })
  await assert.rejects(loadSideloadServerBundles([pluginDir]), /sourceKind third-party/)
  await writeManifest({ ...manifest, client: { ...manifest.client, pluginScope: { layer: 'platform', id: 'demo-notes' } } })
  await assert.rejects(loadSideloadClientBundles([pluginDir]), /business plugin scopes/)
  const artifact = join(root, 'artifact.json')
  await writeFile(artifact, JSON.stringify({ manifest: { ...manifest.client, sourceKind: 'teams' }, files: {} }))
  await assert.rejects(loadSideloadClientBundles([artifact]), /sourceKind third-party/)
  await writeFile(artifact, JSON.stringify({ ...manifest.service, sourceKind: 'teams', files: {} }))
  await assert.rejects(loadSideloadServerBundles([artifact]), /sourceKind third-party/)
  await writeManifest({ ...manifest, build: { clientEntry: '../client.js' } })
  await assert.rejects(loadSideloadClientBundles([pluginDir]), /invalid plugin input path/)
  await assert.rejects(buildPlugin({ pluginDir }), /invalid plugin input path/)
  await symlink(root, join(pluginDir, 'linked'), 'junction')
  await writeManifest({ ...manifest, build: { serviceEntry: 'linked/service.js' } })
  await assert.rejects(loadSideloadServerBundles([pluginDir]), /without symbolic links/)
  await assert.rejects(buildPlugin({ pluginDir, role: 'server' }), /without symbolic links/)
  await writeManifest({ ...manifest.client, sourceKind: 'teams' })
  await assert.rejects(loadSideloadClientBundles([pluginDir]), /sourceKind third-party/)
  await writeManifest({ ...manifest.client, sourceKind: 'third-party' })
  await writeFile(join(pluginDir, 'contract.js'), 'export {}')
  const original = await readFile(join(pluginDir, 'client.js'), 'utf8')
  const [snapshot] = await loadSideloadClientBundles([pluginDir])
  test.after(() => snapshot.cleanup?.())
  assert.notEqual(snapshot.artifactPath, pluginDir)
  await writeFile(join(pluginDir, 'client.js'), 'export {}')
  assert.equal(await readFile(join(snapshot.artifactPath, 'client.js'), 'utf8'), original)
})

caseTest('formal host --sideload loads local plugins on real startCore and real ServerBundleHost / createBusinessHost and blocks prod', {
  category: 'unit',
  reason: 'Verifies --sideload CLI parsing, prod refusal, real Core BundleHost execution, and real Service ServerBundleHost execution without a dev-host.',
}, async test => {
  const previousEnvironment = process.env.ICODE_DEPLOYMENT_ENVIRONMENT
  process.env.ICODE_DEPLOYMENT_ENVIRONMENT = 'test'
  test.after(() => {
    if (previousEnvironment === undefined) delete process.env.ICODE_DEPLOYMENT_ENVIRONMENT
    else process.env.ICODE_DEPLOYMENT_ENVIRONMENT = previousEnvironment
  })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-sideload-stage2-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'sideload stage2 cleanup failed')
  })

  assert.throws(
    () => assertSideloadAllowed({}),
    /requires an explicit dev, local, or test environment/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'prod' }),
    /forbidden in prod/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_INSTANCE_PURPOSE: 'prod' }),
    /forbidden in prod/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'main' }),
    /forbidden in main/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'staging' }),
    /forbidden in staging/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_INSTANCE_PURPOSE: 'main' }),
    /forbidden in main/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'prod', ICODE_INSTANCE_PURPOSE: 'test' }),
    /forbidden in prod/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'dev', ICODE_INSTALL_ROOT: '/opt/icode' }),
    /forbidden in installed client/,
  )
  assert.throws(
    () => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'dev' }, { installRoot: '/opt/icode' }),
    /forbidden in installed client/,
  )
  assert.doesNotThrow(() => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'dev' }))
  assert.doesNotThrow(() => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'local' }))
  assert.doesNotThrow(() => assertSideloadAllowed({ ICODE_DEPLOYMENT_ENVIRONMENT: 'test' }))
  assert.throws(
    () => parseSideloadArgs(['--sideload']),
    /requires a local plugin directory/,
  )

  const prevSideloadEnv = process.env.ICODE_SIDELOAD_PLUGINS
  process.env.ICODE_SIDELOAD_PLUGINS = '/tmp/should-be-stripped'
  try {
    const installedEnv = buildCoreProcessEnv({
      corePort: 45831,
      daemonPort: 45832,
      credential: 'c',
      componentVersion: '1.0.0',
      installRoot: '/opt/icode-installed',
    })
    assert.equal(installedEnv.ICODE_SIDELOAD_PLUGINS, undefined)
    const devEnv = buildCoreProcessEnv({
      corePort: 45831,
      daemonPort: 45832,
      credential: 'c',
      componentVersion: '1.0.0',
    })
    assert.equal(devEnv.ICODE_SIDELOAD_PLUGINS, '/tmp/should-be-stripped')
  } finally {
    if (prevSideloadEnv === undefined) delete process.env.ICODE_SIDELOAD_PLUGINS
    else process.env.ICODE_SIDELOAD_PLUGINS = prevSideloadEnv
  }

  const pluginDir = join(root, 'sideload-demo')
  await createSampleJsPlugin(pluginDir, 'sideload-demo')
  const parsedArgs = parseSideloadArgs(
    ['--sideload', pluginDir, `--sideload=${pluginDir}`],
    { ICODE_SIDELOAD_PLUGINS: pluginDir },
  )
  assert.deepEqual(parsedArgs, [resolve(pluginDir)])

  const coreDataDir = join(root, 'core-data')
  const credential = 'sideload-test-cred'
  const core = await startCore({
    port: 0,
    credential,
    dataDir: coreDataDir,
    sideloadDirs: [pluginDir],
  })
  cleanups.push(() => core.close())

  const callRes = await fetch(`http://127.0.0.1:${core.port}/api/bundles/sideload-demo/call`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${credential}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ping: 'core-sideload' }),
  })
  assert.equal(callRes.status, 200)
  const callBody = await callRes.json() as { result: { ok: boolean; echo: { ping: string }; componentId: string } }
  assert.equal(callBody.result.ok, true)
  assert.equal(callBody.result.componentId, 'sideload-demo')
  assert.equal(callBody.result.echo.ping, 'core-sideload')

  const serverContext = new Context()
  const telemetry = setupTelemetry({ serviceName: 'sideload-test-service', nodeId: 'server', version: '1.0.0', enabled: false })
  telemetry.provide(serverContext)
  const serverBundles = new ServerBundleHost(
    serverContext,
    createServerInstallationServices(join(root, 'service-host-data')),
    createPluginIsolationObservation,
  )
  cleanups.push(async () => {
    await serverBundles.close()
    await telemetry.shutdown()
  })
  const appliedIds = await applySideloadedServerBundles(serverBundles, [pluginDir])
  assert.deepEqual(appliedIds, ['sideload-demo-api'])
  const serverReply = await serverBundles.call('sideload-demo-api', { ping: 'server-sideload' }) as {
    ok: boolean
    echoed: { ping: string }
    componentId: string
  }
  assert.equal(serverReply.ok, true)
  assert.equal(serverReply.componentId, 'sideload-demo-api')
  assert.equal(serverReply.echoed.ping, 'server-sideload')

  const businessHost = await createBusinessHost({
    dataDir: join(root, 'business-host-data'),
    token: 'mgmt-token',
    callToken: 'call-token',
    observationEnabled: false,
    pg: { url: `sqlite://${join(root, 'business-host.sqlite')}` },
  })
  cleanups.push(() => businessHost.close())
  const [serverBundle] = await loadSideloadServerBundles([pluginDir])
  assert.ok(serverBundle)
  const applyResp = await fetch(`${businessHost.url}/components/apply`, {
    method: 'POST',
    headers: { authorization: 'Bearer mgmt-token', 'content-type': 'application/json' },
    body: JSON.stringify({
      release: serverBundle.release,
      artifact: serverBundle.bytes.toString('base64'),
    }),
  })
  assert.equal(applyResp.status, 200, await applyResp.text())
  const hostCallResp = await fetch(`${businessHost.url}/components/sideload-demo-api/call`, {
    method: 'POST',
    headers: { authorization: 'Bearer call-token', 'content-type': 'application/json' },
    body: JSON.stringify({ input: { ping: 'business-host-http' } }),
  })
  assert.equal(hostCallResp.status, 200)
  const hostCallBody = await hostCallResp.json() as { ok: boolean; echoed: { ping: string } }
  assert.equal(hostCallBody.ok, true)
  assert.equal(hostCallBody.echoed.ping, 'business-host-http')

  const clientBundles = await loadSideloadClientBundles([pluginDir])
  assert.equal(clientBundles.length, 1)
  assert.equal(clientBundles[0]?.manifest.id, 'sideload-demo')
  assert.equal(clientBundles[0]?.manifest.sourceKind, 'third-party')
  assert.equal(serverBundle.release.sourceKind, 'third-party')
  assert.equal(serverBundle.release.size, serverBundle.bytes.length)
  assert.equal(serverBundle.release.sha256, createHash('sha256').update(serverBundle.bytes).digest('hex'))
  for (const item of clientBundles) {
    if (item.cleanup) await item.cleanup()
  }

  const prevInstallRoot = process.env.ICODE_INSTALL_ROOT
  process.env.ICODE_INSTALL_ROOT = join(root, 'fake-install-root')
  try {
    await assert.rejects(
      startCore({
        port: 0,
        credential: 'installed-sideload-test',
        dataDir: join(root, 'installed-core-data'),
        sideloadDirs: [pluginDir],
      }),
      /forbidden in installed client/,
    )
  } finally {
    if (prevInstallRoot === undefined) delete process.env.ICODE_INSTALL_ROOT
    else process.env.ICODE_INSTALL_ROOT = prevInstallRoot
  }

  const privilegedOmittedDir = join(root, 'omitted-sourcekind-privileged')
  await mkdir(privilegedOmittedDir, { recursive: true })
  await writeFile(join(privilegedOmittedDir, 'manifest.json'), JSON.stringify({
    service: {
      componentId: 'acme-priv-server',
      featureId: 'acme-priv',
      version: '1.0.0',
      hostApi: 'server-v5',
      entry: 'service.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'acme-priv' },
      github: { webhook: false, patEncryption: true },
    },
  }))
  await writeFile(join(privilegedOmittedDir, 'service.js'), 'export default function() {}')
  await writeFile(join(privilegedOmittedDir, 'contract.js'), 'export {}')
  await assert.rejects(
    applySideloadedServerBundles(serverBundles, [privilegedOmittedDir]),
    /third-party server plugin must not declare privileged field 'github'/,
  )
})

caseTest('pluginRelease enforces third-party privilege isolation, schema/scope/extension prefixes, and teams clientInstall propagation', {
  category: 'unit',
  reason: 'Verifies P0-1, P0-2, P1-2 and teams Feed clientInstall handoff directly at the private-plugins feed boundary.',
}, async () => {
  const commit = 'a'.repeat(40)
  const thirdPartyOwner = { repository: 'acme/plugins', scope: 'teams-private-acme', sourceKind: 'third-party' as const, prefix: 'acme-' }
  const teamsOwner = { repository: 'official/extensions', scope: 'teams-private-official', sourceKind: 'teams' as const }

  const makeClientBytes = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
    manifest: {
      id: 'acme-widget',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'third-party',
      business: 'business.js',
      contract: 'contract.js',
      pluginScope: { layer: 'business', id: 'acme-widget' },
      ...overrides,
    },
    files: { 'business.js': 'export default function() {}', 'contract.js': 'export {}' },
  }))
  const makeServerBytes = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
    componentId: 'acme-widget-server',
    featureId: 'acme-widget',
    version: '1.0.0',
    hostApi: 'server-v5',
    sourceKind: 'third-party',
    entry: 'server.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: 'acme-widget' },
    files: { 'server.js': 'export default function() {}', 'contract.js': 'export {}' },
    ...overrides,
  }))

  const cleanThirdPartyServer = pluginRelease(thirdPartyOwner, commit, makeServerBytes({
    database: { schema: 'acme_widget' },
    apiTokenScopes: [{ id: 'acme:read', label: 'Acme Read', description: 'Read acme records', actions: ['acme.list'] }],
    extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'acme-forge' }] },
  }))
  assert.equal(cleanThirdPartyServer.componentId, 'acme-widget-server')

  for (const override of [
    { hostOnlyActions: ['secret.op'] },
    { hostDispatch: true },
    { cliScopeResolver: { action: 'resolve', contractVersion: 1, commands: [] } },
    { clientInstall: { default: true, capabilities: ['agents'] } },
    { startup: 'required' },
  ]) {
    assert.throws(() => pluginRelease(thirdPartyOwner, commit, makeClientBytes(override)), /unauthorized/)
  }

  for (const override of [
    { github: { webhook: false, patEncryption: true } },
    { scm: { providers: { github: { webhook: false, patEncryption: true } } } },
    { credentialIdentity: true },
    { backgroundJobs: { startAction: 'a.start', statusAction: 'a.status', cancelAction: 'a.cancel', retryAction: 'a.retry' } },
    { initializationActions: ['init.run'] },
    { objectStorage: { bucket: 'default', maxObjectBytes: 1024, maxAccessTtlSeconds: 60, permissions: ['download'] } },
    { contentStream: { resolveAction: 'content.resolve' } },
    { apiTokenDelegations: [{ targetComponentId: 'team-groups-server', actions: ['membership.resolve'] }] },
    { database: { schema: 'project_blueprint' } },
    { apiTokenScopes: [{ id: 'tasks:read', label: 'Tasks', description: 'Spoofed', actions: ['acme.list'] }] },
    { extensions: { defines: [{ point: 'agent.adapter', version: 1 }] } },
    { extensions: { defines: [{ point: 'other.point', version: 1 }] } },
    { extensions: { implements: [{ point: 'workspace.role-capabilities', version: 1, id: 'acme-role' }] } },
    { extensions: { implements: [{ point: 'connection.connector', version: 1, id: 'github' }] } },
  ]) {
    assert.throws(() => pluginRelease(thirdPartyOwner, commit, makeServerBytes(override)), /unauthorized/)
  }

  const teamsClientRelease = pluginRelease(teamsOwner, commit, makeClientBytes({
    id: 'official-extra',
    sourceKind: 'teams',
    pluginScope: { layer: 'business', id: 'official-extra' },
    clientInstall: { default: true, platforms: ['linux-x64'], capabilities: ['agents'] },
  }))
  assert.deepEqual(teamsClientRelease.clientInstall, {
    default: true,
    platforms: ['linux-x64'],
    capabilities: ['agents'],
  })

  assert.throws(
    () => pluginRelease(teamsOwner, commit, makeServerBytes({
      componentId: 'official-extra-server',
      featureId: 'official-extra',
      sourceKind: 'teams',
      pluginScope: { layer: 'business', id: 'official-extra' },
      clientInstall: { default: true, capabilities: ['agents'] },
    })),
    /unauthorized/,
  )

  const missingInstanceFeed = join(tmpdir(), `icode-missing-feed-${Date.now()}.json`)
  assert.equal(await readPluginFeedConfig(undefined, missingInstanceFeed), undefined)
  assert.equal(await readPluginFeedConfig('', missingInstanceFeed), undefined)
  assert.equal(await readPluginFeedConfig('   ', missingInstanceFeed), undefined)
  await assert.rejects(
    readPluginFeedConfig(join(tmpdir(), `icode-missing-explicit-${Date.now()}.json`), missingInstanceFeed),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  )
})
