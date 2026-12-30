// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const { json } = require('express')
const { createPublicKey, verify, createHash } = require('node:crypto')
const { gunzipSync } = require('node:zlib')
const { Parser } = require('tar')
const { hydrateCatalogRecords, checkedCatalogRecordIndex } = require('./catalog-records.cjs')
const { checkedPublicationTestExecutor } = require('./publication-test-executor.cjs')
const { assertCurrentMainCandidateContract } = require('./current-main-candidate.cjs')
const catalogName = '@icode-teams/installation-publication-catalog-v2'
const githubIssuer = 'https://token.actions.githubusercontent.com'
const githubAudience = 'icode-teams-publication'
const { publicationEnabled, publicationRepository: githubRepository, publicationRepositoryId: githubRepositoryId,
  publicationSubjectPrefix: githubSubjectPrefix } = require('./publication-identity.cjs')
const githubWorkflowRef = `${githubRepository}/.github/workflows/publish-release.yml@refs/heads/main`
const githubSubject = `${githubSubjectPrefix}:ref:refs/heads/main`
const platformComponents = new Set(['client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-cli', 'client-installer', 'control-cli', 'control-host', 'business-host'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const slot = version => typeof version === 'string' && /^0\.0\.[1-9]\d*$/.test(version) && Number.isSafeInteger(Number(version.slice(4))) ? Number(version.slice(4)) : undefined
const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const canonicalBase64 = value => {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const last = base64Alphabet.indexOf(value[value.length - padding - 1])
  return !padding || last >= 0 && (last & (padding === 2 ? 15 : 3)) === 0
}
const base64url = value => typeof value === 'string' && value.length > 0 && /^[A-Za-z0-9_-]+$/.test(value)
const jsonPart = value => {
  if (!base64url(value)) throw new Error('invalid GitHub OIDC token encoding')
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error('non-canonical GitHub OIDC token encoding')
  return JSON.parse(bytes.toString('utf8'))
}
const tarFile = (archive, wanted, allowedPaths) => {
  try {
    const paths = new Set(), chunks = []
    let found = false
    let capturing = false
    const parser = new Parser({ strict: true })
    parser.push(gunzipSync(archive, { maxOutputLength: 16 * 1024 * 1024 }))
    parser.end()
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.type === 'entry') {
        const entry = event.entry
        const path = entry.type === 'Directory' ? entry.path.replace(/\/$/, '') : entry.path
        if (!['File', 'Directory'].includes(entry.type) || path.includes('\\')
          || path.split('/').some(part => !part || part === '.' || part === '..')
          || path !== 'package' && !path.startsWith('package/') || paths.has(path) || allowedPaths && !allowedPaths.includes(path)) {
          return Promise.reject(new Error('npm catalog tar requires unique canonical package paths and regular files'))
        }
        paths.add(path)
        if (path === wanted && entry.type === 'File') {
          found = true
          capturing = true
        } else {
          capturing = false
          entry.ignore = true
        }
      } else if (event.type === 'body' && capturing) {
        chunks.push(Buffer.from(event.data))
      } else if (event.type === 'entryEnd') {
        capturing = false
      }
    }
    return found ? Promise.resolve(Buffer.concat(chunks)) : Promise.reject(new Error(`npm catalog tar is missing ${wanted}`))
  } catch (error) {
    return Promise.reject(error)
  }
}
const catalogPayload = async archive => {
  const payload = JSON.parse((await tarFile(archive, 'package/payload/catalog.json')).toString('utf8'))
  if (!record(payload) || ![2, 3].includes(payload.schemaVersion) || !record(payload.catalog) || payload.catalog.schemaVersion !== 2 || !record(payload.catalog.releases)
    || !record(payload.catalog.platform) || !record(payload.catalog.bootstrap) || !record(payload.catalog.combinations)) throw new Error('invalid publication catalog payload')
  if (payload.schemaVersion === 3) {
    checkedCatalogRecordIndex(payload)
    const revision = createHash('sha256').update(JSON.stringify({ ...payload, catalog: { ...payload.catalog, revision: '' } })).digest('hex')
    if (revision !== payload.catalog.revision) throw new Error('catalog index revision differs')
  }
  return payload
}
const streamBytes = (stream, maximum = 16 * 1024 * 1024) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0
  stream.on('data', chunk => {
    size += chunk.length
    if (size > maximum) { stream.destroy(); reject(new Error('stored npm catalog exceeds size limit')); return }
    chunks.push(chunk)
  })
  stream.once('error', reject)
  stream.once('end', () => resolve(Buffer.concat(chunks)))
})
const protectedCatalogChange = (before, after) => {
  for (const id of platformComponents) for (const version of Object.keys(after.releases[id] || {})) {
    if (!Object.hasOwn(before.releases[id] || {}, version)) return true
  }
  if (Object.keys(after.releases['server-runtime'] || {}).some(version => !Object.hasOwn(before.releases['server-runtime'] || {}, version))) return true
  if (Object.keys(after.releases['server-deployment'] || {}).some(version => !Object.hasOwn(before.releases['server-deployment'] || {}, version))) return true
  if (Object.keys(after.releases['server-install'] || {}).some(version => !Object.hasOwn(before.releases['server-install'] || {}, version))) return true
  for (const key of ['platform', 'bootstrap']) if (Object.keys(after[key]).some(version => !Object.hasOwn(before[key], version))) return true
  return Object.entries(after.combinations).some(([id, combination]) => !Object.hasOwn(before.combinations, id) && combination?.projectDefault === true)
}

