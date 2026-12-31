// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerPluginScm } from '@icode-teams/plugin-sdk/host'
import { normalizeCodehubApiBase, type ScmProvider } from '@icode-teams/plugin-sdk/host/scm'
import type { ScmSystem } from '../contract.js'
import { legacyConnectorKeyId, type ScmTokenKeyConfig } from './pat-crypto.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }

export interface ScmProviderPolicy {
  readonly id: ScmProvider
  readonly displayName: string
  readonly allowMissingIssueBody: boolean
  rawConfig(scm: ServerPluginScm | undefined): ScmTokenKeyConfig | undefined
  requireKeyConfig(scm: ServerPluginScm | undefined, unavailableMessage?: string): ScmTokenKeyConfig
  systemDescriptor(scm: ServerPluginScm | undefined): ScmSystem | undefined
  resolveInstance(scm: ServerPluginScm | undefined, value: unknown, options?: { allowUndefined?: boolean; allowChanged?: boolean }): string
  repositoryHost(instance: string): string
  validRepositoryFullPath(fullPath: string): boolean
  configuredPath(instance: string, identity: string): string
  usesIssueEndpointForSource(kind: 'issue' | 'pull-request'): boolean
}

const DEFAULT_GITHUB_API_BASE = 'https://api.github.com'
const DEFAULT_GITCODE_API_BASE = 'https://api.gitcode.com/api/v5'

const fixedInstanceOf = (config: { apiBase?: string } | undefined, defaultBase: string, invalidCode: string): string => {
  let base: URL
  try { base = new URL(config?.apiBase ?? defaultBase) } catch { return fail(503, invalidCode) }
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) fail(503, invalidCode)
  return base.href.replace(/\/+$/, '')
}

const githubInstanceOf = (config: { apiBase?: string } | undefined): string =>
  fixedInstanceOf(config, DEFAULT_GITHUB_API_BASE, 'github-invalid-host-configuration')

const gitcodeInstanceOf = (config: { apiBase?: string } | undefined): string =>
  fixedInstanceOf(config, DEFAULT_GITCODE_API_BASE, 'gitcode-invalid-host-configuration')

const codehubConfigOf = (scm: ServerPluginScm | undefined): { tokenEncryptionKey: string; allowedHosts: string[]; allowLoopback: boolean } => {
  const config = scm?.codehub
  if (!config?.tokenEncryptionKey || !Array.isArray(config.allowedHosts) || config.allowedHosts.length === 0) return fail(503, 'connection-system-unavailable')
  return { tokenEncryptionKey: config.tokenEncryptionKey, allowedHosts: config.allowedHosts, allowLoopback: config.allowLoopbackInstance === true }
}

const PLAIN_SEGMENT = /^[A-Za-z0-9_.-]+$/
const isPlainSegment = (part: string): boolean => PLAIN_SEGMENT.test(part) && part !== '.' && part !== '..'

const configuredPathBySegments = (host: string, identity: string, validLength: (count: number) => boolean): string => {
  const match = /^([^/]+)\/(.+)$/.exec(identity)
  const segments = match?.[2].split('/') ?? []
  if (!match || match[1].toLowerCase() !== host.toLowerCase() || !validLength(segments.length) || segments.some(part => !isPlainSegment(part))) {
    fail(422, '当前连接不支持项目配置的代码平台，请检查项目仓库地址')
  }
  return match![2]
}

const githubPolicy: ScmProviderPolicy = {
  id: 'github',
  displayName: 'GitHub',
  allowMissingIssueBody: false,
  rawConfig: scm => scm?.github,
  requireKeyConfig(scm, unavailableMessage = 'connection-system-unavailable') {
    const key = scm?.github?.tokenEncryptionKey
    if (!key) return fail(503, unavailableMessage)
    return { tokenEncryptionKey: key, keyId: legacyConnectorKeyId('github') }
  },
  systemDescriptor(scm) {
    if (!scm?.github?.tokenEncryptionKey) return undefined
    return { provider: 'github', name: 'GitHub', instance: githubInstanceOf(scm.github) }
  },
  resolveInstance(scm, value, options = {}) {
    const instance = githubInstanceOf(scm?.github)
    if (options.allowUndefined && value === undefined) return instance
    return value === instance ? instance : fail(409, 'connection-instance-changed')
  },
  repositoryHost: instance => (instance === DEFAULT_GITHUB_API_BASE ? 'github.com' : new URL(instance).host),
  validRepositoryFullPath(fullPath) {
    const segments = fullPath.split('/')
    return segments.length === 2 && segments.every(part => Boolean(part) && !/\s/.test(part))
  },
  configuredPath(instance, identity) {
    return configuredPathBySegments(this.repositoryHost(instance), identity, count => count === 2)
  },
  usesIssueEndpointForSource: () => true,
}

