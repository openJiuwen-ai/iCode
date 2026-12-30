// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GitAiInstallerConfig, GitAiInstallerPlatform } from '../contract.js'
import { checkedGitAiInstallerUrl } from '../git-ai-installer.js'

export const EXTERNAL_GIT_AI_INSTALL_URL = {
  darwin: 'https://usegitai.com/install.sh',
  linux: 'https://usegitai.com/install.sh',
  win32: 'https://usegitai.com/install.ps1',
} as const

export type GitAiInstallerEnvironment = Readonly<Record<string, string | undefined>>

const PROFILE_ENV = 'ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE'
const SCRIPT_URL_ENV: Record<GitAiInstallerPlatform, string> = {
  darwin: 'ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_DARWIN',
  linux: 'ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX',
  win32: 'ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_WIN32',
}

const envValue = (environment: GitAiInstallerEnvironment, name: string): string | undefined => {
  const configured = environment[name]?.trim()
  return configured ? configured : undefined
}

export function checkedGitAiInstallerPlatform(value: unknown): GitAiInstallerPlatform {
  if (value === 'win32' || value === 'darwin' || value === 'linux') return value
  throw Object.assign(new Error('platform 只能是 win32、darwin 或 linux'), { status: 400 })
}

export function resolveServerGitAiInstallerConfig(
  platform: GitAiInstallerPlatform,
  environment: GitAiInstallerEnvironment = process.env,
): GitAiInstallerConfig {
  const profile = envValue(environment, PROFILE_ENV) ?? 'external'
  if (profile !== 'external' && profile !== 'internal') {
    return { profile: 'external', available: false, detail: `${PROFILE_ENV} 只能是 external 或 internal：${profile}` }
  }
  const environmentName = SCRIPT_URL_ENV[platform]
  const scriptUrl = envValue(environment, environmentName) ?? (profile === 'external' ? EXTERNAL_GIT_AI_INSTALL_URL[platform] : undefined)
  if (scriptUrl === undefined) {
    return { profile, available: false, detail: `内网安装脚本尚未配置：请设置 ${environmentName}` }
  }
  const checked = checkedGitAiInstallerUrl(scriptUrl)
  return checked === undefined
    ? { profile, available: true, scriptUrl }
    : { profile, available: false, scriptUrl, detail: checked }
}
