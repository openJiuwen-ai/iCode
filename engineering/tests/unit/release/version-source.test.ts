// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { collectVersionSource, writeVersionSourceSnapshot, type VersionSourceReader } from '../../../release/src/version-source.js'
import { runVersionComparisonCollector } from '../../../release/collect-version-comparison.js'

const root = process.cwd()
const files: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fixture', scripts: { test: 'test-runner' } }),
  'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
  'tsconfig.json': '{}',
  'engineering/release/build/package.ts': '// common dispatcher',
  'engineering/release/build/node-artifact.ts': '// common packer',
  'engineering/release/build_inputs.py': '# trusted analyzer identity',
  'engineering/testing/test_scope.py': '# trusted graph identity',
  'engineering/architecture/pack-dependencies.mjs': '// trusted asset analysis',
  '.dependency-cruiser.cjs': 'module.exports = {}',
  'engineering/release/release-components.json': JSON.stringify({ components: {
    'client-daemon': { buildInputs: ['client.ts'] }, 'control-host': { buildInputs: ['server.ts'] },
  } }),
  'client.ts': "import './shared.ts'; export const client = 1",
  'server.ts': "import './shared.ts'; export const server = 1",
  'shared.ts': 'export const shared = 1',
  'docs/guide.md': 'Instructions',
  'tests/client.test.ts': "import '../client.ts'",
}
const git = (repository: string, ...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] }).trim()

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'icode-version-source-')), origin = join(directory, 'origin'), repository = join(directory, 'checkout')
  await mkdir(origin)
  git(origin, 'init', '-q', '-b', 'main')
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(origin, path)), { recursive: true }); await writeFile(join(origin, path), content) }
  git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'initial product inputs')
  const baseline = git(origin, 'rev-parse', 'HEAD')
  git(directory, 'clone', '-q', origin, repository)
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: 'a'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
  const release = (componentId: string, version: string): ReleaseManifest => ({ componentId, version, hostApi: '1', source: { ref: 'main', commit: baseline },
    artifact: 'fixture.tgz', sha256: 'b'.repeat(64), publisher: 'fixture' })
  for (const id of ['client-daemon', 'control-host']) catalog.releases[id] = { '1.0.0-test.2': release(id, '1.0.0-test.2') }
  const change = async (changes: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) await rm(join(origin, path))
      else { await mkdir(dirname(join(origin, path)), { recursive: true }); await writeFile(join(origin, path), content) }
    }
    git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'fixture change')
    return git(origin, 'rev-parse', 'HEAD')
  }
  return { directory, origin, repository, baseline, catalog, release, change }
}

const reader: VersionSourceReader = {
  async readInputs(repository, commit, components) {
    const code = `import importlib.util,json,subprocess,sys,tempfile\nfrom pathlib import Path\nspec=importlib.util.spec_from_file_location('build_inputs',sys.argv[1])\nmodule=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(module)\nrepo,commit=sys.argv[2:4]\nwith tempfile.TemporaryDirectory() as directory:\n source=Path(directory)\n names=subprocess.check_output(['git','-C',repo,'ls-tree','-r','--name-only',commit],text=True).splitlines()\n for name in names:\n  path=source/name\n  path.parent.mkdir(parents=True,exist_ok=True)\n  path.write_bytes(subprocess.check_output(['git','-C',repo,'show',commit+':'+name]))\n graph={entry:['shared.ts'] for entry in ['client.ts','server.ts'] if 'shared.ts' in (source/entry).read_text()}\n result={component:module.identity(source,graph,component,{}) for component in json.loads(sys.argv[4])}\n print(json.dumps(result))`
    return JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', code, resolve(root, 'engineering/release/build_inputs.py'), repository, commit, JSON.stringify(components)],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 }))
  },
}