const codehubPolicy: ScmProviderPolicy = {
  id: 'codehub',
  displayName: 'CodeHub',
  allowMissingIssueBody: true,
  rawConfig: scm => scm?.codehub,
  requireKeyConfig(scm, unavailableMessage = 'connection-system-unavailable') {
    const key = scm?.codehub?.tokenEncryptionKey
    if (!key) return fail(503, unavailableMessage)
    return { tokenEncryptionKey: key, keyId: legacyConnectorKeyId('codehub') }
  },
  systemDescriptor(scm) {
    const codehub = scm?.codehub
    if (!codehub?.tokenEncryptionKey || !Array.isArray(codehub.allowedHosts) || codehub.allowedHosts.length === 0) return undefined
    return { provider: 'codehub', name: 'CodeHub', instance: '', userConfigurableInstance: true, allowedHosts: [...codehub.allowedHosts] }
  },
  resolveInstance(scm, value, options = {}) {
    const config = codehubConfigOf(scm)
    const resolution = normalizeCodehubApiBase(value as string, config.allowedHosts, { allowLoopback: config.allowLoopback })
    if (resolution.ok) return resolution.apiBase
    return options.allowChanged ? fail(409, 'connection-instance-changed') : fail(resolution.status, resolution.code)
  },
  repositoryHost: instance => new URL(instance).host,
  validRepositoryFullPath(fullPath) {
    const segments = fullPath.split('/')
    return segments.length >= 2 && segments.every(part => Boolean(part))
  },
  configuredPath(instance, identity) {
    return configuredPathBySegments(this.repositoryHost(instance), identity, count => count >= 2)
  },
  usesIssueEndpointForSource: kind => kind === 'issue',
}

const gitcodePolicy: ScmProviderPolicy = {
  id: 'gitcode',
  displayName: 'GitCode',
  allowMissingIssueBody: true,
  rawConfig: scm => scm?.gitcode,
  requireKeyConfig(scm, unavailableMessage = 'connection-system-unavailable') {
    const key = scm?.gitcode?.tokenEncryptionKey
    if (!key) return fail(503, unavailableMessage)
    return { tokenEncryptionKey: key, keyId: legacyConnectorKeyId('gitcode') }
  },
  systemDescriptor(scm) {
    if (!scm?.gitcode?.tokenEncryptionKey) return undefined
    return { provider: 'gitcode', name: 'GitCode', instance: gitcodeInstanceOf(scm.gitcode) }
  },
  resolveInstance(scm, value, options = {}) {
    const instance = gitcodeInstanceOf(scm?.gitcode)
    if (options.allowUndefined && value === undefined) return instance
    return value === instance ? instance : fail(409, 'connection-instance-changed')
  },
  repositoryHost: instance => (instance === DEFAULT_GITCODE_API_BASE ? 'gitcode.com' : new URL(instance).host),
  validRepositoryFullPath(fullPath) {
    const segments = fullPath.split('/')
    return segments.length === 2 && segments.every(part => Boolean(part) && !/\s/.test(part))
  },
  configuredPath(instance, identity) {
    return configuredPathBySegments(this.repositoryHost(instance), identity, count => count === 2)
  },
  usesIssueEndpointForSource: kind => kind === 'issue',
}

const POLICIES: Readonly<Record<ScmProvider, ScmProviderPolicy>> = {
  github: githubPolicy,
  codehub: codehubPolicy,
  gitcode: gitcodePolicy,
}

export const SCM_PROVIDERS: readonly ScmProvider[] = ['github', 'codehub', 'gitcode']

export const providerPolicyOf = (provider: ScmProvider): ScmProviderPolicy => POLICIES[provider]
export const allProviderPolicies = (): readonly ScmProviderPolicy[] => SCM_PROVIDERS.map(id => POLICIES[id])
