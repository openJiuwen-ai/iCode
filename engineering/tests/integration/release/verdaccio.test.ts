// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, type Flow } from '../../../testing/flow-test.js'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Agent, get, type Server } from 'node:http'
import type { Socket } from 'node:net'
import { runServer } from 'verdaccio'
import { dependencyRoots, generateSbomFromLockfile } from '../../../security/sbom.js'
import { createHash } from 'node:crypto'
import { tarFile } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-tar.cjs'
import { publicationEnabled } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { githubOidcFixture } from '../../support/release/github-oidc.js'
import { gzipSync } from 'node:zlib'
import { tarHeader, paxPath } from '../../../testing/tar-fixtures.js'
import { extract } from 'tar-stream'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { npmRegistryFixture } from '../../support/release/npm-registry.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog } from '../../../release/src/npm-release-catalog.js'
import { prepareBoundedCatalog, submitBoundedCatalog } from '../../../release/src/npm-catalog-commit.js'
import { publishCatalogArchive } from '../../../release/src/npm-catalog-records.js'

const installationFormat = (version: string, filename: string, bytes: Buffer) => ({ schemaVersion: 1, releaseFormat: 2,
  metadata: { kind: 'installation', componentId: 'fixture', version, platform: 'all', filename },
  files: [{ path: filename, sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o644 }] })

