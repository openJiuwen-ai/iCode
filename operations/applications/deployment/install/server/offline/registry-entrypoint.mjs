// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const VALID_PUBLICATION_ENVIRONMENTS = new Set(['test', 'main'])
const VALID_LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'http', 'info', 'debug', 'trace'])
const USERNAME_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/
const GITHUB_ID_PATTERN = /^[1-9]\d*$/

export function normalizePublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || /\s/.test(rawUrl)) {
    throw new Error('ICODE_REGISTRY_PUBLIC_URL must be a valid http or https URL without whitespace')
  }
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch (error) {
    throw new Error(`ICODE_REGISTRY_PUBLIC_URL is invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('ICODE_REGISTRY_PUBLIC_URL must be a plain http or https base URL without credentials, query or fragment')
  }
  const normalizedPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`
  return `${parsed.origin}${normalizedPath}`
}

export function parseListenAddress(rawListen) {
  if (typeof rawListen !== 'string' || !rawListen.trim() || /\s/.test(rawListen)) {
    throw new Error('ICODE_REGISTRY_LISTEN must be host:port')
  }
  const trimmed = rawListen.trim()
  const separator = trimmed.lastIndexOf(':')
  if (separator <= 0 || separator === trimmed.length - 1) {
    throw new Error(`ICODE_REGISTRY_LISTEN must be host:port: ${rawListen}`)
  }
  const host = trimmed.slice(0, separator)
  const portText = trimmed.slice(separator + 1)
  if (!/^\d+$/.test(portText)) {
    throw new Error(`ICODE_REGISTRY_LISTEN port must be numeric: ${rawListen}`)
  }
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ICODE_REGISTRY_LISTEN port out of range: ${port}`)
  }
  if (!/^[A-Za-z0-9.:\[\]-]+$/.test(host)) {
    throw new Error(`ICODE_REGISTRY_LISTEN host is invalid: ${host}`)
  }
  return { host, port, listen: `${host}:${port}` }
}

export function parseGithubIdList(rawValue, label) {
  const items = Array.isArray(rawValue)
    ? rawValue
    : typeof rawValue === 'string'
      ? rawValue.split(',').map(part => part.trim()).filter(Boolean)
      : []
  for (const item of items) {
    if (typeof item !== 'string' || !GITHUB_ID_PATTERN.test(item)) {
      throw new Error(`${label} must contain positive numeric IDs`)
    }
  }
  if (new Set(items).size !== items.length) {
    throw new Error(`${label} must not contain duplicate IDs`)
  }
  return items
}

export function buildOfflineRegistryConfig(options = {}) {
  const dataDir = options.dataDir ?? '/var/lib/icode-teams/registry'
  const pluginsDir = options.pluginsDir ?? '/opt/icode-teams/registry/plugins'
  const htpasswdPath = options.htpasswdPath ?? join(dataDir, 'htpasswd')
  const { host: listenHost, port: listenPort, listen } = parseListenAddress(options.listen ?? '0.0.0.0:4873')
  const publicUrl = normalizePublicUrl(options.publicUrl ?? 'http://registry:4873/')
  const parsedPublicUrl = new URL(publicUrl)
  const maxBodySizeMb = options.maxBodySizeMb ?? 512
  if (!Number.isInteger(maxBodySizeMb) || maxBodySizeMb < 1 || maxBodySizeMb > 8192) {
    throw new Error('ICODE_REGISTRY_MAX_BODY_SIZE_MB must be an integer between 1 and 8192')
  }
  const publicationEnvironment = options.publicationEnvironment ?? 'test'
  if (!VALID_PUBLICATION_ENVIRONMENTS.has(publicationEnvironment)) {
    throw new Error(`ICODE_PUBLICATION_ENVIRONMENT must be "test" or "main" (received "${publicationEnvironment}")`)
  }
  const trustedGithubIds = parseGithubIdList(options.trustedGithubIds ?? [], 'ICODE_TRUSTED_GITHUB_IDS')
  const promotionGithubIds = parseGithubIdList(options.promotionGithubIds ?? [], 'ICODE_PROMOTION_GITHUB_IDS')
  if (publicationEnvironment === 'main' && trustedGithubIds.length === 0) {
    throw new Error('ICODE_TRUSTED_GITHUB_IDS must be non-empty when ICODE_PUBLICATION_ENVIRONMENT is "main"')
  }
  if (publicationEnvironment === 'test' && promotionGithubIds.length > 0) {
    throw new Error('ICODE_PROMOTION_GITHUB_IDS must be empty when ICODE_PUBLICATION_ENVIRONMENT is "test"')
  }
  const maxUsers = options.maxUsers ?? -1
  if (!Number.isInteger(maxUsers) || (maxUsers !== -1 && maxUsers < 1)) {
    throw new Error('maxUsers must be -1 or a positive integer')
  }
  const logLevel = options.logLevel ?? 'http'
  if (!VALID_LOG_LEVELS.has(logLevel)) {
    throw new Error(`ICODE_REGISTRY_LOG_LEVEL is invalid: ${logLevel}`)
  }
  let controlUrl
  if (options.controlUrl) {
    const parsedControl = new URL(options.controlUrl)
    if (!['http:', 'https:'].includes(parsedControl.protocol) || parsedControl.username || parsedControl.password || parsedControl.search || parsedControl.hash) {
      throw new Error('ICODE_REGISTRY_CONTROL_URL must be a plain http or https URL')
    }
    controlUrl = options.controlUrl.replace(/\/+$/, '')
  }

  const config = {
    storage: join(dataDir, 'storage'),
    store: { 'teams-local-storage': {} },
    auth: {
      htpasswd: {
        file: htpasswdPath,
        max_users: maxUsers,
      },
    },
    uplinks: {},
    web: { enable: false },
    plugins: pluginsDir,
    middlewares: {
      audit: { enabled: false },
      'teams-publish-guard': { enabled: true },
    },
    teams_disable_oidc_guard: true,
    teams_publication_environment: publicationEnvironment,
    teams_trusted_github_ids: trustedGithubIds,
    teams_promotion_github_ids: promotionGithubIds,
    ...(controlUrl ? { teams_control_url: controlUrl } : {}),
    ...(parsedPublicUrl.pathname !== '/' ? { url_prefix: parsedPublicUrl.pathname } : {}),
    packages: {
      '@teams-private-*/*': { access: '$authenticated', publish: '$authenticated', unpublish: [] },
      '@teams-user-*/*': { access: '$all', publish: '$all', unpublish: [] },
      '@teams-group-*/*': { access: '$all', publish: '$all', unpublish: [] },
      '@icode-teams/*': { access: '$all', publish: '$authenticated', unpublish: [] },
      '@*/*': { access: '$all', publish: '$authenticated', unpublish: [] },
      '**': { access: '$all', publish: '$authenticated', unpublish: [] },
    },
    server: { keepAliveTimeout: 60 },
    max_body_size: `${maxBodySizeMb}mb`,
    listen,
    log: { type: 'stdout', format: 'json', level: logLevel },
  }

  return { config, publicUrl, listenHost, listenPort, htpasswdPath }
}

export async function atomicWriteFile(filePath, content, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${randomUUID()}`
  const handle = await open(tempPath, 'wx', mode)
  let primaryError
  try {
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, filePath)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) {
      await rm(tempPath, { force: true })
    }
  }
}

