// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { prepareClientReinstallCopy } from '../../../../client/application/src/reinstall-state.js'
import { localOperation } from '../../../../../operations/tests/support/applications/deployment/local-operation-flow.js'
import { flowTest, caseTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'

import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { copyInstallState, downloadInstallPlan, readInstallPlan, resolveReinstallPlan } from '../../../../client/installation/src/client-install.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

caseTest('install plan validation rejects cross-environment plans, Node version mismatch and modified content', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-plan-'))
  try {
    const descriptor = { url: 'http://127.0.0.1:1/artifact', size: 1, sha256: 'a'.repeat(64) }
    const content = {
      schemaVersion: 2, catalogRevision: 'a'.repeat(64), environment: 'test', platform: `${process.platform}-${process.arch}`, version: '1.0.0',
      artifacts: [...clientPlatformIds, 'chrys-engine'].map(componentId => ({
        componentId, version: '1.0.0', type: componentId === 'chrys-engine' ? 'runtime' : 'platform', dependencies: [], ...descriptor,
      })),
      transport: { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.tar.gz', version: process.versions.node, ...descriptor } },
    }
    const file = join(root, 'plan.json')
    const save = async () => writeFile(file, JSON.stringify({ ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }))
    await save()
    checkpoint.equal((await readInstallPlan(file, 'test')).environment, 'test')
    await checkpoint.rejects(readInstallPlan(file, 'prod'), /environment mismatch/)
    await checkpoint.rejects(readInstallPlan(file, ''), /environment mismatch/)
    content.environment = 'prod'
    content.version = '1.1.0-test.1'
    for (const artifact of content.artifacts) artifact.version = content.version
    await save()
    checkpoint.equal((await readInstallPlan(file, 'prod')).artifacts[0]!.version, content.version)
    await checkpoint.rejects(readInstallPlan(file, 'test'), /environment mismatch/)
    content.environment = 'test'
    content.transport.node.version = '0.0.1'
    await save()
    await checkpoint.rejects(readInstallPlan(file, 'test'), /Node runtime version mismatch/)
    content.transport.node.version = process.versions.node
    content.platform = process.platform === 'win32' ? 'linux-x64' : 'win32-x64'
    await save()
    await checkpoint.rejects(readInstallPlan(file, 'test'), /invalid or changed client install plan/)
    content.platform = `${process.platform}-${process.arch}`
    await save()
    const changed = JSON.parse(await readFile(file, 'utf8'))
    changed.environment = 'prod'
    await writeFile(file, JSON.stringify(changed))
    await checkpoint.rejects(readInstallPlan(file, 'prod'), /invalid or changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('reinstall planning request preserves installed Native UI requirements for unpublished plugins', { category: 'unit', reason: 'Exercises the saved-inventory to Control request boundary with an isolated HTTP planning endpoint.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-reinstall-ui-request-'))
  const previousProfile = process.env.ICODE_PROFILE
  process.env.ICODE_PROFILE = 'test'
  const descriptor = { url: 'http://127.0.0.1:1/artifact', size: 1, sha256: 'a'.repeat(64) }
  const transport = { app: { fileName: 'app.zip', ...descriptor }, node: { fileName: 'runtime.tar.gz', version: process.versions.node, ...descriptor } }
  const content = { schemaVersion: 2, catalogRevision: 'b'.repeat(64), environment: 'test', platform: `${process.platform}-${process.arch}`, version: '1.0.0', bootstrapOnly: true, artifacts: [], transport }
  let selection = { candidateId: 'c'.repeat(64), combinationId: 'd'.repeat(64) }
  const frozen = { ...content, release: { ...selection } }
  let received: { components: Array<{ componentId: string; hostApi?: string; uiApi?: string }>; inventorySha256: string } | undefined
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    received = JSON.parse(Buffer.concat(chunks).toString())
    const result = { schemaVersion: 2, catalogRevision: content.catalogRevision, environment: 'test', platform: content.platform, version: '1.0.0', transport, release: selection,
      reinstallBaseline: received!.inventorySha256, artifacts: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0', type: 'platform', dependencies: [], ...descriptor,
        hostApi: 'component-v1', publisher: 'icode-teams-official', ...(['client-core', 'client-ui', 'client-installer'].includes(componentId) ? { supportedUiApis: ['4', '5'] } : {}) })) }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ ...result, planId: sha256(Buffer.from(JSON.stringify(result))) }))
  })
  try {
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'state', 'native-inventory.json'), JSON.stringify([{ enabled: true, current: { manifest: { id: 'local-ui', version: '9.0.0', hostApi: '5', uiApi: '5', dependencies: [] } } }]))
    await writeFile(join(root, 'state', 'platform-components.json'), JSON.stringify({ schema: 1, components: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0', sha256: descriptor.sha256 })) }))
    const file = join(root, 'plan.json')
    const originalBytes = JSON.stringify({ ...frozen, planId: sha256(Buffer.from(JSON.stringify(frozen))) })
    await writeFile(file, originalBytes)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    for (selection of [{ ...frozen.release, candidateId: 'e'.repeat(64) }, { ...frozen.release, combinationId: 'f'.repeat(64) }]) {
      await checkpoint.rejects(resolveReinstallPlan(file, root, endpoint, prepareClientReinstallCopy), /changed frozen release binding/)
      checkpoint.equal(await readFile(file, 'utf8'), originalBytes, 'changed selection cannot replace the frozen plan')
    }
    selection = { ...frozen.release }
    await resolveReinstallPlan(file, root, endpoint, prepareClientReinstallCopy)
    checkpoint.deepEqual((await readInstallPlan(file, 'test')).release, frozen.release)
    checkpoint.deepEqual(received!.components.find(item => item.componentId === 'local-ui'), { componentId: 'local-ui', version: '9.0.0', enabled: true, hostApi: '5', uiApi: '5', dependencies: [] })
  } finally {
    await closeTestServer(server)
    if (previousProfile === undefined) delete process.env.ICODE_PROFILE; else process.env.ICODE_PROFILE = previousProfile
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('plan downloads verify streamed bytes, clean the entire failed attempt and never reuse an existing directory', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-download-failures-'))
  const good = Buffer.from('first verified component'), second = Buffer.from('second component')
  const requests: string[] = []
  let mode = 'success'
  const server = createServer((request, response) => {
    requests.push(request.url!)
    if (request.url === '/good') {
      response.write(good.subarray(0, 5))
      return setImmediate(() => response.end(good.subarray(5)))
    }
    if (mode === 'http') return response.writeHead(503).end('unavailable')
    if (mode === 'redirect') return response.writeHead(302, { location: '/good' }).end()
    if (mode === 'disconnect') {
      response.writeHead(200, { 'content-length': second.length })
      response.write(second.subarray(0, 2))
      return setImmediate(() => response.destroy())
    }
    response.end(mode === 'corrupt' ? Buffer.alloc(second.length) : mode === 'short' ? second.subarray(1) : mode === 'large' ? Buffer.concat([second, Buffer.from('extra')]) : second)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const first = { componentId: 'first', version: '1.0.0', type: 'feature' as const, publisher: 'icode-teams-official', hostApi: '5', dependencies: [], url: `${origin}/good`, size: good.length, sha256: sha256(good) }
  const next = { ...first, componentId: 'second', url: `${origin}/second`, size: second.length, sha256: sha256(second) }
  const plan: Parameters<typeof downloadInstallPlan>[0] = {
    schemaVersion: 2, catalogRevision: 'a'.repeat(64), planId: 'a'.repeat(64), environment: 'test', platform: 'linux-x64', version: '1.0.0', artifacts: [first, next],
    transport: { app: { ...first, fileName: 'app.zip' }, node: { ...first, fileName: 'runtime.tar.gz', version: process.versions.node } },
  }
  const directory = join(root, 'downloads')
  try {
    await localOperation(flow, root, 'client.installation.download', 'ok', async (assert: Assertions) => {
    await downloadInstallPlan(plan, directory)
    assert.deepEqual((await readdir(directory)).sort(), [first.sha256, next.sha256].sort())
    assert.deepEqual(await readFile(join(directory, first.sha256)), good)
    assert.deepEqual(await readFile(join(directory, next.sha256)), second)
    }, { artifacts: 2, blobs: 2 }, 'client.installation.download.verified')
    requests.length = 0
    await localOperation(flow, root, 'client.installation.download', 'error', async (assert: Assertions) => {
    await assert.rejects(downloadInstallPlan(plan, directory), { code: 'EEXIST' })
    assert.equal(requests.length, 0)
    assert.deepEqual(await readFile(join(directory, first.sha256)), good, 'preexisting downloads are not owned by this attempt')
    }, { owned: false }, 'client.installation.download.directory')
    await rm(directory, { recursive: true })
    for (mode of ['http', 'redirect', 'disconnect', 'corrupt', 'short', 'large']) {
      requests.length = 0
      await localOperation(flow, root, 'client.installation.download', 'error', async (assert: Assertions) => {
      await assert.rejects(downloadInstallPlan(plan, directory))
      await assert.rejects(readdir(directory), { code: 'ENOENT' })
      assert.deepEqual(requests, ['/good', '/second'], `${mode}: no retry or alternative URL request`)
      }, { removed: true }, 'client.installation.download.cleaned')
    }
    mode = 'success'
    requests.length = 0
    await localOperation(flow, root, 'client.installation.download', 'ok', async (assert: Assertions) => {
    await downloadInstallPlan({ ...plan, artifacts: [first, { ...first, componentId: 'same-content' }] }, directory)
    assert.deepEqual(requests, ['/good'], 'identical digests share a single verified blob')
    }, { artifacts: 2, blobs: 1 }, 'client.installation.download.verified')
    await rm(directory, { recursive: true })
    await localOperation(flow, root, 'client.installation.download', 'error', async (assert: Assertions) => {
    await assert.rejects(downloadInstallPlan({ ...plan, artifacts: [first, { ...first, componentId: 'bad-size', size: first.size + 1 }] }, directory), /inconsistent install artifact size/)
    await assert.rejects(readdir(directory), { code: 'ENOENT' })
    }, { removed: true }, 'client.installation.download.cleaned')
  } finally {
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('candidate data copies preserve originals, reject invalid Chrys roots and confine linked data to the installation', { category: 'business',  skip: process.platform === 'win32' && 'symlink fixture requires POSIX links' }, async flow => {
  const workspace = await mkdtemp(join(tmpdir(), 'icode-copy-boundary-'))
  const root = join(workspace, 'live'), candidate = join(workspace, 'candidate'), outside = join(workspace, 'outside')
  const reset = async () => { await rm(candidate, { recursive: true, force: true }); await mkdir(candidate) }
  try {
    await mkdir(join(root, 'state'), { recursive: true })
    await writeFile(join(root, 'state', 'identity'), 'device identity')
    await writeFile(join(root, 'state', 'host-deployment.json'), JSON.stringify({ schema: 1, phase: 'failed' }))
    await mkdir(outside)
    await writeFile(join(outside, 'user-data'), 'external original')
    await reset()
    await localOperation(flow, candidate, 'client.installation.copy', 'ok', async (assert: Assertions) => {
    await copyInstallState(root, candidate, prepareClientReinstallCopy)
    assert.equal(await readFile(join(candidate, 'state', 'identity'), 'utf8'), 'device identity')
    await assert.rejects(readFile(join(candidate, 'state', 'host-deployment.json')), { code: 'ENOENT' })
    }, { independent: true }, 'client.installation.copy.preserved')
    await writeFile(join(root, 'chrys'), 'legacy Chrys marker')
    await reset()
    await localOperation(flow, candidate, 'client.installation.copy', 'ok', async (assert: Assertions) => {
      await copyInstallState(root, candidate, prepareClientReinstallCopy)
      assert.equal(await readFile(join(root, 'chrys'), 'utf8'), 'legacy Chrys marker')
    }, { independent: true }, 'client.installation.copy.preserved')
    await rm(join(root, 'chrys'))
    await symlink(outside, join(root, 'state', 'external'))
    await reset()
    await localOperation(flow, candidate, 'client.installation.copy', 'error', async (assert: Assertions) => {
    await assert.rejects(copyInstallState(root, candidate, prepareClientReinstallCopy), /link escapes installation root/)
    assert.equal(await readFile(join(outside, 'user-data'), 'utf8'), 'external original')
    })
    await rm(join(root, 'state', 'external'))
    await mkdir(join(root, 'chrys'))
    await writeFile(join(root, 'chrys', 'user-data'), 'managed original')
    await symlink('../chrys/user-data', join(root, 'state', 'internal'))
    await reset()
    await localOperation(flow, candidate, 'client.installation.copy', 'ok', async (assert: Assertions) => {
    await copyInstallState(root, candidate, prepareClientReinstallCopy)
    await writeFile(join(candidate, 'state', 'internal'), 'candidate update')
    assert.equal(await readFile(join(root, 'chrys', 'user-data'), 'utf8'), 'managed original', 'candidate writes cannot follow links back into live state')
    assert.equal(await readFile(join(root, 'state', 'identity'), 'utf8'), 'device identity')
    }, { independent: true }, 'client.installation.copy.preserved')
    await localOperation(flow, candidate, 'client.installation.copy', 'error', async (assert: Assertions) => {
      await assert.rejects(copyInstallState(root, candidate, prepareClientReinstallCopy), /already exists/)
    })
    await reset()
    await localOperation(flow, candidate, 'client.installation.copy', 'error', async (assert: Assertions) => {
      await assert.rejects(copyInstallState(root, candidate, async () => ['../outside']), /invalid installation state copy exclusion/)
      assert.equal(await readFile(join(root, 'state', 'identity'), 'utf8'), 'device identity')
    })
    await writeFile(join(root, 'state', 'host-deployment.json'), JSON.stringify({ schema: 1, phase: 'switching' }))
    await reset()
    await localOperation(flow, candidate, 'client.installation.copy', 'ok', async (assert: Assertions) => {
      await copyInstallState(root, candidate, prepareClientReinstallCopy)
      assert.equal(JSON.parse(await readFile(join(root, 'state/host-deployment.json'), 'utf8')).phase, 'switching')
      await assert.rejects(readFile(join(candidate, 'state/host-deployment.json')), { code: 'ENOENT' })
    }, { independent: true }, 'client.installation.copy.preserved')
  } finally { await rm(workspace, { recursive: true, force: true }) }
})