exports.default = class TeamsPublishGuard {
  constructor(_options, { config }) {
    this.config = config
  }

  register_middlewares(app, auth, storage) {
    const config = this.config
    if (Object.hasOwn(config, 'teams_publication_test_executor')) throw new Error('obsolete TEST executor binding; configure teams_publication_environment')
    const publicationEnvironment = Object.hasOwn(config, 'teams_publication_environment') ? config.teams_publication_environment : 'main'
    if (!['main', 'test'].includes(publicationEnvironment)) throw new Error('invalid publication environment')
    if (Object.hasOwn(config, 'teams_disable_oidc_guard') && typeof config.teams_disable_oidc_guard !== 'boolean') {
      throw new Error('invalid teams_disable_oidc_guard; must be a boolean')
    }
    const disableOidcGuard = config.teams_disable_oidc_guard === true
    const testPublication = publicationEnvironment === 'test'
    this.parseCatalog = json({ strict: false, limit: config.max_body_size || '10mb' })
    this.parsePlugin = json({ strict: false, limit: config.max_body_size || '512mb' })
    this.pluginMarketControl = config.teams_control_url
    const trustedGithubIds = testPublication && config.teams_trusted_github_ids === undefined ? [] : config.teams_trusted_github_ids
    if (!Array.isArray(trustedGithubIds) || !testPublication && !trustedGithubIds.length
      || trustedGithubIds.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
      || new Set(trustedGithubIds).size !== trustedGithubIds.length) throw new Error('trusted GitHub IDs must be unique numeric strings (nonempty outside TEST)')
    const promotionIds = config.teams_promotion_github_ids
    if (!Array.isArray(promotionIds) || promotionIds.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) || new Set(promotionIds).size !== promotionIds.length) throw new Error('promotion GitHub IDs must be explicit unique numeric strings (empty disables promotion)')
    if (testPublication && promotionIds.length) throw new Error('TEST publication registry must disable production promotion')
    this.promotionGithubIds = new Set(promotionIds)
    this.trustedGithubIds = new Set(trustedGithubIds)
    this.githubJwksUrl = config.teams_github_jwks_url || `${githubIssuer}/.well-known/jwks`
    const jwks = new URL(this.githubJwksUrl)
    if ((jwks.protocol !== 'https:' && !(jwks.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(jwks.hostname)))
      || jwks.username || jwks.password || jwks.hash) throw new Error('invalid GitHub OIDC JWKS URL')
    this.githubKeys = undefined
    if (this.pluginMarketControl) {
      const address = new URL(this.pluginMarketControl)
      if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password || address.search || address.hash) throw new Error('invalid plugin market Control URL')
    }
    const boundedStorage = storage.localStorage.storagePlugin.boundedPackageIndex === 'names-v1'
    if (config.store?.['teams-local-storage'] && !boundedStorage) throw new Error('required bounded package storage failed to initialize')
    const active = new Map()
    const catalogStorage = storage.localStorage.storagePlugin.getPackageStorage(catalogName)
    if (!catalogStorage || typeof catalogStorage.readPackage !== 'function') throw new Error('catalog guard requires readable local package storage')
    const readCatalog = callback => catalogStorage.readPackage(catalogName, (error, metadata) => {
      if (error) return error.code === 'ENOENT' ? callback(null, undefined) : callback(error)
      if (!record(metadata) || !record(metadata.versions) || !record(metadata['dist-tags'])) {
        return callback(Object.assign(new Error('stored catalog metadata is invalid'), { status: 500 }))
      }
      const allocated = Object.keys(metadata.versions), head = metadata['dist-tags']['teams-current']
      if (allocated.some(value => slot(value) === undefined) ||
          (head !== undefined && (slot(head) === undefined || !Object.hasOwn(metadata.versions, head)))) {
        return callback(Object.assign(new Error('stored catalog commit metadata is invalid'), { status: 500 }))
      }
      const tarball = head === undefined ? undefined : metadata.versions[head]?.dist?.tarball
      if (head !== undefined && (typeof tarball !== 'string' || !/^https?:\/\//.test(tarball))) return callback(Object.assign(new Error('stored catalog tarball identity is invalid'), { status: 500 }))
      const filename = tarball && decodeURIComponent(new URL(tarball).pathname.split('/').pop())
      if (filename && !/^[A-Za-z0-9._-]+\.tgz$/.test(filename)) return callback(Object.assign(new Error('stored catalog tarball filename is invalid'), { status: 500 }))
      callback(null, { allocated, head, filename })
    })
    const resolveCatalog = async (payload, registry) => payload.schemaVersion === 3 ? hydrateCatalogRecords(payload, async (id, reference) => {
      if (!record(reference) || reference.name !== `@icode-teams/installation-catalog-record-${id}` || reference.version !== '1.0.0') throw new Error('invalid catalog archive reference')
      const owner = storage.localStorage.storagePlugin.getPackageStorage(reference.name)
      const metadata = await new Promise((resolve, reject) => owner.readPackage(reference.name, (error, value) => error ? reject(error) : resolve(value)))
      const dist = metadata?.versions?.['1.0.0']?.dist
      if (!dist || dist.integrity !== reference.integrity || !/^https?:\/\//.test(dist.tarball) || new URL(reference.registry).href !== registry
        || decodeURIComponent(new URL(reference.tarball).pathname.split('/').pop()) !== decodeURIComponent(new URL(dist.tarball).pathname.split('/').pop())
        || reference.releaseFormat !== 2 || !new URL(reference.tarball).href.startsWith(registry)) throw new Error('stored catalog archive identity differs')
      const filename = decodeURIComponent(new URL(dist.tarball).pathname.split('/').pop())
      if (!/^[A-Za-z0-9._-]+\.tgz$/.test(filename)) throw new Error('invalid catalog archive filename')
      const archive = await streamBytes(owner.readTarball(filename))
      if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== reference.integrity) throw new Error('stored catalog archive integrity differs')
      const paths = ['package', 'package/package.json', 'package/payload', 'package/payload/records.json']
      const manifest = JSON.parse((await tarFile(archive, 'package/package.json', paths)).toString('utf8'))
      const body = await tarFile(archive, 'package/payload/records.json', paths)
      const expectedMetadata = { kind: 'installation', componentId: `catalog-record-${id}`, version: '1.0.0', platform: 'universal', filename: 'records.json' }
      if (manifest.name !== reference.name || manifest.version !== reference.version || manifest.teamsArtifact?.schemaVersion !== 1 || manifest.teamsArtifact.releaseFormat !== 2
        || JSON.stringify(manifest.teamsArtifact.metadata) !== JSON.stringify(expectedMetadata)
        || manifest.teamsArtifact.files?.length !== 1 || manifest.teamsArtifact.files[0].path !== 'records.json'
        || manifest.teamsArtifact.files[0].sha256 !== id || !Number.isInteger(manifest.teamsArtifact.files[0].mode)
        || manifest.teamsArtifact.files[0].mode < 0 || manifest.teamsArtifact.files[0].mode > 0o777) throw new Error('catalog archive inventory or metadata differs')
      return body
    }) : payload.catalog
    const readStoredCatalog = async stored => {
      if (!stored?.filename) throw new Error('catalog migration requires an existing committed legacy catalog')
      return catalogPayload(await streamBytes(catalogStorage.readTarball(stored.filename)))
    }
    const githubKeys = async () => {
      if (this.githubKeys && this.githubKeys.expiresAt > Date.now()) return this.githubKeys.keys
      const response = await fetch(this.githubJwksUrl, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw Object.assign(new Error(`GitHub OIDC keys unavailable (${response.status})`), { status: 503 })
      const body = await response.json()
      if (!record(body) || !Array.isArray(body.keys) || !body.keys.length) throw Object.assign(new Error('GitHub OIDC keys are invalid'), { status: 503 })
      const keys = new Map()
      for (const key of body.keys) if (record(key) && key.kty === 'RSA' && key.alg === 'RS256' && typeof key.kid === 'string' && key.kid) keys.set(key.kid, key)
      if (!keys.size) throw Object.assign(new Error('GitHub OIDC keys contain no RS256 key'), { status: 503 })
      this.githubKeys = { keys, expiresAt: Date.now() + 5 * 60_000 }
      return keys
    }
    const requireTrustedGithub = async (request, role = 'publication') => {
      if (disableOidcGuard && (publicationEnabled || role === 'publication')) return {}
      if (!publicationEnabled) throw Object.assign(new Error('shared publication is disabled'), { status: 403 })
      if (testPublication && role !== 'publication') throw Object.assign(new Error('TEST registry cannot grant environment admission or catalog migration'), { status: 403 })
      const token = request.get('x-teams-github-oidc')
      if (!token || token.length > 16_384) throw Object.assign(new Error('trusted GitHub Actions identity required'), { status: 403 })
      const parts = token.split('.')
      if (parts.length !== 3 || !parts.every(base64url)) throw Object.assign(new Error('invalid GitHub OIDC token'), { status: 403 })
      let header, claims
      try { header = jsonPart(parts[0]); claims = jsonPart(parts[1]) } catch { throw Object.assign(new Error('invalid GitHub OIDC token'), { status: 403 }) }
      if (!record(header) || header.alg !== 'RS256' || typeof header.kid !== 'string') throw Object.assign(new Error('invalid GitHub OIDC token header'), { status: 403 })
      const key = (await githubKeys()).get(header.kid)
      if (!key || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) {
        throw Object.assign(new Error('GitHub OIDC signature rejected'), { status: 403 })
      }
      let testExecutor
      if (testPublication) {
        try { testExecutor = checkedPublicationTestExecutor({ ref: claims.ref, sha: claims.sha }) }
        catch { throw Object.assign(new Error('invalid TEST workflow execution identity'), { status: 403 }) }
      }
      const now = Math.floor(Date.now() / 1000)
      if (!record(claims) || claims.iss !== githubIssuer || claims.aud !== githubAudience
        || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.nbf) || !Number.isSafeInteger(claims.exp)
        || claims.iat > now + 30 || claims.nbf > now + 30 || claims.exp <= now || claims.exp - claims.iat > 600
        || claims.repository !== githubRepository || claims.repository_id !== githubRepositoryId
        || claims.ref !== (testExecutor ? testExecutor.ref : 'refs/heads/main')
        || claims.workflow_ref !== (role === 'publication' ? (testExecutor ? `${githubRepository}/.github/workflows/publish-release.yml@${testExecutor.ref}` : githubWorkflowRef) : `${githubRepository}/.github/workflows/${role === 'main' ? 'main-integration' : role === 'catalog-migration' ? 'migrate-publication-catalog' : 'promote-release'}.yml@refs/heads/main`)
        || !(role === 'main' ? ['push', 'workflow_dispatch'] : ['workflow_dispatch']).includes(claims.event_name)
        || testExecutor && (claims.sha !== testExecutor.sha || claims.workflow_sha !== testExecutor.sha || Object.hasOwn(claims, 'environment'))
        || claims.sub !== (testExecutor ? `${githubSubjectPrefix}:ref:${testExecutor.ref}` : role === 'prod' ? `${githubSubjectPrefix}:environment:production-promotion` : githubSubject)
        || role === 'prod' && claims.environment !== 'production-promotion'
        || typeof claims.actor_id !== 'string' || !/^[1-9]\d*$/.test(claims.actor_id)
        || !testPublication && !(role === 'prod' ? this.promotionGithubIds : this.trustedGithubIds).has(claims.actor_id)) {
        throw Object.assign(new Error('GitHub Actions identity is not trusted for protected publication'), { status: 403 })
      }
      return claims
    }
    const authorizeAdmission = async (request, before, after) => {
      if (before.environmentReleases !== undefined && (!record(before.environmentReleases) || Object.keys(before.environmentReleases).sort().join() !== 'main,prod' || !record(before.environmentReleases.main) || !record(before.environmentReleases.prod))) throw Object.assign(new Error('stored environment admission metadata is invalid'), { status: 503 })
      if (before.withdrawn !== undefined && !Array.isArray(before.withdrawn)) throw Object.assign(new Error('stored withdrawal metadata is invalid'), { status: 503 })
      if (after.withdrawn !== undefined && !Array.isArray(after.withdrawn)) throw Object.assign(new Error('invalid withdrawal metadata'), { status: 403 })
      if ((before.withdrawn ?? []).some(item => !(after.withdrawn ?? []).some(next => JSON.stringify(next) === JSON.stringify(item)))) throw Object.assign(new Error('withdrawal history is immutable'), { status: 403 })
      const old = before.environmentReleases === undefined ? { main: {}, prod: {} } : before.environmentReleases, entries = after.environmentReleases
      if (JSON.stringify(old) === JSON.stringify(entries ?? { main: {}, prod: {} })) return false
      if (!record(entries) || Object.keys(entries).sort().join() !== 'main,prod' || !record(entries.main) || !record(entries.prod)) throw Object.assign(new Error('invalid environment admission sections'), { status: 403 })
      let role
      for (const env of ['main', 'prod']) {
        for (const [id, value] of Object.entries(old[env])) if (JSON.stringify(entries[env][id]) !== JSON.stringify(value)) throw Object.assign(new Error('environment admission history is immutable'), { status: 403 })
        if (Object.keys(entries[env]).some(id => !Object.hasOwn(old[env], id))) {
          if (role) throw Object.assign(new Error('one environment transition per transaction required'), { status: 403 })
          role = env
        }
      }
      if (!role) throw Object.assign(new Error('invalid admission mutation'), { status: 403 })
      const { environmentReleases: _old, revision: _or, ...oldContent } = before
      const { environmentReleases: _next, revision: _nr, ...newContent } = after
      if (JSON.stringify(oldContent) !== JSON.stringify(newContent)) throw Object.assign(new Error('admission cannot modify publication content'), { status: 403 })
      const added = Object.keys(entries[role]).filter(id => !Object.hasOwn(old[role], id))
      if (added.length !== 1) throw Object.assign(new Error('one admission record required'), { status: 403 })
      const claims = await requireTrustedGithub(request, role), id = added[0], entry = entries[role][id]
      const c = role === 'main' ? entry : entries.main[id]
      if (!c || c.id !== id || !record(c.combination) || JSON.stringify(before.combinations[c.combination.id]) !== JSON.stringify(c.combination)
        || c.combination.members.some(m => (before.withdrawn ?? []).some(w => w.componentId === m.componentId && w.version === m.version && (role === 'prod' || w.channel === 'test')))) throw Object.assign(new Error('admission release missing or withdrawn'), { status: 403 })
      const stable = version => typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
      if (!stable(c.combination.version) || c.combination.members.some(m => !stable(m.version))) throw Object.assign(new Error('admission requires a stable release version and stable member versions'), { status: 403 })
      assertCurrentMainCandidateContract(c)
      const execution = role === 'main' ? c.checks : entry.execution
      if (!execution || String(execution.runId) !== claims.run_id || String(execution.attempt) !== claims.run_attempt || execution.workflowSha !== claims.sha
        || role === 'prod' && (entry.candidateId !== id || entry.combinationId !== c.combination.id || entry.target !== 'prod' || entry.policy !== 'main-and-cross-platform-v1' || entry.execution.actorId !== claims.actor_id)) throw Object.assign(new Error('admission execution differs from signed workflow identity'), { status: 403 })
      return true
    }
    const protectedArtifact = key => ['installation-server-install', 'installation-server-runtime', 'installation-server-deployment'].includes(key) || key.startsWith('installation-bootstrap-')
      || /^installation-publication-(?:batch|installation)-[1-9]\d*$/.test(key)
      || key.startsWith('component-') && platformComponents.has(key.slice('component-'.length))
    const authorizeProtected = (request, response, next, required) => {
      if (!required) return next()
      void requireTrustedGithub(request).then(() => next(), error => response.status(error.status === 503 ? 503 : 403).json({ error: error.message }))
    }
    if (boundedStorage) require('./catalog-http.cjs').registerBoundedCatalog({ app, auth, storage, config, active,
      hasLegacy: async () => {
        const stored = await new Promise((resolve, reject) => readCatalog((error, value) => error ? reject(error) : resolve(value)))
        return !!stored?.allocated.length
      },
      readLegacy: async () => {
        const stored = await new Promise((resolve, reject) => readCatalog((error, value) => error ? reject(error) : resolve(value)))
        if (!stored?.head) throw new Error('catalog migration requires an existing committed legacy catalog')
        return { version: stored.head, payload: await readStoredCatalog(stored) }
      }, resolveLegacy: resolveCatalog, requireTrustedGithub, authorizeAdmission, protectedCatalogChange, tarFile, streamBytes })
    app.get('/-/teams-publication-contract', (_request, response) => response.json({ schemaVersion: 1, samePackageWrite: 'exclusive', storageOwners: 1, catalogCommit: 'compare-and-set', releaseFormat: 2, environmentAdmission: 'workflow-separated-v1', catalogStorage: 'batches-v1', deploymentMaterials: 'trusted-publication-v1', installationPlans: 'trusted-publication-v1', ...(boundedStorage ? { catalogDiscovery: 'batches-v1' } : {}) }))
    app.use((request, response, next) => {
      let path
      try { path = decodeURIComponent(request.path) }
      catch { return response.status(400).json({ error: 'invalid registry path' }) }
      if (this.pluginMarketControl && /^\/-\/(?:v1\/search|all)(?:[/?]|$)/.test(path)) return response.status(403).json({ error: 'registry-wide search is unavailable; use the scoped plugin market' })
      const pluginPath = path.replace(/^\/-\/package\//, '/')
      const thirdParty = pluginPath.match(/^\/@teams-(?:user|group)-[^/]+\/[^/]+(?:\/|$)/)
      if (thirdParty) {
        const name = thirdParty[0].slice(1).replace(/\/$/, '')
        if (!/^@teams-(?:user|group)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[a-z0-9][a-z0-9._-]*$/.test(name)) return response.status(400).json({ error: 'invalid Teams plugin npm package name' })
        if (!this.pluginMarketControl) return response.status(503).json({ error: 'plugin market authorization is not configured' })
        if (!['GET', 'HEAD', 'PUT'].includes(request.method) || request.method === 'PUT' && path !== `/${name}`) {
          return response.status(405).json({ error: 'plugin package mutation is not supported' })
        }
        const token = request.get('authorization')
        if (!token || !/^Bearer [A-Za-z0-9_-]{43}$/.test(token)) return response.status(401).json({ error: 'business account token required' })
        const authorize = async packageBytes => {
          const decision = await fetch(new URL('/api/plugin-market/registry-authorize', this.pluginMarketControl), {
            method: 'POST', headers: { authorization: token, 'content-type': 'application/json' },
            body: JSON.stringify({ name, action: request.method === 'PUT' ? 'publish' : 'read', ...(packageBytes === undefined ? {} : { packageBytes }) }),
            signal: AbortSignal.timeout(5_000), redirect: 'error',
          })
          if (!decision.ok) {
            response.status([400, 401, 403, 409].includes(decision.status) ? decision.status : 503).json({ error: 'plugin market authorization rejected the registry request' })
            return
          }
          next()
        }
        if (request.method !== 'PUT') { void authorize().catch(next); return }
        return this.parsePlugin(request, response, parseError => {
          if (parseError) return next(parseError)
          const body = request.body
          const versions = record(body?.versions) ? Object.keys(body.versions) : []
          const attachments = record(body?._attachments) ? Object.values(body._attachments) : []
          const entry = attachments[0]
          if (body?.name !== name || versions.length !== 1 || body.versions[versions[0]]?.name !== name
            || body.versions[versions[0]]?.version !== versions[0]
            || attachments.length !== 1 || !record(entry) || !canonicalBase64(entry.data)
            || !Number.isSafeInteger(entry.length) || entry.length < 1 || Buffer.byteLength(entry.data, 'base64') !== entry.length) {
            return response.status(400).json({ error: 'standard npm publish must contain one complete tarball attachment' })
          }
          void authorize(entry.length).catch(next)
        })
      }
      if (['GET', 'HEAD'].includes(request.method) && path === `/${catalogName}`) {
        if (request.get('x-teams-catalog-reader') !== 'legacy-audit-v1') return response.status(409).json({ error: 'legacy catalog requires explicit one-time migration or audit' })
        return readCatalog(error => error ? next(error) : next())
      }
      const match = path.match(/^\/(?:-\/package\/)?@icode-teams\/([^/]+)(?:\/|$)/)
      if (!match || !['PUT', 'POST', 'PATCH', 'DELETE'].includes(request.method)) return next()
      const key = match[1]
      request.pause()
      auth.allow_publish({ packageName: `@icode-teams/${key}` }, request.remote_user, (error, allowed) => {
        request.resume()
        if (error) return next(error)
        if (!allowed) return response.status(403).json({ error: 'publication is not authorized' })
        if (request.destroyed && !request.complete) return
        if (request.method !== 'PUT' || path !== `/@icode-teams/${key}`) return response.status(405).json({ error: 'format-2 packages only support immutable root publication' })
        const catalog = `@icode-teams/${key}` === catalogName
        if (catalog) return response.status(409).json({ error: 'legacy catalog is read-only; use the batches-v1 writer' })
        if (active.has(key)) return response.status(409).json({ error: 'another publication is writing this package; refresh the publication plan' })
        const lease = Symbol(key)
        active.set(key, lease)
        const release = () => {
          if (active.get(key) === lease) active.delete(key)
          request.removeListener('aborted', incomplete)
          request.removeListener('close', incomplete)
          response.removeListener('finish', release)
        }
        const incomplete = () => { if (!request.complete) release() }
        request.once('aborted', incomplete)
        request.once('close', incomplete)
        response.once('finish', release)
        this.parseCatalog(request, response, parseError => {
          if (parseError) return next(parseError)
          const body = request.body
          const versions = record(body) && record(body.versions) ? Object.keys(body.versions) : []
          const version = versions[0]
          if (key === 'plugin-sdk') {
            const attachments = record(body?._attachments) ? Object.values(body._attachments) : []
            const entry = attachments[0]
            if (body?.name !== '@icode-teams/plugin-sdk' || versions.length !== 1
              || body.versions[version]?.name !== '@icode-teams/plugin-sdk'
              || body.versions[version]?.version !== version
              || attachments.length !== 1 || !record(entry) || !canonicalBase64(entry.data)
              || !Number.isSafeInteger(entry.length) || entry.length < 1 || Buffer.byteLength(entry.data, 'base64') !== entry.length) {
              return response.status(400).json({ error: 'plugin-sdk publish must contain one complete tarball attachment' })
            }
            return authorizeProtected(request, response, next, true)
          }
          const artifact = body?.versions?.[version]?.teamsArtifact
          if (versions.length !== 1 || artifact?.releaseFormat !== 2 || !record(artifact.metadata) || !['component', 'installation'].includes(artifact.metadata.kind) || artifact.metadata.kind === 'component' && !record(artifact.metadata.publication)) {
            return response.status(400).json({ error: 'frozen release format 2 and publication provenance are required; old publishers cannot write this namespace' })
          }
          if (artifact.metadata.kind === 'component' && (!Array.isArray(artifact.files)
              || !artifact.files.some(file => record(file) && file.path === 'release.json' && file.sha256 === artifact.metadata.publication.metadataSha256))) {
            return response.status(400).json({ error: 'component requires frozen release.json in its authenticated inventory' })
          }
          const batch = /^installation-publication-(?:batch|installation)-([1-9]\d*)$/.exec(key)
          if (batch) {
            void requireTrustedGithub(request).then(async claims => {
              const metadata = artifact.metadata, publication = metadata.publication
              const attachment = Object.values(body._attachments ?? {})
              if (claims.run_id !== batch[1] || version !== '1.0.0' || metadata.kind !== 'installation'
                || metadata.componentId !== key.slice('installation-'.length) || metadata.filename !== 'release-plan.json'
                || metadata.platform !== 'universal' || !record(publication?.source) || publication.source.buildNumber !== batch[1]
                || !/^[a-f0-9]{40}$/.test(publication.source.commit) || typeof publication.source.ref !== 'string' || !publication.source.ref
                || publication.source.workflowUrl !== `https://github.com/${githubRepository}/actions/runs/${batch[1]}`
                || attachment.length !== 1 || !canonicalBase64(attachment[0]?.data)) throw Object.assign(new Error('component batch plan source differs from its signed publication run'), { status: 403 })
              const bytes = await tarFile(Buffer.from(attachment[0].data, 'base64'), 'package/payload/release-plan.json',
                ['package', 'package/package.json', 'package/payload', 'package/payload/release-plan.json'])
              const digest = createHash('sha256').update(bytes).digest('hex'), plan = JSON.parse(bytes.toString('utf8'))
              if (bytes.length > 8 * 1024 * 1024 || publication.metadataSha256 !== digest
                || artifact.files?.length !== 1 || artifact.files[0].path !== 'release-plan.json' || artifact.files[0].sha256 !== digest
                || plan.sourceCommit !== publication.source.commit || plan.request?.ref !== publication.source.ref || plan.buildNumber !== batch[1]) {
                throw Object.assign(new Error('component batch plan payload differs from its publication source'), { status: 403 })
              }
              next()
            }).catch(error => response.status(error.status === 503 ? 503 : 403).json({ error: error.message }))
            return
          }
          return authorizeProtected(request, response, next, protectedArtifact(key))
        })
      })
    })
  }
}