caseTest('invalid guard configuration rejects real Verdaccio startup instead of disabling publication protection', {
  category: 'harness', reason: 'Uses the actual plugin loader and middleware registration; constructor-only checks cannot prove the registry fails closed.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'verdaccio-invalid-guard-'))
  try {
    for (const change of [
      { teams_promotion_github_ids: undefined }, { teams_promotion_github_ids: null },
      { teams_promotion_github_ids: ['invalid'] }, { teams_promotion_github_ids: ['990000002', '990000002'] },
      { teams_trusted_github_ids: undefined }, { teams_trusted_github_ids: null }, { teams_trusted_github_ids: [] },
      { teams_trusted_github_ids: ['invalid'] }, { teams_trusted_github_ids: ['990000002', '990000002'] },
      { teams_publication_environment: null }, { teams_publication_environment: 'unknown' },
      { teams_publication_test_executor: { ref: 'refs/heads/codex/old', sha: 'a'.repeat(40) } },
      { teams_publication_environment: 'test', teams_trusted_github_ids: null, teams_promotion_github_ids: [] },
      { teams_publication_environment: 'test', teams_trusted_github_ids: [], teams_promotion_github_ids: ['990000002'] },
      { teams_disable_oidc_guard: 'true' }, { teams_disable_oidc_guard: null },
      { teams_github_jwks_url: 'https://user:password@example.test' },
      { teams_control_url: 'invalid' }, { max_body_size: 'invalid' },
    ]) {
      let unexpected: Server | undefined
      try {
        await checkpoint.rejects(async () => {
          unexpected = await runServer({ self_path: join(root, 'config.yaml'), storage: join(root, 'storage'), auth: {}, uplinks: {}, web: { enable: false },
            teams_trusted_github_ids: ['990000002'], teams_promotion_github_ids: ['990000002'],
            packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } }, plugins: resolve('engineering/release/registry/plugins'),
            middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, log: { type: 'stdout', format: 'json', level: 'error' }, ...change })
        }, /GitHub IDs|JWKS URL|Control URL|invalid|argument|obsolete TEST|disable production promotion/i, JSON.stringify(change))
      } finally { unexpected?.close() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('only a configured TEST registry starts without a personal GitHub actor list', {
  category: 'harness', reason: 'Exercises actual middleware registration with omitted and empty TEST lists; absent or invalid TEST environment configuration cannot disable the MAIN requirement.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'verdaccio-test-actor-config-'))
  try {
    for (const [index, ids] of [undefined, [], ['990000001']].entries()) {
      await mkdir(join(root, String(index)))
      const server: Server = await runServer({ self_path: join(root, String(index), 'config.yaml'), storage: join(root, String(index), 'storage'), store: { 'teams-local-storage': {} },
        auth: {}, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_promotion_github_ids: [],
        teams_publication_environment: 'test',
        ...(ids === undefined ? {} : { teams_trusted_github_ids: ids }),
        packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } }, plugins: resolve('engineering/release/registry/plugins'),
        middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, log: { type: 'stdout', format: 'json', level: 'error' } })
      try {
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
        const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/-/teams-publication-contract`)
        checkpoint.equal(response.status, 200)
        checkpoint.equal((await response.json() as { catalogDiscovery: string }).catalogDiscovery, 'batches-v1')
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('registry fixture keeps catalog downloads reusable beyond the native six-second idle boundary', {
  category: 'harness', reason: 'Reads a real published catalog tarball through an idle keep-alive connection; a configuration-value assertion cannot detect the programmatic Verdaccio default being lost.', timeout: 20_000,
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow)
  const agent = new Agent({ keepAlive: true, maxSockets: 1, scheduling: 'fifo' })
  try {
    const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, records: {} }))
    const reference = await publishCatalogArchive(fixture.config, createHash('sha256').update(payload).digest('hex'), payload)
    const download = () => new Promise<{ status?: number; bytes: Buffer; socket: Socket; complete: boolean; reusedSocket: boolean }>((resolve, reject) => {
      const request = get(reference.tarball, { agent }, response => {
        const socket = response.socket
        void (async () => {
          const chunks: Buffer[] = []
          for await (const chunk of response) chunks.push(Buffer.from(chunk))
          resolve({ status: response.statusCode, bytes: Buffer.concat(chunks), socket, complete: response.complete, reusedSocket: request.reusedSocket })
        })().catch(reject)
      })
      request.once('error', reject)
    })
    const first = await download()
    checkpoint.equal(first.status, 200)
    checkpoint.equal(first.complete, true)
    checkpoint.equal(`sha512-${createHash('sha512').update(first.bytes).digest('base64')}`, reference.integrity)
    await new Promise(resolve => setTimeout(resolve, 6_500))
    checkpoint.equal(first.socket.destroyed, false, 'the fixture must retain the actual socket after the old five-second timeout plus its one-second buffer')
    const second = await download()
    checkpoint.equal(second.status, 200)
    checkpoint.equal(second.complete, true)
    checkpoint.equal(second.reusedSocket, true)
    checkpoint.equal(second.socket, first.socket, 'a fresh connection cannot conceal premature fixture closure')
    checkpoint.deepEqual(second.bytes, first.bytes)
    checkpoint.equal(`sha512-${createHash('sha512').update(second.bytes).digest('base64')}`, reference.integrity)
  } finally { agent.destroy(); await fixture.close() }
})

caseTest('standalone catalog reader rejects conflicting paths, malformed extensions and trailing members', {
  category: 'harness', reason: 'The independently packaged publish guard and mirror must agree on one complete catalog member.',
}, async () => {
  const path = 'package/payload/catalog.json'
  const header = tarHeader({ path }), end = Buffer.alloc(1024)
  for (const tail of [
    tarHeader({ path: 'package/PAYLOAD/other' }), tarHeader({ path: 'package/payload' }),
    tarHeader({ path: path + '/other' }), paxPath(path), Buffer.concat([end, header]),
    tarHeader({ path: 'package/link', type: 'SymbolicLink', linkpath: path }),
  ]) {
    await checkpoint.rejects(tarFile(gzipSync(Buffer.concat([header, tail, end])), path))
  }
  await checkpoint.rejects(tarFile(gzipSync(Buffer.concat([header, end])), path, ['package/package.json']))
  await checkpoint.rejects(tarFile(gzipSync(Buffer.concat([header, end])), path, undefined, 1024))
  checkpoint.deepEqual(await tarFile(gzipSync(Buffer.concat([header, end])), path), Buffer.alloc(0))
})

caseTest('catalog guard rejects archive aliases and duplicate entries that npm consumers would read differently', {
  category: 'harness', reason: 'Compares tar extraction with npm-style root stripping with bounded commit authorization through actual Verdaccio HTTP, including PAX and GNU path extensions.',
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow, { githubOidc: true })
  try {
    const entry = (path: string, data: Buffer, type: 'File' | 'NextFileHasLongPath' = 'File') => {
      const header = tarHeader({ path, size: data.length, mode: 0o644, type })
      return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)])
    }
    const body = Buffer.from(JSON.stringify({ schemaVersion: 4, generation: 1, previous: null, root: null, current: {}, changes: [], combinationCount: 0 }))
    const cases = [
      { label: 'duplicate catalog', tail: entry('package/payload/catalog.json', body) },
      { label: 'dot path alias', tail: entry('package/payload/./catalog.json', body) },
      { label: 'different npm root', tail: entry('other/payload/catalog.json', body) },
      { label: 'PAX path override', tail: Buffer.concat([paxPath('package/payload/catalog.json'), entry('package/decoy.json', body)]) },
      { label: 'GNU long path override', tail: Buffer.concat([entry('././@LongLink', Buffer.from('package/payload/catalog.json\0'), 'NextFileHasLongPath'), entry('package/decoy.json', body)]) },
    ]
    const publish = async (id: string, tail: Buffer, duplicate: boolean) => {
      const name = `@icode-teams/installation-catalog-commit-${id}`, version = `0.0.0-c${id}`, filename = `catalog-${version}.tgz`
      const manifest = { name, version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2,
        metadata: { kind: 'installation', componentId: `catalog-commit-${id}`, version, platform: 'universal', filename: 'catalog.json' },
        files: [{ path: 'catalog.json', sha256: id, mode: 420 }] } }
      const bytes = gzipSync(Buffer.concat([entry('package/package.json', Buffer.from(JSON.stringify(manifest))), ...(duplicate ? [entry('package/payload/catalog.json', Buffer.from('{}'))] : []), tail, Buffer.alloc(1024)]))
      const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`, tarball = `${fixture.config.registry}${name}/-/${filename}`
      const response = await fetch(new URL(encodeURIComponent(name), fixture.config.registry), { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, _id: name, 'dist-tags': { candidate: version }, versions: { [version]: { ...manifest, dist: { integrity, tarball } } },
          _attachments: { [filename]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } } }) })
      checkpoint.equal(response.status, 201); await response.arrayBuffer()
      const commit = await fetch(new URL('-/teams-publication-head', fixture.config.registry), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedHead: null, commit: { id, generation: 1, reference: { registry: fixture.config.registry, name, version, tarball, integrity, releaseFormat: 2 } } }) })
      return { status: commit.status, error: await commit.text(), bytes }
    }
    for (const [index, sample] of cases.entries()) {
      const result = await publish(createHash('sha256').update(String(index)).digest('hex'), sample.tail, true)
      const parser = extract()
      const strippedCatalog = async () => {
        let catalog: Buffer | undefined
        for await (const member of parser) {
          const chunks: Buffer[] = []
          for await (const bytes of member) chunks.push(bytes)
          if (join(...member.header.name.split('/').slice(1)) === join('payload', 'catalog.json')) catalog = Buffer.concat(chunks)
        }
        return catalog
      }
      const [catalog] = await Promise.all([strippedCatalog(), pipeline(Readable.from([result.bytes]), createGunzip(), parser)])
      checkpoint.deepEqual(catalog, body, sample.label)
      checkpoint.equal(result.status, 403, sample.label); checkpoint.match(result.error, /unique canonical package paths/)
      checkpoint.equal(await fetchNpmReleaseCatalog(fixture.config), undefined, 'uploaded malformed archive cannot become a committed head')
    }
    const valid = await publish(createHash('sha256').update(body).digest('hex'), Buffer.concat([paxPath('package/payload/catalog.json'), entry('package/decoy.json', body)]), false)
    checkpoint.equal(valid.status, 200, 'one effective canonical PAX path remains valid')
  } finally { await fixture.close() }
})