async function ensureHtpasswdFile(htpasswdPath) {
  await mkdir(dirname(htpasswdPath), { recursive: true })
  try {
    const info = await lstat(htpasswdPath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`htpasswd path must be a regular file: ${htpasswdPath}`)
    }
    const existing = await readFile(htpasswdPath, 'utf8')
    const userCount = existing.split(/\r?\n/).filter(line => line.trim().length > 0).length
    return { userCount }
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      const handle = await open(htpasswdPath, 'wx', 0o600)
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
      return { userCount: 0 }
    }
    throw error
  }
}

async function hasExistingNonEmptyFile(filePath) {
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`token path must be a regular file: ${filePath}`)
    }
    const content = await readFile(filePath, 'utf8')
    return content.trim().length > 0
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

export async function waitForRegistryContract(registryUrl, options = {}) {
  const normalizedUrl = normalizePublicUrl(registryUrl)
  const timeoutMs = options.timeoutMs ?? 30_000
  const intervalMs = options.intervalMs ?? 200
  const fetchImpl = options.fetchImpl ?? fetch
  const isAlive = options.isAlive ?? (() => true)
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    if (!isAlive()) {
      throw new Error('registry process exited before becoming healthy')
    }
    try {
      const response = await fetchImpl(`${normalizedUrl}-/teams-publication-contract`, {
        redirect: 'error',
        signal: AbortSignal.timeout(2_500),
      })
      if (response.ok) {
        const contract = await response.json()
        if (contract && contract.schemaVersion === 1 && contract.catalogStorage === 'batches-v1' && contract.catalogDiscovery === 'batches-v1') {
          return contract
        }
        throw new Error(`registry publication contract mismatch: ${JSON.stringify(contract)}`)
      }
      lastError = new Error(`registry contract returned HTTP ${response.status}`)
    } catch (error) {
      const code = error && typeof error === 'object' && error.cause && typeof error.cause === 'object' ? error.cause.code : error?.code
      if (code !== 'ECONNREFUSED' && code !== 'ECONNRESET' && code !== 'UND_ERR_SOCKET') {
        throw error
      }
      lastError = error
    }
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for registry contract at ${normalizedUrl}: ${lastError instanceof Error ? lastError.message : 'unreachable'}`)
}

export async function initLocalPublisherToken(options) {
  const normalizedUrl = normalizePublicUrl(options.registryUrl)
  const tokenFile = options.tokenFile
  if (typeof tokenFile !== 'string' || !tokenFile.trim()) {
    throw new Error('tokenFile is required')
  }
  const username = options.username ?? 'publisher'
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(`invalid publisher username: ${username}`)
  }
  if (!options.force && await hasExistingNonEmptyFile(tokenFile)) {
    throw new Error(`publisher token file already exists: ${tokenFile}`)
  }
  const password = options.password ?? randomBytes(32).toString('base64url')
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(`${normalizedUrl}-/user/org.couchdb.user:${encodeURIComponent(username)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: username, password, type: 'user', roles: [] }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const bodyText = await response.text()
    throw new Error(`failed to initialize local publisher token (${response.status}): ${bodyText.slice(0, 256)}`)
  }
  const payload = await response.json()
  if (!payload || typeof payload.token !== 'string' || !payload.token.trim()) {
    throw new Error('registry response did not include a publisher Bearer token')
  }
  await atomicWriteFile(tokenFile, `${payload.token.trim()}\n`, 0o600)
  return { username, tokenFile, token: payload.token.trim() }
}

