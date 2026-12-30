// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { containerInput } from '../../../../../engineering/testing/container-input.js'
import { renderBusinessIngress, type BusinessDeploymentSpec } from '../../../../applications/deployment/install/business/spec.js'
import { renderStackCompose } from '../../../../applications/deployment/install/server/install-server.js'


const exec = promisify(execFile)

caseTest('one Compose definition isolates prod and test including artifact catalogs and credentials', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-compose-isolation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const composeTemplate = await readFile('operations/applications/deployment/install/server/compose.yaml', 'utf8')
  const load = async (environment: 'prod' | 'test') => {
    const deploymentRoot = join(root, environment)
    const envFile = join(root, `${environment}.env`)
    const stackEnvironment = (await readFile(`operations/applications/deployment/install/server/server-stack.${environment}.env.example`, 'utf8'))
      .replace(/^ICODE_DEPLOYMENT_ROOT=.*$/m, `ICODE_DEPLOYMENT_ROOT=${deploymentRoot}`)
    await writeFile(envFile, stackEnvironment)
    const values = Object.fromEntries(stackEnvironment.split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(/=(.*)/s).slice(0, 2)))
    const composeFile = join(root, `${environment}.compose.yaml`)
    await writeFile(composeFile, renderStackCompose(composeTemplate, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      chrysSigningKeyFile: values.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE || undefined,
      chrysServiceTokenFile: values.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE || undefined,
    }))
    for (const componentId of ['control-host', 'business-host']) {
      const componentDirectory = join(deploymentRoot, 'components', componentId)
      await mkdir(componentDirectory, { recursive: true })
      await writeFile(join(componentDirectory, 'identity.env'), `ICODE_COMPONENT_VERSION=1.0.0\nICODE_COMPONENT_SHA256=${'e'.repeat(64)}\n`)
    }
    const args = ['compose', '--env-file', envFile, '-f', composeFile, 'config', '--format', 'json']
    return { args, config: JSON.parse((await exec('docker', args)).stdout), values }
  }
  const prod = await load('prod')
  const testConfig = await load('test')
  assert.equal(prod.config.name, 'icode-teams-prod')
  assert.equal(testConfig.config.name, 'icode-teams-test')
  assert.equal(prod.config.services.business.environment.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED, 'true')
  assert.equal(testConfig.config.services.business.environment.ICODE_CHRYS_ARCHIVE_SYNC_ENABLED, 'false')
  assert.equal(prod.config.services.business.ports[0].published, '45840')
  assert.equal(testConfig.config.services.business.ports[0].published, '46840')
  assert.equal(prod.config.services.control.ports[0].host_ip, '127.0.0.1')
  assert.equal(testConfig.config.services.control.ports[0].published, '46830')
  const archive = (config: typeof prod.config) => config.services.business.volumes.find((volume: { target: string }) => volume.target === '/var/lib/icode-chrys/releases')
  assert.equal(archive(prod.config), undefined)
  assert.equal(archive(testConfig.config), undefined)
  const archiveCredential = (entry: typeof prod) => entry.config.services.business.volumes.find((volume: { target: string }) => volume.target === entry.values.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE)
  assert.notEqual(archiveCredential(prod).source, archiveCredential(testConfig).source)
  assert.equal(archiveCredential(prod).read_only, true)
  assert.equal(prod.config.services.business.environment.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE, prod.values.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE)
  assert.equal(testConfig.config.services.business.environment.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE, testConfig.values.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE)
  assert.notEqual(prod.config.services.business.volumes[0].source, testConfig.config.services.business.volumes[0].source)
  const artifacts = (config: typeof prod.config) => config.services.control.volumes.find((volume: { target: string }) => volume.target === '/var/lib/icode-artifacts/sha256')
  assert.notEqual(artifacts(prod.config).source, artifacts(testConfig.config).source)
  assert.notEqual(artifacts(prod.config).read_only, true)
  assert.notEqual(prod.config.services.control.volumes.find((volume: { target: string }) => volume.target === '/var/lib/icode-teams/releases').source,
    testConfig.config.services.control.volumes.find((volume: { target: string }) => volume.target === '/var/lib/icode-teams/releases').source)
  assert.equal(prod.config.services.control.environment.ICODE_BUSINESS_CALL_TOKEN, undefined)
  const controlCatalogCredential = (config: typeof prod.config) => config.services.control.volumes.find((volume: { target: string }) => volume.target === '/run/secrets/npm-publish-token')
  assert.notEqual(controlCatalogCredential(prod.config).source, controlCatalogCredential(testConfig.config).source)
  assert.equal(controlCatalogCredential(prod.config).read_only, true)
  assert.equal(controlCatalogCredential(testConfig.config).read_only, true)
  assert.equal(testConfig.config.services.control.environment.ICODE_NPM_TOKEN_FILE, '/run/secrets/npm-publish-token')
  assert.equal(testConfig.config.services.business.environment.ICODE_NPM_TOKEN_FILE, undefined)
  assert.equal(testConfig.config.services.control.environment.ICODE_ARTIFACT_ARCHIVE_SERVICE_TOKEN_FILE, undefined)
  assert.equal(archiveCredential(testConfig).read_only, true)
  assert.notEqual(prod.config.services.control.environment.ICODE_ARTIFACT_ARCHIVE_ORIGIN, testConfig.config.services.control.environment.ICODE_ARTIFACT_ARCHIVE_ORIGIN)
  await assert.rejects(exec('docker', prod.args, { env: { ...process.env, ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: '' } }), /ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE/)
})

