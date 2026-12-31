// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GitAiInstallerConfig, GitAiInstallerPlatform } from './contract.js'

export function platformOf(platform: NodeJS.Platform): GitAiInstallerPlatform | undefined {
  if (platform === 'win32' || platform === 'darwin' || platform === 'linux') return platform
  return undefined
}

export function checkedGitAiInstallerUrl(urlValue: string): string | undefined {
  let url: URL
  try {
    url = new URL(urlValue)
  } catch {
    return `安装脚本地址不是合法 URL：${urlValue}`
  }
  if (url.protocol === 'https:') return undefined
  if (url.protocol === 'file:') return isAbsolute(fileURLToPath(url)) ? undefined : `安装脚本 file URL 必须是绝对路径：${urlValue}`
  if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) return undefined
  return `安装脚本只接受 HTTPS、本机回环 HTTP 或 file: 地址：${urlValue}`
}

export function checkedGitAiInstallerResponse(value: unknown): GitAiInstallerConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('服务端返回的 Git AI 安装配置不是对象')
  const record = value as Record<string, unknown>
  const profile = record.profile
  if (profile !== 'external' && profile !== 'internal') throw new Error(`服务端返回的 Git AI 安装方式非法：${String(profile)}`)
  if (typeof record.available !== 'boolean') throw new Error('服务端返回的 Git AI 安装可用性不是布尔值')
  const scriptUrl = typeof record.scriptUrl === 'string' && record.scriptUrl ? record.scriptUrl : undefined
  const detail = typeof record.detail === 'string' && record.detail ? record.detail : undefined
  if (!record.available) {
    return {
      profile,
      available: false,
      ...(scriptUrl === undefined ? {} : { scriptUrl }),
      ...(detail === undefined ? {} : { detail }),
    }
  }
  if (scriptUrl === undefined) return { profile, available: false, detail: '服务端未提供 Git AI 安装脚本地址' }
  const checked = checkedGitAiInstallerUrl(scriptUrl)
  return checked === undefined
    ? { profile, available: true, scriptUrl }
    : { profile, available: false, scriptUrl, detail: checked }
}
