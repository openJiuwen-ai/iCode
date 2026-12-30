// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const legacyClientInstallPlatforms = ['darwin-arm64', 'linux-x64', 'win32-x64'] as const
const linuxArm64Platforms = [...legacyClientInstallPlatforms, 'linux-arm64'] as const

export const clientInstallPlatforms = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'] as const
export type ClientInstallPlatform = typeof clientInstallPlatforms[number]

export const clientBootstrapPlatforms = clientInstallPlatforms
export type ClientBootstrapPlatform = typeof clientBootstrapPlatforms[number]

export function hasValidClientBootstrapPlatforms(platforms: readonly string[]): boolean {
  return [legacyClientInstallPlatforms, linuxArm64Platforms, clientBootstrapPlatforms].some(expected =>
    platforms.length === expected.length && expected.every(platform => platforms.includes(platform)))
}

export const hasValidClientRuntimePlatforms = hasValidClientBootstrapPlatforms

export function clientBootstrapArchiveNames(platform: ClientBootstrapPlatform, files: Record<string, unknown>) {
  const app = (platform === 'linux-x64' || platform === 'linux-arm64') && Object.hasOwn(files, 'app.tar.gz') ? 'app.tar.gz' : 'app.zip'
  const node = platform === 'win32-x64' ? 'runtime.zip' : 'runtime.tar.gz'
  const names = [app, node, 'SHA256SUMS.txt']
  if (Object.keys(files).sort().join() !== [...names].sort().join()) throw new Error('invalid bootstrap transport layout')
  return { app, node, names }
}
export interface ClientInstallPolicy {
  default: boolean
  platforms?: ClientInstallPlatform[]
  capabilities: string[]
}
export interface ClientBootstrapContract {
  hostApis: string[]
  requiredCapabilities: string[]
  requiredRuntimes: string[]
}

export const clientBootstrapContract: ClientBootstrapContract = {
  hostApis: ['2', '3', '4', '5', '6', 'skill-v1'],
  requiredCapabilities: ['account', 'groups', 'agents', 'chrys', 'auth', 'workflow'],
  requiredRuntimes: [],
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown, nonempty = false): value is string[] => Array.isArray(value) && (!nonempty || value.length > 0)
  && value.every(item => typeof item === 'string' && /^[a-z0-9][a-z0-9.-]{0,127}$/.test(item)) && new Set(value).size === value.length

export function checkedClientInstallPolicy(value: unknown): ClientInstallPolicy {
  if (!record(value) || !['capabilities,default', 'capabilities,default,platforms'].includes(Object.keys(value).sort().join())
    || typeof value.default !== 'boolean' || !strings(value.capabilities)) throw new Error('invalid client install policy')
  const policy = { default: value.default, capabilities: [...value.capabilities] }
  if (!Object.hasOwn(value, 'platforms')) return policy
  if (!strings(value.platforms, true) || value.platforms.some(platform => !clientInstallPlatforms.includes(platform as ClientInstallPlatform))) throw new Error('invalid client install policy')
  return { default: policy.default, platforms: [...value.platforms] as ClientInstallPlatform[], capabilities: policy.capabilities }
}

export function clientInstallSupportsPlatform(policy: ClientInstallPolicy, platform: string): boolean {
  const platforms = checkedClientInstallPolicy(policy).platforms ?? clientInstallPlatforms
  return platforms.some(target => target === platform || target.startsWith(`${platform}-`))
}

export function checkedClientBootstrapContract(value: unknown): ClientBootstrapContract {
  if (!record(value) || Object.keys(value).sort().join() !== 'hostApis,requiredCapabilities,requiredRuntimes'
    || !strings(value.hostApis, true) || !strings(value.requiredCapabilities, true) || !strings(value.requiredRuntimes)) throw new Error('invalid client bootstrap contract')
  return { hostApis: [...value.hostApis], requiredCapabilities: [...value.requiredCapabilities], requiredRuntimes: [...value.requiredRuntimes] }
}