caseTest('production Nginx routes business independently of Control without exposing Service management', { category: 'harness', reason: 'Validates test, architecture or delivery tooling and its enforcement contracts.' }, async () => {
  const nginxInput = containerInput('nginx:stable-alpine')
  const root = await mkdtemp(join(tmpdir(), 'icode-ingress-'))
  await chmod(root, 0o755)
  const name = `icode-ingress-${randomUUID()}`
  const calls: Array<{ path: string; authorization?: string; trace?: string }> = []
  const controlCalls: string[] = []
  const service = createServer(async (req, res) => {
    for await (const _ of req) { }
    calls.push({ path: req.url!, authorization: req.headers.authorization, trace: req.headers.traceparent as string | undefined })
    res.writeHead(200).end('service')
  })
  const control = createServer((req, res) => { controlCalls.push(req.url!); res.writeHead(404).end('control') })
  let started = false
  try {
    await Promise.all([service, control].map(server => new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve))))
    const port = (server: typeof service) => (server.address() as { port: number }).port
    const template = await readFile('operations/applications/deployment/install/server/nginx.conf', 'utf8')
    const artifactKey = 'a'.repeat(43), chrysKey = 'b'.repeat(43)
    assert.match(template, /\$\{uri\}__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__"/)
    assert.match(template, /\$\{uri\}__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__"/)
    const config = template
      .replaceAll(/\/etc\/letsencrypt\/live\/[^/]+\/fullchain\.pem/g, '/fixtures/teams.crt')
      .replaceAll(/\/etc\/letsencrypt\/live\/[^/]+\/privkey\.pem/g, '/fixtures/teams.key')
      .replaceAll(/127\.0\.0\.1:(?:45840|46840)/g, `host.docker.internal:${port(service)}`)
      .replaceAll(/127\.0\.0\.1:(?:45830|46830)/g, `host.docker.internal:${port(control)}`)
      .replace('/var/lib/icode-chrys/releases', '/fixtures/releases')
      .replace('/var/lib/icode-artifacts/sha256', '/fixtures/artifacts')
      .replace('/var/lib/icode-artifacts/install', '/fixtures/install')
      .replace('__ICODE_ARTIFACT_ARCHIVE_SIGNING_KEY__', artifactKey)
      .replace('__ICODE_CHRYS_ARCHIVE_SIGNING_KEY__', chrysKey)
    const businessSpec = { instance: 'rendered-ingress', ingress: { site: 'rendered-ingress', hostname: 'test.example.com', port: 18090,
      certificate: '/fixtures/teams.crt', certificateKey: '/fixtures/teams.key' } } as BusinessDeploymentSpec
    const rendered = renderBusinessIngress(businessSpec, { ICODE_CONTROL_BIND_PORT: '46830', ICODE_BUSINESS_BIND_PORT: '46840' }, artifactKey)
      .replaceAll(/127\.0\.0\.1:(?:45840|46840)/g, `host.docker.internal:${port(service)}`)
      .replaceAll(/127\.0\.0\.1:(?:45830|46830)/g, `host.docker.internal:${port(control)}`)
    await writeFile(join(root, 'default.conf'), `${config}\n${rendered}`)
    await mkdir(join(root, 'releases', '1.2.3'), { recursive: true })
    await writeFile(join(root, 'releases', '1.2.3', 'chrys-linux-x86_64-v1.2.3-pip.tar.gz'), 'archive-bytes')
    const componentBytes = 'component-bytes'
    const componentDigest = createHash('sha256').update(componentBytes).digest('hex')
    await mkdir(join(root, 'artifacts'), { recursive: true })
    await writeFile(join(root, 'artifacts', componentDigest), componentBytes)
    await mkdir(join(root, 'install'), { recursive: true })
    await writeFile(join(root, 'install', 'install.sh'), '#!/bin/sh\necho install')
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(root, 'teams.key'), '-out', join(root, 'teams.crt'), '-days', '1', '-subj', '/CN=localhost'])
    await exec('docker', ['run', '--detach', '--name', name, '--add-host=host.docker.internal:host-gateway', '-p', '127.0.0.1::18087', '-p', '127.0.0.1::18088', '-p', '127.0.0.1::18089', '-p', '127.0.0.1::18090', '-v', `${root}:/fixtures:ro`, '-v', `${root}/default.conf:/etc/nginx/conf.d/default.conf:ro`, nginxInput.image])
    started = true
    const inspection = JSON.parse((await exec('docker', ['inspect', name])).stdout)[0]
    const mapped = (containerPort: number) => {
      const binding = inspection.NetworkSettings.Ports[`${containerPort}/tcp`][0]
      return `${binding.HostIp}:${binding.HostPort}`
    }
    const apiOrigin = `https://${mapped(18087)}`
    const archiveOrigin = `https://${mapped(18089)}`
    const testOrigin = `https://${mapped(18088)}`
    const renderedOrigin = `https://${mapped(18090)}`
    const probe = (origin: string, method: string, path: string, authorization?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${origin}${path}`, { method, rejectUnauthorized: false, headers: authorization ? { authorization } : {} }, res => {
        let content = ''
        res.on('data', chunk => { content += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body: content }))
      })
      req.setTimeout(5_000, () => req.destroy(new Error('test ingress timeout')))
      req.on('error', reject)
      req.end()
    })
    const call = (path: string, body = '{}') => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${apiOrigin}${path}`, { method: 'POST', rejectUnauthorized: false,
        headers: { authorization: 'Bearer test-business-user', traceparent: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01', 'content-type': 'application/json' } }, res => {
        let content = ''
        res.on('data', chunk => { content += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body: content }))
      })
      req.setTimeout(5_000, () => req.destroy(new Error('test ingress timeout')))
      req.on('error', reject)
      req.end(body)
    })
    const deadline = Date.now() + 10_000
    while (true) {
      try { await call('/health'); break } catch (error) {
        if (Date.now() >= deadline) throw new Error(`${String(error)}\n${(await exec('docker', ['logs', name])).stderr}`)
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    }
    assert.equal((await call('/business/account-access-server/call')).body, 'service')
    assert.deepEqual(calls[0], { path: '/business/account-access-server/call', authorization: 'Bearer test-business-user', trace: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01' })
    for (const path of ['/components/apply', '/diagnostics/migration', '/components/account-access-server/call']) assert.equal((await call(path)).body, 'control')
    assert.equal(calls.length, 1, 'Service management paths must never reach Service through public ingress')
    assert.equal((await call('/business/account-access-server/call', 'x'.repeat(65_537))).status, 413)
    assert.equal(calls.length, 1, 'oversized body is rejected before Service')
    for (const [origin, label] of [[apiOrigin, 'prod ingress'], [testOrigin, 'test ingress'], [renderedOrigin, 'rendered YAML ingress']] as Array<[string, string]>) {
      for (const method of ['GET', 'HEAD']) {
        for (const authorization of [undefined, 'Bearer [REDACTED]']) {
          const rejected = await probe(origin, method, '/metrics', authorization)
          assert.equal(rejected.status, 404, `${label} must reject ${method} /metrics`)
          assert.equal(rejected.body.includes('icode_'), false, `${label} must not expose Prometheus series`)
        }
      }
      assert.equal((await probe(origin, 'GET', '/metrics/')).status, 404, `${label} must reject nested metrics paths`)
      assert.equal((await probe(origin, 'GET', '/metrics/extra')).status, 404, `${label} must reject nested metrics paths`)
    }
    assert.equal(controlCalls.includes('/metrics'), false, 'public metric probes never reach Control')
    assert.equal((await probe(renderedOrigin, 'GET', '/health')).body, 'control')
    assert.equal((await probe(renderedOrigin, 'GET', '/business/account-access-server/call')).body, 'service')
    await new Promise<void>((resolve, reject) => control.close(error => error ? reject(error) : resolve()))
    assert.equal((await call('/business/account-access-server/call')).body, 'service')
    assert.equal((await call('/health')).status, 502)

    const path = '/releases/1.2.3/chrys-linux-x86_64-v1.2.3-pip.tar.gz'
    const signed = (expires: number, target = path, key = chrysKey) => createHash('md5').update(`${expires}${target}${key}`).digest('base64url')
    const get = (target: string, headers?: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${archiveOrigin}${target}`, { method: 'GET', rejectUnauthorized: false, headers }, res => {
        let body = ''; res.on('data', chunk => { body += chunk }); res.on('end', () => resolve({ status: res.statusCode!, body }))
      })
      req.on('error', reject); req.end()
    })
    const expires = Math.floor(Date.now() / 1000) + 300
    assert.deepEqual(await get(`${path}?expires=${expires}&md5=${signed(expires)}`), { status: 200, body: 'archive-bytes' })
    assert.equal((await get(`${path}?expires=${expires}&md5=${signed(expires, `${path}.tampered`)}`)).status, 403)
    assert.equal((await get(`${path}?expires=1&md5=${signed(1)}`)).status, 410)
    assert.equal((await get(`${path}?expires=${expires}&md5=${signed(expires)}`, { range: 'bytes=0-6' })).status, 206)
    const componentPath = `/artifacts/sha256/${componentDigest}`
    assert.deepEqual(await get(`${componentPath}?expires=${expires}&md5=${signed(expires, componentPath, artifactKey)}`), { status: 200, body: componentBytes })
    assert.equal((await get(`${componentPath}?expires=${expires}&md5=${signed(expires, componentPath, chrysKey)}`)).status, 403, 'the archive key must not verify artifact routes')
    assert.equal((await get(`${path}?expires=${expires}&md5=${signed(expires, path, artifactKey)}`)).status, 403, 'the artifact key must not verify release routes')
    assert.equal((await get(`${componentPath}?expires=${expires}&md5=invalid`)).status, 403)
    assert.deepEqual(await get('/install/install.sh'), { status: 200, body: '#!/bin/sh\necho install' })
    assert.equal((await get('/install/unknown.sh')).status, 404)
    assert.equal((await get('/')).status, 404)
  } finally {
    if (started) await exec('docker', ['rm', '--force', name])
    await Promise.all([service, control].filter(server => server.listening).map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})
