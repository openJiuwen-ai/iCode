// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { fail } from '../../../domain/enterprise-connections/src/service/errors.js'
import type { ScmConfiguredRepository } from '../../../domain/enterprise-connections/src/service/scm-peer.js'

export interface ScmStubCodehubRepository { id: number; path: string; visibility: 'public' | 'internal' | 'private'; webUrl: string }
export interface ScmStubCodehubInstance { host: string; token: string; accountId: string; login: string; repositories: ScmStubCodehubRepository[] }
export interface ScmPlatformStubOptions {
  github: { tokenEncryptionKey: string; apiBase: string }
  codehub?: { tokenEncryptionKey: string; allowedHosts: string[]; instances: ScmStubCodehubInstance[] }
}
export interface ScmPlatformStub {
  handle(input: Record<string, unknown>, githubEnabled?: boolean, codehubEnabled?: boolean): Promise<unknown>
  credentials: Map<string, { connectionId: string; provider: 'github' | 'codehub'; instance: string; ciphertext: string; maintainedBy: string }>
  encrypt(provider: 'github' | 'codehub', token: string): string
  actions: string[]
}

const object = (value: unknown, message: string): Record<string, unknown> => !value || typeof value !== 'object' || Array.isArray(value) ? fail(502, message) : value as Record<string, unknown>
const keyOf = (options: ScmPlatformStubOptions, provider: 'github' | 'codehub'): Buffer => {
  const raw = provider === 'github' ? options.github.tokenEncryptionKey : options.codehub?.tokenEncryptionKey
  if (!raw) fail(503, 'connection-system-unavailable')
  return createHash('sha256').update(raw).digest()
}