caseTest('version comparison CLI rejects invalid collection requests without replacing evidence and serves help without a checkout', {
  category: 'unit', reason: 'Exercises the actual CLI entry function: option errors and invalid credentials/registry fail before collection; help has no repository or network requirement.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-version-source-cli-'))
  try {
    const output = join(directory, 'source.json'), token = join(directory, 'token')
    await writeFile(output, 'previous dated evidence')
    await writeFile(token, '')
    const messages: string[] = [], report = (message: string) => { messages.push(message) }
    await runVersionComparisonCollector(['--help'], report)
    checkpoint.equal(messages.length, 1)
    checkpoint.match(messages[0]!, /trusted development\/CI checkout/)
    messages.length = 0
    await checkpoint.rejects(runVersionComparisonCollector([], report), /Usage:/)
    await checkpoint.rejects(runVersionComparisonCollector(['--publish'], report), /Unknown option/)
    await checkpoint.rejects(runVersionComparisonCollector(['unexpected'], report), /Unexpected argument/)
    const args = ['--trusted-repository', directory, '--registry', 'file:///not-a-registry', '--cache', join(directory, 'cache'), '--output', output]
    await checkpoint.rejects(runVersionComparisonCollector([...args, '--token-file', token], report), /invalid npm token file/)
    await checkpoint.rejects(runVersionComparisonCollector(args, report), /invalid explicit npm registry/)
    checkpoint.equal(await readFile(output, 'utf8'), 'previous dated evidence')
    checkpoint.deepEqual(messages, [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('version source compares remote main inputs instead of local HEAD or documentation and test commits', {
  category: 'unit', reason: 'Real isolated Git history and the product identity function prove unchanged input fingerprints despite newer documentation/test commits.',
}, async () => {
  const test = await fixture()
  try {
    const remoteHead = await test.change({ 'docs/guide.md': 'New instructions', 'tests/client.test.ts': "import '../client.ts'; // more assertions" })
    const result = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, reader)
    checkpoint.equal(result.commit, remoteHead)
    checkpoint.notEqual(result.commit, test.baseline)
    checkpoint.equal(git(test.repository, 'rev-parse', 'HEAD'), test.baseline)
    checkpoint.deepEqual(result.components.map(item => item.status), ['same', 'same'])
    checkpoint.ok(result.components.every(item => item.inputSha256 === item.baselineInputSha256 && item.changedFiles.length === 0))
    checkpoint.equal(git(test.repository, 'for-each-ref', 'refs/icode-version-comparison/'), '')
    checkpoint.equal(result.catalogRevision, test.catalog.revision)
  } finally { await rm(test.directory, { recursive: true, force: true }) }
})

caseTest('version source identifies shared input changes for both owners and excludes unrelated test files from the diff', {
  category: 'unit', reason: 'Real snapshots and input identities prove shared-code ownership and the actual Git file difference.',
}, async () => {
  const test = await fixture()
  try {
    await test.change({ 'shared.ts': 'export const shared = 2', 'docs/guide.md': 'New guide' })
    const result = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, reader)
    checkpoint.deepEqual(result.components.map(item => item.status), ['changed', 'changed'])
    checkpoint.ok(result.components.every(item => item.inputSha256 !== item.baselineInputSha256))
    checkpoint.deepEqual(result.components.map(item => item.changedFiles), [['shared.ts'], ['shared.ts']])
  } finally { await rm(test.directory, { recursive: true, force: true }) }
})

caseTest('version source uses both input closures when an input is removed and reports common script edits conservatively', {
  category: 'unit', reason: 'Actual identity projection retains removed inputs and the existing package-script hashing contract.',
}, async () => {
  const test = await fixture()
  try {
    await test.change({ 'client.ts': 'export const client = 2', 'server.ts': 'export const server = 2', 'shared.ts': null,
      'package.json': JSON.stringify({ name: 'fixture', scripts: { test: 'new-test-runner' } }) })
    const result = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, reader)
    checkpoint.deepEqual(result.components.map(item => item.status), ['changed', 'changed'])
    checkpoint.deepEqual(result.components[0]!.changedFiles, ['client.ts', 'package.json', 'shared.ts'])
    checkpoint.deepEqual(result.components[1]!.changedFiles, ['package.json', 'server.ts', 'shared.ts'])
  } finally { await rm(test.directory, { recursive: true, force: true }) }
})