function parseCliArgs(argv) {
  const parsed = { mode: 'serve', force: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--init-token') {
      const value = argv[++index]
      if (!value) throw new Error('--init-token requires a file path')
      parsed.mode = 'init-token'
      parsed.tokenFile = value
    } else if (arg === '--render-config') {
      const value = argv[++index]
      if (!value) throw new Error('--render-config requires a file path')
      parsed.mode = 'render-config'
      parsed.outputPath = value
    } else if (arg === '--registry-url') {
      const value = argv[++index]
      if (!value) throw new Error('--registry-url requires a URL')
      parsed.registryUrl = value
    } else if (arg === '--username') {
      const value = argv[++index]
      if (!value) throw new Error('--username requires a username')
      parsed.username = value
    } else if (arg === '--force') {
      parsed.force = true
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return parsed
}

function configOptionsFromEnv(env, maxUsers) {
  const maxBodyRaw = env.ICODE_REGISTRY_MAX_BODY_SIZE_MB
  const maxBodySizeMb = maxBodyRaw ? Number(maxBodyRaw) : 512
  return {
    dataDir: env.ICODE_REGISTRY_DATA_DIR || '/var/lib/icode-teams/registry',
    pluginsDir: env.ICODE_REGISTRY_PLUGINS_DIR || '/opt/icode-teams/registry/plugins',
    listen: env.ICODE_REGISTRY_LISTEN || '0.0.0.0:4873',
    publicUrl: env.ICODE_REGISTRY_PUBLIC_URL || 'http://registry:4873/',
    maxBodySizeMb,
    publicationEnvironment: env.ICODE_PUBLICATION_ENVIRONMENT || 'test',
    trustedGithubIds: env.ICODE_TRUSTED_GITHUB_IDS || '',
    promotionGithubIds: env.ICODE_PROMOTION_GITHUB_IDS || '',
    controlUrl: env.ICODE_REGISTRY_CONTROL_URL || undefined,
    logLevel: env.ICODE_REGISTRY_LOG_LEVEL || 'http',
    maxUsers,
  }
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  process.umask(0o077)
  const args = parseCliArgs(argv)

  if (args.mode === 'init-token') {
    const listenInfo = parseListenAddress(env.ICODE_REGISTRY_LISTEN || '0.0.0.0:4873')
    const registryUrl = args.registryUrl || `http://127.0.0.1:${listenInfo.port}/`
    const username = args.username || env.ICODE_REGISTRY_PUBLISHER_USER || 'publisher'
    const result = await initLocalPublisherToken({
      registryUrl,
      tokenFile: args.tokenFile,
      username,
      force: args.force,
    })
    process.stdout.write(`${JSON.stringify({ ok: true, username: result.username, tokenFile: result.tokenFile })}\n`)
    return 0
  }

  const dataDir = env.ICODE_REGISTRY_DATA_DIR || '/var/lib/icode-teams/registry'
  const htpasswdPath = join(dataDir, 'htpasswd')
  const { userCount } = await ensureHtpasswdFile(htpasswdPath)
  const maxUsers = userCount === 0 ? 1 : -1
  const rendered = buildOfflineRegistryConfig(configOptionsFromEnv(env, maxUsers))

  if (args.mode === 'render-config') {
    await atomicWriteFile(args.outputPath, `${JSON.stringify(rendered.config, null, 2)}\n`, 0o640)
    return 0
  }

  await mkdir(rendered.config.storage, { recursive: true })
  const configPath = env.ICODE_REGISTRY_CONFIG_PATH || join(dataDir, 'config.yaml')
  await atomicWriteFile(configPath, `${JSON.stringify(rendered.config, null, 2)}\n`, 0o640)

  const verdaccioBin = env.ICODE_REGISTRY_VERDACCIO_BIN || '/opt/icode-teams/registry/node_modules/verdaccio/bin/verdaccio'
  const child = spawn(process.execPath, [verdaccioBin, '--config', configPath], {
    env: {
      ...env,
      NODE_ENV: 'production',
      VERDACCIO_PUBLIC_URL: rendered.publicUrl,
      NO_PROXY: '127.0.0.1,localhost',
    },
    stdio: 'inherit',
  })

  let childExited = false
  let exitCode = 1
  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.once('error', error => {
      childExited = true
      rejectExit(error)
    })
    child.once('exit', (code, signal) => {
      childExited = true
      exitCode = signal ? 128 : (code ?? 1)
      resolveExit(exitCode)
    })
  })

  const forwardSignal = signal => {
    if (!childExited) {
      child.kill(signal)
    }
  }
  process.on('SIGTERM', forwardSignal)
  process.on('SIGINT', forwardSignal)

  try {
    const initTokenFile = env.ICODE_REGISTRY_INIT_TOKEN_FILE
    if (initTokenFile && !(await hasExistingNonEmptyFile(initTokenFile))) {
      const localUrl = `http://127.0.0.1:${rendered.listenPort}/`
      await waitForRegistryContract(localUrl, {
        isAlive: () => !childExited,
      })
      await initLocalPublisherToken({
        registryUrl: localUrl,
        tokenFile: initTokenFile,
        username: env.ICODE_REGISTRY_PUBLISHER_USER || 'publisher',
      })
    }
    return await exitPromise
  } catch (error) {
    if (!childExited) {
      child.kill('SIGTERM')
    }
    throw error
  } finally {
    process.off('SIGTERM', forwardSignal)
    process.off('SIGINT', forwardSignal)
  }
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runCli().then(
    code => process.exit(code),
    error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    },
  )
}