caseTest('registry GitHub allowlist protects platform and default catalog changes without restricting business combinations or reused platform references', {
  category: 'harness', reason: 'Exercises service-side OIDC signatures and immutable actor allowlists at the real bounded catalog delta boundary.',
}, async () => {
  const claims: Record<string, unknown> = {}, fixture = await npmRegistryFixture({} as Flow, { githubOidc: claims })
  try {
    const ordinary = { ...fixture.config, githubOidcToken: undefined }
    let current = await prepareBoundedCatalog(ordinary, { changes: [] }); await submitBoundedCatalog(ordinary, current)
    const combination = (id: string, projectDefault: boolean, members: object[] = []) => ({ id: id.repeat(64), schemaVersion: 2, version: '1.0.0',
      scope: id, source: { ref: 'fixture', commit: 'a'.repeat(40) }, operationKey: id.repeat(64), createdAt: '2026-10-24T00:00:00Z', projectDefault, runtimes: [], members })
    const business = combination('a', false)
    current = await prepareBoundedCatalog(ordinary, { previous: current, changes: [{ path: ['combinations', business.id], value: business }] }); await submitBoundedCatalog(ordinary, current)
    const platform = { componentId: 'client-core', version: '1.0.0', sha256: 'b'.repeat(64), publisher: 'icode-teams-official' }
    const defaults = combination('b', true, [{ componentId: platform.componentId, version: platform.version }])
    const protectedCommit = await prepareBoundedCatalog(ordinary, { previous: current, changes: [{ path: ['releases', platform.componentId, platform.version], value: platform }, { path: ['combinations', defaults.id], value: defaults }] })
    await checkpoint.rejects(submitBoundedCatalog(ordinary, protectedCommit), /trusted GitHub/)
    claims.actor_id = '999999'; await checkpoint.rejects(submitBoundedCatalog(fixture.config, protectedCommit), /not trusted/)
    claims.actor_id = '990000001'; await submitBoundedCatalog(fixture.config, protectedCommit)
    const reused = combination('c', false, [{ componentId: platform.componentId, version: platform.version }])
    const next = await prepareBoundedCatalog(ordinary, { previous: protectedCommit, changes: [{ path: ['combinations', reused.id], value: reused }] })
    await submitBoundedCatalog(ordinary, next)
    checkpoint.equal((await (await fetch(new URL('-/teams-publication-head', fixture.config.registry))).json() as any).head.id, next.pointer.id,
      'an ordinary combination reusing published platform facts does not require new platform authority')
  } finally { await fixture.close() }
})

caseTest('offline registry deployment preserves isolated state and rejects invalid specifications', { category: 'harness', reason: 'Exercises deployment tooling with controlled systemd, ownership and runtime adapters; no host service is changed.' }, () => {
  execFileSync('python3', ['-B', 'operations/tests/fixtures/applications/deployment/test_verdaccio.py'], { stdio: 'pipe' })
})

caseTest('only the pinned Verdaccio core resolves the local package matcher in both lockfiles', {
  category: 'harness', reason: 'Checks runtime module resolution and the CycloneDX dependency edges, including npm aliases.',
}, async () => {
  const require = createRequire(import.meta.url)
  const fromCore = createRequire(require.resolve('@verdaccio/core'))
  checkpoint.equal(fromCore.resolve('minimatch'), await realpath('engineering/release/registry/matcher/index.cjs'))
  const matcher = 'pkg:npm/%40icode-teams/verdaccio-matcher@1.0.0'
  for (const base of ['.', 'engineering/release/registry']) {
    const { bom } = await generateSbomFromLockfile(join(base, 'package-lock.json'))
    const consumers = bom.dependencies.filter(edge => edge.dependsOn.includes(matcher)).map(edge => edge.ref)
    checkpoint.deepEqual(consumers.filter(ref => ref !== bom.metadata.component.purl), ['pkg:npm/%40verdaccio/core@8.4.3'])
    checkpoint.deepEqual(bom.dependencies.find(edge => edge.ref === matcher)?.dependsOn, ['pkg:npm/picomatch@4.0.5'])
    const legacy = bom.components.filter(component => ['minimatch', 'nonrecursive-glob-match'].includes(component.name))
    if (base !== '.') checkpoint.deepEqual(legacy, [])
    const core = bom.dependencies.find(edge => edge.ref === 'pkg:npm/%40verdaccio/core@8.4.3')!
    checkpoint.equal(legacy.some(component => core.dependsOn.includes(component.purl)), false)
  }
})

caseTest('Verdaccio matches package names case-insensitively in configured order with segment boundaries', {
  category: 'harness', reason: 'Exercises both upstream entry points with exact private grants before the wildcard denial.',
}, async () => {
  const cjs = createRequire(import.meta.url)('@verdaccio/core')
  const esm = await import('@verdaccio/core')
  const patterns = ['@teams-private-lab/plugins', '@teams-private-lab/promotions', '@teams-private-*/*',
    '@teams-user-*/*', '@teams-group-*/*', '@icode-teams/*', '@*/*', '**']
  const rules = Object.fromEntries(patterns.map(key => [key, { key }]))
  const cases: [string, string | undefined][] = [
    ['@teams-private-lab/plugins', '@teams-private-lab/plugins'],
    ['@teams-private-lab//promotions/', '@teams-private-lab/promotions'],
    ['@teams-private-lab/plugins-more', '@teams-private-*/*'],
    ['@teams-private-lab-2/promotions', '@teams-private-*/*'],
    ['@teams-private-/plugins', '@teams-private-*/*'],
    ['@teams-user-abc/x.y', '@teams-user-*/*'], ['@teams-group-123/x', '@teams-group-*/*'],
    ['@icode-teams/plugin-sdk', '@icode-teams/*'], ['@teams-private/unlisted', '@*/*'],
    ['@other/x', '@*/*'], ['unscoped', '**'], ['@scope/foo/bar', '**'], ['@scope/.hidden', undefined],
  ]
  for (const { authUtils } of [cjs, esm]) {
    const match = authUtils.getMatchedPackagesSpec
    for (const [name, expected] of cases) {
      for (const input of [name, name.toUpperCase()]) checkpoint.equal(match(input, rules)?.key, expected, input)
    }
    checkpoint.equal(match('@teams-private-lab/plugins', { '**': rules['**'], ...rules }), rules['**'])
    checkpoint.equal(match('@teams-private-lab/plugins', { '@other/*': {} }), undefined)
    checkpoint.throws(() => match('x', { '(x|y)': {}, '**': {} }), /Unsupported Verdaccio package pattern/)
  }
})

