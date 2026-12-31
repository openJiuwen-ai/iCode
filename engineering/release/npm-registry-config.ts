// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../framework/shared/plugin-contracts/observation.js'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { checkedNpmRegistry, type NpmArtifactRegistry } from './src/npm-artifacts.js'

const githubOidcAudience = 'icode-teams-publication'

export function githubOidcTokenProvider(environment: NodeJS.ProcessEnv = process.env): (() => Promise<string>) | undefined {
  const endpoint = environment.ACTIONS_ID_TOKEN_REQUEST_URL
  const credential = environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (endpoint === undefined && credential === undefined) return undefined
  if (!endpoint || !credential) throw new Error('incomplete GitHub Actions OIDC environment')
  const url = new URL(endpoint)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
    || url.username || url.password || url.hash) throw new Error('invalid GitHub Actions OIDC endpoint')
  url.searchParams.set('audience', githubOidcAudience)
  let cached: { value: string; expiresAt: number } | undefined
  return async () => {
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached.value
    const response = await fetch(url, { headers: { authorization: `Bearer ${credential}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`GitHub Actions OIDC token request failed (${response.status})`)
    const body = await response.json() as { value?: unknown }
    if (typeof body.value !== 'string' || body.value.length > 16_384 || body.value.split('.').length !== 3) throw new Error('invalid GitHub Actions OIDC token response')
    const payload = JSON.parse(Buffer.from(body.value.split('.')[1]!, 'base64url').toString('utf8')) as { exp?: unknown }
    if (!Number.isSafeInteger(payload.exp)) throw new Error('GitHub Actions OIDC token has no valid expiry')
    cached = { value: body.value, expiresAt: Number(payload.exp) * 1000 }
    return cached.value
  }
}

export async function npmRegistryArguments(args: string[], observe: ObserveService): Promise<{ args: string[]; registry?: NpmArtifactRegistry; assembleOnly: boolean }> {
  const rest: string[] = []
  const values = new Map<string, string>()
  let assembleOnly = false
  for (let index = 0; index < args.length; index++) {
    const key = args[index]!
    if (key === '--assemble-only') { if (assembleOnly) throw new Error('duplicate --assemble-only'); assembleOnly = true; continue }
    if (key === '--registry' || key === '--registry-config') {
      if (values.has(key) || !args[index + 1] || args[index + 1]!.startsWith('--')) throw new Error(`invalid ${key}`)
      values.set(key, args[++index]!)
    } else rest.push(key)
  }
  const file = values.get('--registry-config') ?? process.env.ICODE_NPM_REGISTRY_CONFIG
  const spec = file ? JSON.parse(await readFile(resolve(file), 'utf8')) : {}
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).some(key => !['registry', 'cache', 'tokenFile', 'noProxy', 'productionArchive'].includes(key))
    || Object.values(spec).some(value => typeof value !== 'string')) throw new Error('invalid npm registry configuration')
  const registry = values.get('--registry') ?? spec.registry ?? process.env.ICODE_NPM_REGISTRY
  if (assembleOnly && (values.has('--registry') || values.has('--registry-config'))) throw new Error('assembly-only cannot publish to a registry')
  if (assembleOnly) return { args: rest, assembleOnly }
  if (!registry) throw new Error('publication requires --registry or explicit registry configuration; local packaging requires --assemble-only')
  const tokenFile = spec.tokenFile ?? process.env.ICODE_NPM_TOKEN_FILE
  const token = tokenFile ? (await readFile(resolve(tokenFile), 'utf8')).trim() : undefined
  if (token !== undefined && (!token || /[\r\n]/.test(token))) throw new Error('invalid npm token file')
  const githubOidcToken = githubOidcTokenProvider()
  return { args: rest, assembleOnly, registry: { registry: checkedNpmRegistry(registry),
    ...(spec.productionArchive ? { productionArchive: spec.productionArchive } : {}),
    cache: resolve(spec.cache ?? process.env.ICODE_NPM_CACHE ?? '.demo-data/npm-cache'),
    ...(token ? { token } : {}), ...(spec.noProxy ?? process.env.NO_PROXY ? { noProxy: spec.noProxy ?? process.env.NO_PROXY } : {}),
    ...(githubOidcToken ? { githubOidcToken } : {}), observe } }
}