caseTest('version source chooses eligible releases and passes the platform interpreter or explicit override to analysis', {
  category: 'unit', reason: 'The real collector selects eligible versions, omits unpublished components, and passes its platform-specific default or explicit interpreter to the analysis boundary.',
}, async () => {
  const test = await fixture()
  try {
    test.catalog.releases['client-daemon']!['1.0.0-test.10'] = test.release('client-daemon', '1.0.0-test.10')
    test.catalog.releases['client-daemon']!['1.0.0-test.11'] = test.release('client-daemon', '1.0.0-test.11')
    test.catalog.withdrawn = [{ componentId: 'client-daemon', version: '1.0.0-test.11', channel: 'test', reason: 'failed validation', at: new Date().toISOString() }]
    const interpreters: string[] = []
    const inspectedReader: VersionSourceReader = { readInputs: async (repository, commit, components, python) => {
      interpreters.push(python)
      return reader.readInputs(repository, commit, components, python)
    } }
    const result = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, inspectedReader)
    checkpoint.equal(result.components[0]!.baseline.version, '1.0.0-test.10')
    checkpoint.equal(result.components.length, 2)
    checkpoint.equal(result.components.some(item => item.componentId === 'client-core'), false)
    checkpoint.deepEqual(interpreters, [process.platform === 'win32' ? 'python' : 'python3'])
    interpreters.length = 0
    await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog, python: 'explicit-python' }, inspectedReader)
    checkpoint.deepEqual(interpreters, ['explicit-python'])
  } finally { await rm(test.directory, { recursive: true, force: true }) }
})

caseTest('version source failures preserve previous dated evidence and reject revision expressions', {
  category: 'unit', reason: 'Analyzer and Git failures remain explicit; failed collection cannot overwrite a previously completed evidence snapshot.',
}, async () => {
  const test = await fixture()
  try {
    const output = join(test.directory, 'evidence', 'source.json')
    const previous = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, reader)
    await writeVersionSourceSnapshot(output, previous)
    const before = await readFile(output, 'utf8')
    await checkpoint.rejects(async () => {
      const result = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, {
        readInputs: async () => { throw new Error('analysis unavailable') },
      })
      await writeVersionSourceSnapshot(output, result)
    }, /analysis unavailable/)
    checkpoint.equal(await readFile(output, 'utf8'), before)
    checkpoint.equal(git(test.repository, 'for-each-ref', 'refs/icode-version-comparison/'), '')
    for (const branch of ['--upload-pack=bad', 'main~1', '@{-1}', 'main:other', 'refs/heads/main']) {
      await checkpoint.rejects(collectVersionSource({ repository: test.repository, branch, catalog: test.catalog }, reader))
    }
    await checkpoint.rejects(collectVersionSource({ repository: test.repository, branch: 'absent', catalog: test.catalog }, reader), /fetch selected source branch failed/)
  } finally { await rm(test.directory, { recursive: true, force: true }) }
})

caseTest('version source fetches an exact missing publication commit without changing the checkout', {
  category: 'unit', reason: 'A historical release object absent from the real local Git database is fetched by its pinned SHA, while unavailable objects remain errors.',
}, async () => {
  const test = await fixture()
  try {
    const historical = git(test.origin, 'commit-tree', `${test.baseline}^{tree}`, '-p', test.baseline, '-m', 'separate publication source')
    checkpoint.throws(() => git(test.repository, 'cat-file', '-e', historical))
    ;(test.catalog.releases['client-daemon']!['1.0.0-test.2'] as ReleaseManifest).source!.commit = historical
    const result = await collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, reader)
    checkpoint.equal(result.components[0]!.baseline.commit, historical)
    checkpoint.equal(result.components[0]!.status, 'same')
    checkpoint.equal(git(test.repository, 'cat-file', '-t', historical), 'commit')
    checkpoint.equal(git(test.repository, 'rev-parse', 'HEAD'), test.baseline)
    ;(test.catalog.releases['client-daemon']!['1.0.0-test.2'] as ReleaseManifest).source!.commit = 'f'.repeat(40)
    await checkpoint.rejects(collectVersionSource({ repository: test.repository, branch: 'main', catalog: test.catalog }, reader), /fetch missing publication source failed/)
  } finally { await rm(test.directory, { recursive: true, force: true }) }
})