caseTest('both Verdaccio consumers resolve the local MIT authentication package in both lockfiles and SBOMs', {
  category: 'harness', reason: 'Checks the actual dependency graph including nested copies and the runtime resolution used by the plugin loader.',
}, async () => {
  const name = 'verdaccio-htpasswd'
  const source = join(dependencyRoots.registry, 'htpasswd')
  const local = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  checkpoint.equal(local.name, name)
  checkpoint.equal(local.license, 'MIT')
  checkpoint.equal(local.version, '13.1.3-icode.1')
  checkpoint.match(await readFile(join(source, 'LICENSE'), 'utf8'), /Copyright \(c\) 2025 Verdaccio contributors/)
  checkpoint.match(await readFile('NOTICE', 'utf8'), /verdaccio-htpasswd 13\.1\.3-icode\.1 \(MIT\)/)
  for (const [key, root] of Object.entries(dependencyRoots)) {
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const lockfile = join(root, 'package-lock.json')
    const raw = await readFile(lockfile, 'utf8')
    checkpoint.doesNotMatch(raw, /unix-crypt-td-js/)
    const { packages } = JSON.parse(raw)
    const target = key === 'main' ? source.replaceAll('\\', '/') : 'htpasswd'
    checkpoint.equal(manifest.overrides[name], '$verdaccio-htpasswd')
    checkpoint.equal((key === 'main' ? manifest.devDependencies : manifest.dependencies)[name], 'file:' + target)
    checkpoint.deepEqual(Object.keys(packages).filter(path => path.endsWith('/' + name)), ['node_modules/' + name])
    checkpoint.deepEqual(packages['node_modules/' + name], { resolved: target, link: true })
    checkpoint.deepEqual(packages[target].dependencies, local.dependencies)
    const { bom } = await generateSbomFromLockfile(lockfile)
    const components = bom.components.filter(component => component.name === name)
    checkpoint.deepEqual(components.map(component => component.version), [local.version])
    checkpoint.deepEqual(components[0]!.licenses, [{ license: { id: 'MIT' } }])
    for (const owner of ['verdaccio', '@verdaccio/auth']) {
      const qualified = bom.components.find(component => [component.group, component.name].filter(Boolean).join('/') === owner)
      checkpoint.ok(bom.dependencies.find(edge => edge.ref === qualified?.purl)?.dependsOn.includes(components[0]!.purl), owner)
    }
  }
  const requireVerdaccio = createRequire(createRequire(import.meta.url).resolve('verdaccio'))
  const requireAuth = createRequire(requireVerdaccio.resolve('@verdaccio/auth'))
  for (const consumer of [requireVerdaccio, requireAuth]) {
    checkpoint.equal(consumer.resolve(name), await realpath(join(source, 'index.js')))
  }
  const plugin = requireAuth(name)
  checkpoint.throws(() => plugin.default({ algorithm: 'crypt', file: 'unused' }, {}), /Unsupported htpasswd/)
  const { generateHtpasswdLine, verifyPassword } = createRequire(requireAuth.resolve(name))('./utils')
  await checkpoint.rejects(generateHtpasswdLine('fixture', 'unused', { algorithm: 'crypt' }), /Unexpected hash algorithm/)
  checkpoint.equal(await verifyPassword('unused', 'invalidrecord'), false)
  checkpoint.equal(await verifyPassword('unused', '$2b$invalid'), false)
})

async function stageRegistryModules(current: string) {
  const source = 'engineering/release/registry'
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  const { packages } = JSON.parse(await readFile(join(source, 'package-lock.json'), 'utf8'))
  checkpoint.deepEqual(packages[''].dependencies, manifest.dependencies)
  checkpoint.equal(packages[''].license, manifest.license)
  const plugins = join(current, 'plugins')
  await cp(join(source, 'plugins'), plugins, { recursive: true })
  const modules = new Set(['verdaccio', 'js-yaml', 'verdaccio-htpasswd'])
  for (const plugin of await readdir(plugins, { withFileTypes: true })) {
    if (!plugin.isDirectory()) continue
    const metadata = JSON.parse(await readFile(join(plugins, plugin.name, 'package.json'), 'utf8'))
    checkpoint.equal(metadata.license, manifest.license)
    for (const [name, version] of Object.entries(metadata.peerDependencies)) {
      modules.add(name)
      checkpoint.equal(manifest.dependencies[name], version, `${plugin.name} requires ${name} in the registry bundle`)
    }
  }
  checkpoint.deepEqual(new Set(Object.keys(manifest.dependencies)), modules)
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    const path = `node_modules/${name}`
    const installed = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'))
    checkpoint.equal(installed.name, name)
    const entry = packages[path]
    const locked = entry.link ? packages[entry.resolved] : entry
    checkpoint.equal(entry.link ? 'file:' + entry.resolved : locked.version, version, name)
    checkpoint.equal(installed.version, locked.version, name)
    checkpoint.equal(installed.license, locked.license, name)
    await mkdir(dirname(join(current, path)), { recursive: true })
    await symlink(await realpath(path), join(current, path), 'junction')
  }
}