export function createScmPlatformStub(options: ScmPlatformStubOptions): ScmPlatformStub {
  const credentials = new Map<string, { connectionId: string; provider: 'github' | 'codehub'; instance: string; ciphertext: string; maintainedBy: string }>()
  const actions: string[] = []
  const githubInstance = () => options.github.apiBase.replace(/\/+$/, '')
  const githubHost = () => githubInstance() === 'https://api.github.com' ? 'github.com' : new URL(githubInstance()).host
  const encrypt = (provider: 'github' | 'codehub', token: string): string => {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', keyOf(options, provider), iv)
    const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
    return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64url')).join(':')
  }
  const decrypt = (provider: 'github' | 'codehub', ciphertext: string): string => {
    const parts = ciphertext.split(':')
    if (parts.length !== 3) fail(503, `${provider}-credential-corrupt`)
    try {
      const [iv, tag, body] = parts.map(part => Buffer.from(part, 'base64url'))
      const decipher = createDecipheriv('aes-256-gcm', keyOf(options, provider), iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
    } catch { return fail(503, `${provider}-credential-corrupt`) }
  }
  const normalizeCodehubInstance = (raw: string): string => {
    let url: URL
    try { url = new URL(raw) } catch { return fail(400, 'connection-instance-invalid') }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail(400, 'connection-instance-invalid')
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(url.hostname) || url.hostname.startsWith('[')) fail(400, 'connection-instance-invalid')
    if (url.pathname !== '/' && url.pathname !== '/api/v4' && url.pathname !== '/api/v4/') fail(400, 'connection-instance-invalid')
    const host = url.hostname.toLowerCase(), patterns = options.codehub?.allowedHosts ?? []
    const allowed = patterns.some(pattern => {
      if (!pattern.startsWith('*.')) return host === pattern.toLowerCase()
      const suffix = pattern.slice(1).toLowerCase()
      return host.endsWith(suffix) && host.length > suffix.length
    })
    if (!allowed) fail(403, 'connection-instance-not-allowed')
    return `${url.origin}/api/v4`
  }
  const codehubInstanceByHost = (instance: string): ScmStubCodehubInstance => {
    const host = new URL(instance).host.toLowerCase()
    return options.codehub?.instances.find(item => item.host.toLowerCase() === host) ?? fail(409, 'connection-instance-changed')
  }
  const githubRequest = async (token: string, path: string): Promise<{ status: number; link: string | null; body: unknown }> => {
    let response: Response
    try { response = await fetch(`${options.github.apiBase}${path}`, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'icode-teams' }, signal: AbortSignal.timeout(5000) }) }
    catch { return fail(502, 'github-unavailable') }
    const text = await response.text()
    let body: unknown
    try { body = JSON.parse(text) } catch { body = undefined }
    return { status: response.status, link: response.headers.get('link'), body }
  }
  const githubFailure = (status: number): never => status === 429 ? fail(503, 'github-rate-limited') : [401, 403, 404].includes(status) ? fail(403, 'github-access-denied') : fail(502, 'github-unavailable')
  const githubIdentity = async (token: string) => {
    const result = await githubRequest(token, '/user')
    if (result.status !== 200) githubFailure(result.status)
    const row = object(result.body, 'github-invalid-response')
    if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id < 1 || typeof row.login !== 'string' || !row.login) fail(502, 'github-invalid-response')
    return { accountId: String(row.id), login: row.login }
  }
  const mapGithubRepository = (value: unknown) => {
    const row = object(value, 'github-invalid-response')
    if (typeof row.id !== 'number' || typeof row.full_name !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(row.full_name) || typeof row.private !== 'boolean' || typeof row.html_url !== 'string') fail(502, 'github-invalid-repository')
    return { repositoryId: String(row.id), instance: githubInstance(), fullName: row.full_name, url: row.html_url, private: row.private as boolean }
  }
  const resolveGithubRepository = async (token: string, repositoryId: string) => {
    const result = await githubRequest(token, `/repositories/${repositoryId}`)
    if (result.status !== 200) githubFailure(result.status)
    const repo = mapGithubRepository(result.body)
    if (repo.repositoryId !== repositoryId) fail(409, 'github-repository-changed')
    return repo
  }
  const githubConfiguredName = (configured: ScmConfiguredRepository) => {
    const match = /^([^/]+)\/([^/]+)\/([^/]+)$/.exec(configured.identity)
    const host = githubHost()
    if (!match || match[1].toLowerCase() !== host.toLowerCase() || match.slice(2).some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')) fail(422, '当前连接不支持项目配置的代码平台，请检查项目仓库地址')
    return `${match[2]}/${match[3]}`
  }
  const githubCurrent = (value: unknown, repositoryId: string, instance: string) => {
    const row = object(value, 'github-invalid-response')
    if ((row.state !== 'open' && row.state !== 'closed') || typeof row.updated_at !== 'string' || typeof row.number !== 'number' || typeof row.title !== 'string' || typeof row.html_url !== 'string') fail(502, 'github-invalid-issue')
    const kind = row.pull_request === undefined ? 'issue' : 'pull-request'
    const body = row.body === null ? '' : typeof row.body === 'string' ? row.body : fail(502, 'github-invalid-issue')
    const labels: string[] = []
    if (Array.isArray(row.labels)) for (const entry of row.labels) {
      const name = typeof entry === 'string' ? entry : object(entry, 'github-invalid-response').name
      if (typeof name === 'string' && name.trim() && !labels.includes(name.trim()) && labels.length < 50) labels.push(name.trim())
    }
    const author = row.user && typeof row.user === 'object' && !Array.isArray(row.user) && typeof (row.user as { login?: unknown }).login === 'string' ? (row.user as { login: string }).login : ''
    return {
      sourceRef: { provider: 'github', instance, repositoryId, kind, number: row.number } as const,
      externalVersion: row.updated_at,
      checkedAt: new Date().toISOString(),
      evidence: { title: row.title, text: body, url: row.html_url, state: row.state as 'open' | 'closed', capture: 'issue-body' as const, ...(labels.length ? { labels } : {}), ...(author ? { author } : {}) },
    }
  }
  const stripEvidence = (row: ReturnType<typeof githubCurrent>) => {
    const { text: _text, ...evidence } = row.evidence
    return { ...row, evidence }
  }
  const githubSourcePage = async (token: string, repositoryId: string, page: number, sync: boolean) => {
    const repo = await resolveGithubRepository(token, repositoryId)
    const query = sync ? `state=all&per_page=5&page=${page}&sort=created&direction=asc` : `state=all&per_page=20&page=${page}&sort=updated&direction=desc`
    const result = await githubRequest(token, `/repos/${repo.fullName.split('/').map(encodeURIComponent).join('/')}/issues?${query}`)
    if (result.status !== 200) githubFailure(result.status)
    if (!Array.isArray(result.body)) fail(502, 'github-invalid-page')
    const rows = (result.body as unknown[]).map(row => githubCurrent(row, repositoryId, githubInstance())).filter(row => !sync || row.sourceRef.kind === 'issue')
    return { items: rows.map(row => stripEvidence(row)), ...(/;\s*rel="next"/.test(result.link ?? '') ? { nextPage: page + 1 } : {}) }
  }
  const validateInstance = (provider: 'github' | 'codehub', instance: unknown): string => {
    if (provider === 'github') {
      if (instance !== githubInstance()) fail(409, 'connection-instance-changed')
      return String(instance)
    }
    return normalizeCodehubInstance(String(instance))
  }
  const codehubRepository = (instance: string, configured: ScmConfiguredRepository) => {
    const match = /^([^/]+)\/(.+)$/.exec(configured.identity)
    const segments = match?.[2].split('/') ?? []
    if (!match || match[1].toLowerCase() !== new URL(instance).host.toLowerCase() || segments.length < 2 || segments.some(part => !part || part === '.' || part === '..')) fail(422, '当前连接不支持项目配置的代码平台，请检查项目仓库地址')
    const repo = codehubInstanceByHost(instance).repositories.find(item => item.path === match![2]) ?? fail(404, 'connection-project-repository-not-found')
    return { repositoryId: String(repo.id), instance, fullName: repo.path, url: repo.webUrl, private: repo.visibility !== 'public' }
  }
  const outcome = (code?: string) => ({ checkedAt: new Date().toISOString(), outcome: code === undefined ? 'passed' as const : 'failed' as const, ...(code === undefined ? {} : { code }) })
  const handle = async (input: Record<string, unknown>, githubEnabled = true, codehubEnabledArg = true): Promise<unknown> => {
    const action = String(input.action)
    actions.push(action)
    if (action !== 'scm.systems' && input.provider !== 'github' && input.provider !== 'codehub') fail(400, 'provider')
    const provider = input.provider as 'github' | 'codehub'
    if (action === 'scm.systems') {
      const systems: unknown[] = []
      if (githubEnabled) systems.push({ provider: 'github', name: 'GitHub', instance: githubInstance() })
      if (codehubEnabledArg && options.codehub) systems.push({ provider: 'codehub', name: 'CodeHub', instance: '', userConfigurableInstance: true, allowedHosts: options.codehub.allowedHosts })
      return { systems }
    }
    if (action === 'scm.operation-digest') {
      const raw = provider === 'github' ? (githubEnabled ? options.github.tokenEncryptionKey : undefined) : options.codehub?.tokenEncryptionKey
      if (!raw) fail(503, 'connection-system-unavailable')
      return { digest: createHmac('sha256', raw).update(String(input.payload)).digest('hex') }
    }
    if (action === 'scm.credential.verify') {
      const token = String(input.token)
      if (provider === 'github') {
        if (!githubEnabled) fail(503, 'connection-system-unavailable')
        const identity = await githubIdentity(token)
        return { instance: githubInstance(), accountId: identity.accountId, login: identity.login }
      }
      const instance = normalizeCodehubInstance(String(input.instance ?? ''))
      const upstream = codehubInstanceByHost(instance)
      if (upstream.token !== token) fail(403, 'codehub-access-denied')
      return { instance, accountId: upstream.accountId, login: upstream.login }
    }
    if (action === 'scm.credential.store') {
      const instance = validateInstance(provider, input.instance)
      const connectionId = String(input.connectionId)
      const credentialId = String(input.credentialId ?? connectionId)
      const existing = credentials.get(credentialId)
      if (existing && existing.connectionId !== connectionId) fail(409, 'credential-connection-mismatch')
      credentials.set(credentialId, { connectionId, provider, instance, ciphertext: encrypt(provider, String(input.token)), maintainedBy: String(input.maintainedBy) })
      return { ok: true }
    }
    if (action === 'scm.credential.adopt') {
      const ciphertext = String(input.ciphertext)
      const parts = ciphertext.split(':')
      if (parts.length !== 3 || parts.some(part => !part || !/^[A-Za-z0-9_-]+$/.test(part))) fail(400, 'connection-credential-invalid')
      const connectionId = String(input.connectionId)
      const credentialId = String(input.credentialId ?? connectionId)
      if (credentials.has(credentialId)) return { adopted: false }
      credentials.set(credentialId, { connectionId, provider, instance: String(input.instance), ciphertext, maintainedBy: String(input.maintainedBy) })
      return { adopted: true }
    }
    if (action === 'scm.credential.delete') {
      const connectionId = String(input.connectionId)
      if (input.credentialId !== undefined) {
        const credentialId = String(input.credentialId)
        if (credentials.get(credentialId)?.connectionId === connectionId) credentials.delete(credentialId)
      } else {
        for (const [key, item] of credentials) if (item.connectionId === connectionId) credentials.delete(key)
      }
      return { ok: true }
    }
    if (action === 'scm.credential.check') {
      const instance = provider === 'github'
        ? String(input.instance) === githubInstance() ? String(input.instance) : fail(409, 'connection-instance-changed')
        : (normalizeCodehubInstance(String(input.instance)), codehubInstanceByHost(String(input.instance)), String(input.instance))
      const connectionId = String(input.connectionId)
      const credentialId = String(input.credentialId ?? connectionId)
      const credential = credentials.get(credentialId)
      if (!credential || credential.connectionId !== connectionId || credential.provider !== provider) return outcome(`${provider}-credential-corrupt`)
      if (credential.instance !== instance) fail(409, 'connection-instance-changed')
      let token: string
      try { token = decrypt(provider, credential.ciphertext) } catch (cause) {
        if (cause instanceof Error && cause.message === `${provider}-credential-corrupt`) return outcome(`${provider}-credential-corrupt`)
        throw cause
      }
      if (provider === 'github') {
        let identity: { accountId: string; login: string }
        try { identity = await githubIdentity(token) } catch (cause) {
          const message = cause instanceof Error ? cause.message : ''
          if (!/^github-(access-denied|rate-limited|unavailable)/.test(message)) throw cause
          return outcome(message.startsWith('github-rate-limited') ? 'github-rate-limited' : message.startsWith('github-access-denied') ? 'github-access-denied' : 'github-unavailable')
        }
        return identity.accountId === String(input.expectedAccountId) ? outcome() : outcome('github-account-mismatch')
      }
      const upstream = codehubInstanceByHost(credential.instance)
      if (upstream.token !== token) return outcome('codehub-access-denied')
      return upstream.accountId === String(input.expectedAccountId) ? outcome() : outcome('codehub-account-mismatch')
    }
    const connectionId = String(input.connectionId)
    const credentialId = String(input.credentialId ?? connectionId)
    const expectedInstance = validateInstance(provider, input.instance)
    const credential = credentials.get(credentialId) ?? fail(503, `${provider}-credential-corrupt`)
    if (credential.connectionId !== connectionId || credential.provider !== provider) fail(503, `${provider}-credential-corrupt`)
    if (credential.instance !== expectedInstance) fail(409, 'connection-instance-changed')
    let token: string
    try { token = decrypt(provider, credential.ciphertext) } catch (cause) {
      if (cause instanceof Error && cause.message === `${provider}-credential-corrupt`) fail(503, `${provider}-credential-corrupt`)
      throw cause
    }
    if (action === 'scm.repositories.list') {
      const page = Number(input.page)
      if (provider === 'github') {
        const result = await githubRequest(token, `/user/repos?per_page=50&page=${page}&sort=full_name&direction=asc`)
        if (result.status !== 200) githubFailure(result.status)
        if (!Array.isArray(result.body)) fail(502, 'github-invalid-page')
        return { items: (result.body as unknown[]).map(row => mapGithubRepository(row)), ...(/;\s*rel="next"/.test(result.link ?? '') ? { nextPage: page + 1 } : {}) }
      }
      const upstream = codehubInstanceByHost(credential.instance)
      return { items: upstream.repositories.map(repo => ({ repositoryId: String(repo.id), instance: credential.instance, fullName: repo.path, url: repo.webUrl, private: repo.visibility !== 'public' })) }
    }
    if (action === 'scm.repository.resolve') {
      const configured = object(input.configured, 'connection-repository-resolve-response-invalid') as unknown as ScmConfiguredRepository
      if (configured.external) {
        if (configured.external.provider !== provider || configured.external.instance !== credential.instance || !/^[1-9][0-9]*$/.test(String(configured.external.repositoryId))) fail(409, '项目仓库与当前平台不匹配')
        if (provider === 'github') return resolveGithubRepository(token, String(configured.external.repositoryId))
        const repo = codehubInstanceByHost(credential.instance).repositories.find(item => String(item.id) === String(configured.external!.repositoryId)) ?? fail(404, 'connection-project-repository-not-found')
        return { repositoryId: String(repo.id), instance: credential.instance, fullName: repo.path, url: repo.webUrl, private: repo.visibility !== 'public' }
      }
      if (provider === 'github') {
        const result = await githubRequest(token, `/repos/${githubConfiguredName(configured).split('/').map(encodeURIComponent).join('/')}`)
        if (result.status !== 200) githubFailure(result.status)
        return mapGithubRepository(result.body)
      }
      return codehubRepository(credential.instance, configured)
    }
    if (action === 'scm.repository.assert') {
      const repositories = (Array.isArray(input.repositories) ? input.repositories : fail(403, 'connection-project-repository-not-authorized')) as ScmConfiguredRepository[]
      const repositoryId = String(input.repositoryId)
      if (repositories.some(repository => repository.external?.provider === provider && repository.external?.instance === credential.instance && repository.external?.repositoryId === repositoryId)) return { ok: true }
      if (provider === 'github') {
        const host = githubHost()
        const names = repositories.filter(repository => !repository.external && repository.identity.split('/')[0].toLowerCase() === host.toLowerCase()).map(repository => githubConfiguredName(repository).toLowerCase())
        if (!names.length) fail(403, 'connection-project-repository-not-authorized')
        const target = await resolveGithubRepository(token, repositoryId)
        if (!names.includes(target.fullName.toLowerCase())) fail(403, 'connection-project-repository-not-authorized')
        return { ok: true }
      }
      const host = new URL(credential.instance).host.toLowerCase()
      const names = repositories.filter(repository => !repository.external && repository.identity.split('/')[0].toLowerCase() === host).map(repository => repository.identity.split('/').slice(1).join('/').toLowerCase())
      const target = codehubInstanceByHost(credential.instance).repositories.find(item => String(item.id) === repositoryId)
      if (!target || !names.includes(target.path.toLowerCase())) fail(403, 'connection-project-repository-not-authorized')
      return { ok: true }
    }
    if (action === 'scm.sources.list' || action === 'scm.sources.sync-list' || action === 'scm.source.get') {
      if (provider !== 'github') throw new Error('scm-platform stub: codehub source actions are not exercised by these tests')
      const ref = action === 'scm.source.get' ? object(input.sourceRef, 'connection-source-get-response-invalid') : undefined
      const repositoryId = String(action === 'scm.source.get' ? ref!.repositoryId : input.repositoryId)
      if (action === 'scm.source.get') {
        if (ref!.instance !== credential.instance) fail(409, 'github-instance-mismatch')
        const repo = await resolveGithubRepository(token, repositoryId)
        const result = await githubRequest(token, `/repos/${repo.fullName.split('/').map(encodeURIComponent).join('/')}/issues/${String(ref!.number)}`)
        if (result.status !== 200) githubFailure(result.status)
        const current = githubCurrent(result.body, repositoryId, credential.instance)
        if (current.sourceRef.number !== Number(ref!.number) || current.sourceRef.kind !== ref!.kind) fail(409, 'github-source-changed')
        return current
      }
      return githubSourcePage(token, repositoryId, Number(input.page), action === 'scm.sources.sync-list')
    }
    return fail(400, `scm-platform stub: unsupported action ${action}`)
  }
  return { handle, credentials, encrypt, actions }
}