caseTest('generated standalone registry configuration starts with blank storage and rejects anonymous publication and registration', { category: 'harness', reason: 'Validates generated infrastructure configuration against a real isolated Verdaccio HTTP server, outside any Teams business runtime.' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'verdaccio-config-')))
  let server: Server | undefined
  try {
    const spec = { name: 'icode-isolated', version: '6.10.3', node_version: '22.23.5',
      config_dir: join(root, 'config'), data_dir: join(root, 'data'), program_dir: join(root, 'program'),
      listen_host: '127.0.0.1', listen_port: 14873, public_url: 'http://127.0.0.1:14873', max_body_size_mb: 1, trusted_github_ids: ['990000001', '990000002'], promotion_github_ids: ['990000002'] }
    const specification = join(root, 'spec.json')
    await writeFile(specification, JSON.stringify(spec))
    await mkdir(spec.data_dir)
    const current = join(spec.program_dir, 'current')
    await stageRegistryModules(current)
    const requireRegistry = createRequire(join(current, 'package.json'))
    await writeFile(join(spec.data_dir, 'htpasswd'), '')
    const rendered = execFileSync('python3', ['-B', 'operations/tests/fixtures/applications/deployment/test_verdaccio.py', '--render-config', specification], { encoding: 'utf8' })
    const config = JSON.parse(rendered)
    checkpoint.deepEqual(requireRegistry('js-yaml').load(rendered), config)
    checkpoint.deepEqual(config.uplinks, {})
    checkpoint.equal(config.max_body_size, '1mb')
    const running: Server = await requireRegistry('verdaccio').runServer({ ...config, self_path: join(root, 'config.yaml'), log: { type: 'stdout', format: 'json', level: 'error' } })
    server = running
    await new Promise<void>((resolve, reject) => { running.once('error', reject); running.listen(0, '127.0.0.1', resolve) })
    const address = running.address()
    if (!address || typeof address === 'string') throw new Error('isolated registry did not bind TCP')
    const url = `http://127.0.0.1:${address.port}`
    checkpoint.equal((await fetch(`${url}/-/ping`)).status, 200)
    checkpoint.deepEqual(await (await fetch(`${url}/-/teams-publication-contract`)).json(), { schemaVersion: 1, releaseFormat: 2, samePackageWrite: 'exclusive', storageOwners: 1, catalogCommit: 'compare-and-set', environmentAdmission: 'workflow-separated-v1', catalogStorage: 'batches-v1', deploymentMaterials: 'trusted-publication-v1', installationPlans: 'trusted-publication-v1', catalogDiscovery: 'batches-v1' })
    checkpoint.equal((await fetch(`${url}/not-published`)).status, 404)
    const registration = await fetch(`${url}/-/user/org.couchdb.user:unauthorized`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'unauthorized', password: 'test-only-password' }) })
    checkpoint.equal(registration.status, 409)
    const publication = await fetch(`${url}/@icode-teams%2funauthorized`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '@icode-teams/unauthorized', versions: {} }) })
    checkpoint.equal(publication.status, 401)
    const tooLarge = await fetch(`${url}/@icode-teams%2foversized`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: 'a'.repeat(2 * 1024 * 1024) }) })
    checkpoint.equal(tooLarge.status, 401, 'authorization rejects anonymous bodies before publication parsing')
    checkpoint.equal(await readFile(join(spec.data_dir, 'htpasswd'), 'utf8'), '')
  } finally {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()))
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('registry publication leases authorize first, release incomplete uploads and fence disconnected storage writes', { category: 'harness', reason: 'Exercises actual isolated Verdaccio HTTP authorization, aborted uploads and a controlled filesystem commit delay; no shared registry or Teams runtime is changed.', timeout: 20_000 }, async t => {
  const { connect } = await import('node:net')
  const fs = await import('node:fs')
  const { resolve } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'verdaccio-lease-'))
  let server: Server | undefined, resumeWrite: (() => void) | undefined
  const config = { self_path: join(root, 'config.yaml'), storage: join(root, 'storage'), auth: { htpasswd: { file: join(root, 'htpasswd'), max_users: 1 } }, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_trusted_github_ids: ['990000001', '990000002'], teams_promotion_github_ids: ['990000002'],
    packages: { '@icode-teams/*': { access: '$all', publish: '$authenticated', unpublish: [] } }, plugins: resolve('engineering/release/registry/plugins'),
    middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, max_body_size: '1mb', log: { type: 'stdout', format: 'json', level: 'error' } }
  const waitFor = async <T>(read: () => Promise<T>, check: (value: T) => boolean) => {
    let last: T
    const deadline = Date.now() + 3_000
    do { last = await read(); if (check(last)) return last; await new Promise(resolve => setTimeout(resolve, 15)) } while (Date.now() < deadline)
    throw new Error('registry lease condition timed out: ' + JSON.stringify(last!))
  }
  try {
    const running: Server = await runServer(config); server = running
    await new Promise<void>((resolveListen, reject) => { running.once('error', reject); running.listen(0, '127.0.0.1', resolveListen) })
    const port = (running.address() as { port: number }).port, url = `http://127.0.0.1:${port}`
    const registration = await fetch(`${url}/-/user/org.couchdb.user:lease-publisher`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'lease-publisher', password: 'isolated-registry-password' }) })
    checkpoint.equal(registration.status, 201)
    const token = (await registration.json() as { token: string }).token
    const oversized = await fetch(`${url}/@icode-teams%2foversized`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ body: 'a'.repeat(2 * 1024 * 1024) }) })
    checkpoint.equal(oversized.status, 413); await oversized.arrayBuffer()
    const probe = async (name: string, credential?: string) => { const result = await fetch(`${url}/@icode-teams%2f${name}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: '{}' }); await result.arrayBuffer(); return result.status }
    const upload = async (name: string, body: string, length: number, credential?: string) => {
      const socket = connect(port, '127.0.0.1'); await once(socket, 'connect')
      const response: string[] = []; const errors: NodeJS.ErrnoException[] = []; socket.on('data', chunk => response.push(String(chunk))); socket.on('error', error => { errors.push(error) })
      socket.write(`PUT /@icode-teams%2f${name} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n${credential ? `Authorization: Bearer ${credential}\r\n` : ''}\r\n${body}`)
      return { socket, response, async abort() { const closed = once(socket, 'close'); socket.destroy(); await closed; for (const error of errors) if (error.code !== 'ECONNRESET') throw error } }
    }
    const anonymous = await upload('installation-publication-catalog-v2', '{', 100_000)
    await waitFor(async () => anonymous.response.join(''), value => value.includes('401'))
    await anonymous.abort()
    checkpoint.equal(await probe('installation-publication-catalog-v2'), 401, 'anonymous incomplete upload cannot hold a publication lease')
    const partial = await upload('incomplete-publication', '{', 100_000, token)
    await waitFor(() => probe('incomplete-publication', token), status => status === 409)
    await partial.abort()
    checkpoint.equal(await waitFor(() => probe('incomplete-publication', token), status => status !== 409), 400, 'format admission rejects incomplete JSON cannot enter storage and releases its lease')

    const name = '@icode-teams/storage-fence'
    const document = JSON.stringify({ _id: name, name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name, version: '1.0.0', teamsArtifact: installationFormat('1.0.0', 'storage-fence-1.0.0.tgz', Buffer.from('isolated storage bytes')), dist: { tarball: `${url}/${name}/-/storage-fence-1.0.0.tgz` } } },
      _attachments: { 'storage-fence-1.0.0.tgz': { content_type: 'application/octet-stream', data: Buffer.from('isolated storage bytes').toString('base64'), length: 22 } } })
    const originalRename = fs.default.rename
    let entered!: () => void, block = true
    const storageEntered = new Promise<void>(resolveEntered => { entered = resolveEntered })
    const rename = t.mock.method(fs.default, 'rename', (...args: Parameters<typeof originalRename>) => {
      if (block && String(args[1]).includes('storage-fence') && String(args[1]).endsWith('package.json')) { block = false; resumeWrite = () => originalRename(...args); entered(); return }
      return originalRename(...args)
    })
    const complete = await upload('storage-fence', document, Buffer.byteLength(document), token)
    let storageTimeout: NodeJS.Timeout | undefined
    try {
      await Promise.race([storageEntered, new Promise<never>((_, reject) => {
        storageTimeout = setTimeout(() => reject(new Error('publication did not enter real storage')), 3_000)
      })])
    } finally { clearTimeout(storageTimeout) }
    checkpoint.equal(await probe('storage-fence', token), 409)
    await complete.abort()
    checkpoint.equal(await probe('storage-fence', token), 409, 'fully received body may already own storage; disconnect cannot release its lease')
    resumeWrite!(); resumeWrite = undefined
    await waitFor(async () => { const response = await fetch(`${url}/@icode-teams%2fstorage-fence`); const value = await response.json() as { versions?: Record<string, unknown> }; return Boolean(value.versions?.['1.0.0']) }, Boolean)
    checkpoint.equal(await probe('storage-fence', token), 409, 'unknown response completion remains fenced even after the file write')
    rename.mock.restore()
    running.closeAllConnections(); await new Promise<void>((resolveClose, reject) => running.close(error => error ? reject(error) : resolveClose()))
    server = await runServer(config)
    await new Promise<void>((resolveListen, reject) => { server!.once('error', reject); server!.listen(port, '127.0.0.1', resolveListen) })
    checkpoint.equal(await probe('storage-fence', token), 400, 'format admission after a verified single-owner restart clears the abandoned lease')
  } finally {
    resumeWrite?.()
    if (server) { server.closeAllConnections(); await new Promise<void>((resolveClose, reject) => server!.close(error => error ? reject(error) : resolveClose())) }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('catalog commits compare the persistent base and reject tag bypasses and reused slots', {
  category: 'harness', reason: 'Uses authenticated real registry CAS, immutable staged commits and persistent head corruption; no shared registry is changed.',
}, async () => {
  const fixture = await npmRegistryFixture({} as Flow, { authenticated: true, githubOidc: true })
  try {
    const initial = await commitNpmReleaseCatalog(fixture.config, { catalog: { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} } })
    const left = await prepareBoundedCatalog(fixture.config, { previous: initial.bounded, changes: [{ path: ['platform', '1.0.0'], value: { owner: 'left' } }] })
    const right = await prepareBoundedCatalog(fixture.config, { previous: initial.bounded, changes: [{ path: ['platform', '1.0.1'], value: { owner: 'right' } }] })
    const outcomes = await Promise.allSettled([submitBoundedCatalog(fixture.config, left), submitBoundedCatalog(fixture.config, right)])
    checkpoint.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1)
    checkpoint.equal(outcomes.filter(result => result.status === 'rejected').length, 1)
    const current = (await fetchNpmReleaseCatalog(fixture.config))!, loser = current.catalog.revision === left.pointer.id ? right : left
    await checkpoint.rejects(submitBoundedCatalog(fixture.config, loser), /409/)
    await checkpoint.rejects(fetchNpmReleaseCatalog(fixture.config, loser.pointer.reference.version), /not part of committed/)
    await checkpoint.rejects(prepareBoundedCatalog(fixture.config, { previous: current.bounded, changes: [{ path: current.bounded!.commit.changes[0]!.path, value: { owner: 'substituted' } }] }), /immutable/)
    const name = '@icode-teams/installation-publication-catalog-v2'
    for (const target of [`/-/package/${name}/dist-tags/teams-current`, `/-/package/${name}/dist-tags`, `/${name}/-rev/1`, `/${name}/-/catalog.tgz/-rev/1`]) for (const method of ['PUT', 'DELETE']) {
      const response = await fetch(new URL(target, fixture.config.registry), { method, headers: { authorization: `Bearer ${fixture.config.token}`, 'content-type': 'application/json' }, body: '{}' })
      checkpoint.equal(response.status, 405, target); await response.arrayBuffer()
    }
    const file = join(fixture.root, 'storage', '.teams-publication', 'head.json'), bytes = await readFile(file)
    await writeFile(file, JSON.stringify({ ...JSON.parse(bytes.toString()), id: 'corrupt-head' }))
    await checkpoint.rejects(fetchNpmReleaseCatalog(fixture.config), /discovery unavailable/)
    await checkpoint.rejects(submitBoundedCatalog(fixture.config, loser), /pointer/)
    await writeFile(file, bytes)
    checkpoint.equal((await fetchNpmReleaseCatalog(fixture.config))!.catalog.revision, current.catalog.revision)
  } finally { await fixture.close() }
})

caseTest('deployed public prefix survives strip-prefix proxy and returns authenticated publication bytes', { category: 'harness', reason: 'Uses the deployment public URL renderer, real authenticated Verdaccio and a strip-prefix HTTP proxy to verify generated tarball references and bytes.', timeout: 20_000 }, async () => {
  const { createServer, request } = await import('node:http')
  const { resolve } = await import('node:path')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'verdaccio-prefix-')))
  let registry: Server | undefined, proxy: Server | undefined
  const previousPublicUrl = process.env.VERDACCIO_PUBLIC_URL
  try {
    proxy = createServer((incoming, outgoing) => {
      if (!incoming.url?.startsWith('/npm/')) { outgoing.writeHead(404).end(); return }
      const upstream = request({ host: '127.0.0.1', port: (registry!.address() as { port: number }).port, method: incoming.method,
        path: incoming.url.slice('/npm'.length), headers: incoming.headers }, response => {
        outgoing.writeHead(response.statusCode!, response.headers)
        response.pipe(outgoing)
      })
      upstream.on('error', error => outgoing.destroy(error))
      incoming.pipe(upstream)
    })
    await new Promise<void>((done, reject) => { proxy!.once('error', reject); proxy!.listen(0, '127.0.0.1', done) })
    const publicUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}/npm`
    const spec = { name: 'icode-prefix', version: '6.10.3', node_version: '22.23.5', config_dir: join(root, 'config'), data_dir: join(root, 'data'),
      program_dir: join(root, 'program'), listen_host: '127.0.0.1', listen_port: (proxy.address() as { port: number }).port, public_url: publicUrl, max_body_size_mb: 1, trusted_github_ids: ['990000001', '990000002'], promotion_github_ids: ['990000002'] }
    const specification = join(root, 'spec.json')
    await writeFile(specification, JSON.stringify(spec))
    process.env.VERDACCIO_PUBLIC_URL = execFileSync('python3', ['-B', 'operations/tests/fixtures/applications/deployment/test_verdaccio.py', '--render-public-url', specification], { encoding: 'utf8' }).trim()
    checkpoint.equal(process.env.VERDACCIO_PUBLIC_URL, `${publicUrl}/`)
    registry = await runServer({ self_path: join(root, 'config.yaml'), storage: join(root, 'storage'), auth: { htpasswd: { file: join(root, 'htpasswd'), max_users: 1 } }, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_trusted_github_ids: ['990000001', '990000002'], teams_promotion_github_ids: ['990000002'],
      packages: { '@icode-teams/*': { access: '$all', publish: '$authenticated', unpublish: [] } }, plugins: resolve('engineering/release/registry/plugins'),
      middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, max_body_size: '1mb', log: { type: 'stdout', format: 'json', level: 'error' } })
    await new Promise<void>((done, reject) => { registry!.once('error', reject); registry!.listen(0, '127.0.0.1', done) })
    const registration = await fetch(`${publicUrl}/-/user/org.couchdb.user:prefix-publisher`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'prefix-publisher', password: 'isolated-prefix-password' }) })
    checkpoint.equal(registration.status, 201)
    const token = (await registration.json() as { token: string }).token
    const name = '@icode-teams/prefix-bytes', filename = 'prefix-bytes-1.0.0.tgz', bytes = Buffer.from([0, 255, 10, 13, 128, 42])
    const body = JSON.stringify({ _id: name, name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name, version: '1.0.0', teamsArtifact: installationFormat('1.0.0', filename, bytes), dist: { tarball: `${publicUrl}/${name}/-/${filename}` } } },
      _attachments: { [filename]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } } })
    const publish = (authorization?: string) => fetch(`${publicUrl}/@icode-teams%2fprefix-bytes`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body })
    const anonymous = await publish(); checkpoint.equal(anonymous.status, 401); await anonymous.arrayBuffer()
    const published = await publish(`Bearer ${token}`); checkpoint.equal(published.status, 201); await published.arrayBuffer()
    const metadata = await fetch(`${publicUrl}/@icode-teams%2fprefix-bytes`); checkpoint.equal(metadata.status, 200)
    const tarball = (await metadata.json() as { versions: Record<string, { dist: { tarball: string } }> }).versions['1.0.0']!.dist.tarball
    checkpoint.equal(tarball, `${publicUrl}/${name}/-/${filename}`)
    const downloaded = await fetch(tarball); checkpoint.equal(downloaded.status, 200)
    checkpoint.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes)
  } finally {
    if (previousPublicUrl === undefined) delete process.env.VERDACCIO_PUBLIC_URL
    else process.env.VERDACCIO_PUBLIC_URL = previousPublicUrl
    for (const server of [proxy, registry]) if (server) { server.closeAllConnections(); await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())) }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('new registry namespace rejects old publishers and components without matching frozen descriptions', { category: 'harness', reason: 'Verifies the actual registry admission middleware with HTTP writes and persistent storage; no shared registry is used.' }, async () => {
  const { resolve } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'verdaccio-format-boundary-'))
  const oidc = await githubOidcFixture()
  let server: Server | undefined
  try {
    server = await runServer({ self_path: join(root, 'config.yaml'), storage: join(root, 'storage'), auth: {}, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_trusted_github_ids: ['990000001', '990000002'], teams_promotion_github_ids: ['990000002'], teams_github_jwks_url: oidc.jwksUrl,
      packages: { '@icode-teams/*': { access: '$all', publish: '$all', unpublish: [] } }, plugins: oidc.plugins,
      middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } }, log: { type: 'stdout', format: 'json', level: 'error' } })
    await new Promise<void>((done, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', done) })
    const origin = `http://127.0.0.1:${(server!.address() as { port: number }).port}`, name = '@icode-teams/component-format-boundary'
    const bytes = Buffer.from('registry storage fixture'), filename = 'component-format-boundary-1.0.0.tgz'
    const send = async (teamsArtifact?: unknown) => {
      const response = await fetch(`${origin}/@icode-teams%2fcomponent-format-boundary`, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, _id: name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name, version: '1.0.0', teamsArtifact,
          dist: { tarball: `${origin}/${name}/-/${filename}` } } }, _attachments: { [filename]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } } }) })
      return { status: response.status, body: await response.text() }
    }
    for (const old of [undefined, { schemaVersion: 1, metadata: { kind: 'installation' }, files: [] }]) {
      const result = await send(old)
      checkpoint.equal(result.status, 400); checkpoint.match(result.body, /format 2/)
    }
    const component = { schemaVersion: 1, releaseFormat: 2, metadata: { kind: 'component', componentId: 'format-boundary', version: '1.0.0',
      publication: { source: { ref: 'main', commit: 'a'.repeat(40) }, metadataSha256: 'b'.repeat(64) } }, files: [] as Array<{ path: string; sha256: string }> }
    let result = await send(component)
    checkpoint.equal(result.status, 400); checkpoint.match(result.body, /release.json/)
    component.files = [{ path: 'release.json', sha256: 'c'.repeat(64) }]
    result = await send(component)
    checkpoint.equal(result.status, 400); checkpoint.match(result.body, /release.json/)
    const absent = await fetch(`${origin}/@icode-teams%2fcomponent-format-boundary`)
    checkpoint.equal(absent.status, 404); await absent.arrayBuffer()
    component.files[0]!.sha256 = 'b'.repeat(64)
    checkpoint.equal((await send(component)).status, 201, 'rejected old writes must not occupy the new format version')

    const protectedName = '@icode-teams/component-client-core', protectedFilename = 'component-client-core-1.0.0.tgz'
    const protectedArtifact = { ...component, metadata: { ...component.metadata, componentId: 'client-core' } }
    const publishProtected = async (identity?: string) => {
      const response = await fetch(`${origin}/@icode-teams%2fcomponent-client-core`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(identity ? { 'x-teams-github-oidc': identity } : {}) },
        body: JSON.stringify({ name: protectedName, _id: protectedName, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: protectedName, version: '1.0.0', teamsArtifact: protectedArtifact,
          dist: { tarball: `${origin}/${protectedName}/-/${protectedFilename}` } } }, _attachments: { [protectedFilename]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } } }) })
      return { status: response.status, body: await response.text() }
    }
    checkpoint.equal((await publishProtected()).status, 403)
    checkpoint.equal((await publishProtected(oidc.token('999999'))).status, 403)
    checkpoint.equal((await publishProtected(oidc.token('990000002'))).status, 201)

    const sdkName = '@icode-teams/plugin-sdk', sdkFilename = 'plugin-sdk-1.0.0.tgz'
    const publishSdk = async (identity?: string) => {
      const response = await fetch(`${origin}/@icode-teams%2fplugin-sdk`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(identity ? { 'x-teams-github-oidc': identity } : {}) },
        body: JSON.stringify({ name: sdkName, _id: sdkName, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: sdkName, version: '1.0.0',
          dist: { tarball: `${origin}/${sdkName}/-/${sdkFilename}` } } }, _attachments: { [sdkFilename]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } } }) })
      return { status: response.status, body: await response.text() }
    }
    checkpoint.equal((await publishSdk()).status, 403)
    checkpoint.equal((await publishSdk(oidc.token('999999'))).status, 403)
    checkpoint.equal((await publishSdk(oidc.token('990000002'))).status, 201)
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>((done, reject) => server!.close(error => error ? reject(error) : done())) }
    await oidc.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('teams_disable_oidc_guard skips OIDC only when explicitly true while retaining htpasswd, format-2 and catalog CAS checks', {
  category: 'harness',
  reason: 'Verifies default OIDC enforcement and explicit teams_disable_oidc_guard behavior against real Verdaccio HTTP middleware and bounded catalog storage.',
}, async () => {
  const defaultFixture = await npmRegistryFixture({} as Flow)
  try {
    const initial = await prepareBoundedCatalog(defaultFixture.config, { changes: [] })
    await submitBoundedCatalog(defaultFixture.config, initial)
    const protectedCommit = await prepareBoundedCatalog(defaultFixture.config, {
      previous: initial,
      changes: [{ path: ['releases', 'client-core', '1.0.0'], value: { componentId: 'client-core', version: '1.0.0', sha256: 'a'.repeat(64) } }],
    })
    if (publicationEnabled) {
      await checkpoint.rejects(submitBoundedCatalog(defaultFixture.config, protectedCommit), /trusted GitHub/)
    } else {
      const oidc = await githubOidcFixture()
      try {
        const config = { ...defaultFixture.config, githubOidcToken: async () => oidc.token() }
        await checkpoint.rejects(submitBoundedCatalog(config, protectedCommit), /403.*shared publication is disabled/)
        await checkpoint.rejects(submitBoundedCatalog(defaultFixture.config, protectedCommit), /403.*shared publication is disabled/)
      } finally {
        await oidc.close()
      }
    }
  } finally {
    await defaultFixture.close()
  }

  const root = await mkdtemp(join(tmpdir(), 'verdaccio-disable-oidc-'))
  let server: Server | undefined
  try {
    server = await runServer({
      self_path: join(root, 'config.yaml'),
      storage: join(root, 'storage'),
      store: { 'teams-local-storage': {} },
      auth: { htpasswd: { file: join(root, 'htpasswd'), max_users: 1 } },
      uplinks: {},
      web: { enable: false },
      server: { keepAliveTimeout: 300 },
      teams_trusted_github_ids: ['990000001'],
      teams_promotion_github_ids: [],
      teams_disable_oidc_guard: true,
      packages: { '@icode-teams/*': { access: '$all', publish: '$authenticated', unpublish: [] } },
      plugins: resolve('engineering/release/registry/plugins'),
      middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } },
      log: { type: 'stdout', format: 'json', level: 'error' },
    })
    await new Promise<void>((done, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', done) })
    const origin = `http://127.0.0.1:${(server!.address() as { port: number }).port}/`

    const contractResp = await fetch(`${origin}-/teams-publication-contract`)
    checkpoint.equal(contractResp.status, 200)
    checkpoint.equal((await contractResp.json() as { catalogDiscovery: string }).catalogDiscovery, 'batches-v1')
    const headResp = await fetch(`${origin}-/teams-publication-head`)
    checkpoint.equal(headResp.status, 200)
    checkpoint.equal((await headResp.json() as { storage: string }).storage, 'batches-v1')

    const reg = await fetch(`${origin}-/user/org.couchdb.user:mirror-sync`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'mirror-sync', password: 'isolated-mirror-password', type: 'user', roles: [] }),
    })
    checkpoint.equal(reg.status, 201)
    const token = ((await reg.json()) as { token: string }).token

    const name = '@icode-teams/component-client-core'
    const filename = 'component-client-core-1.0.0.tgz'
    const bytes = Buffer.from('mirror-protected-fixture')
    const validArtifact = {
      schemaVersion: 1,
      releaseFormat: 2,
      metadata: {
        kind: 'component',
        componentId: 'client-core',
        version: '1.0.0',
        publication: { source: { ref: 'refs/heads/main', commit: 'a'.repeat(40) }, metadataSha256: 'b'.repeat(64) },
      },
      files: [{ path: 'release.json', sha256: 'b'.repeat(64) }],
    }
    const publishBody = (teamsArtifact?: unknown) => JSON.stringify({
      name,
      _id: name,
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name, version: '1.0.0', teamsArtifact, dist: { tarball: `${origin}${name}/-/${filename}` } } },
      _attachments: { [filename]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } },
    })

    const unauth = await fetch(`${origin}@icode-teams%2fcomponent-client-core`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: publishBody(validArtifact),
    })
    checkpoint.equal(unauth.status, 401, 'htpasswd authentication remains enforced')

    const badFormat = await fetch(`${origin}@icode-teams%2fcomponent-client-core`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: publishBody(undefined),
    })
    checkpoint.equal(badFormat.status, 400, 'format-2 package validation remains enforced')

    const okPublish = await fetch(`${origin}@icode-teams%2fcomponent-client-core`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: publishBody(validArtifact),
    })
    checkpoint.equal(okPublish.status, 201, 'protected component publish succeeds without OIDC when explicitly enabled')

    const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
    const telemetry = setupTelemetry({ serviceName: 'verdaccio-disable-oidc-test' })
    try {
      const config = { registry: origin, cache: join(root, 'cache'), token, noProxy: '127.0.0.1', observe: telemetry.observe }
      const first = await prepareBoundedCatalog(config, {
        changes: [{ path: ['releases', 'client-core', '1.0.0'], value: { componentId: 'client-core', version: '1.0.0', sha256: 'a'.repeat(64) } }],
      })
      await submitBoundedCatalog(config, first)

      const second = await prepareBoundedCatalog(config, {
        previous: first,
        changes: [{ path: ['releases', 'client-core', '1.1.0'], value: { componentId: 'client-core', version: '1.1.0', sha256: 'c'.repeat(64) } }],
      })
      await submitBoundedCatalog(config, second)

      const stale = await prepareBoundedCatalog(config, {
        previous: first,
        changes: [{ path: ['releases', 'client-core', '1.2.0'], value: { componentId: 'client-core', version: '1.2.0', sha256: 'd'.repeat(64) } }],
      })
      const staleCas = await fetch(`${origin}-/teams-publication-head`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ expectedHead: first.pointer, commit: stale.pointer }),
      })
      checkpoint.equal(staleCas.status, 409, 'CAS check remains enforced on stale expectedHead')
    } finally {
      await telemetry.shutdown()
    }
  } finally {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((done, reject) => server!.close(error => (error ? reject(error) : done())))
    }
    await rm(root, { recursive: true, force: true })
  }
})
