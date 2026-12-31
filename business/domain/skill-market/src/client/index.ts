// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { AuthProviderState, LoginResult } from '@icode-teams/plugin-sdk/foundation/auth'
import { SKILL_MARKET_SOURCE_KEY, checkedSkillMarketCommand, type SkillListResult } from '../contract.js'
import { downloadSkillArtifact, fetchSkillDetail, fetchSkillDownloadLink, fetchSkillLatestVersion, mapSkillEntry, querySkills, type SkillInvoke } from './upstream.js'
import { embeddedSkillArtifact, mapSkillPackage } from './map.js'
import { skillMarketCache } from './cache.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export default async function skillMarket(ctx: Context, _config: ClientPluginConfig) {
  const cache = skillMarketCache()
  const unavailable = (error: unknown): SkillListResult => ({ state: 'unavailable', message: error instanceof Error ? error.message : String(error) })
  const unreachableText = (message: string): string =>
    /cert|tls|ssl/i.test(message) ? '无法连接企业市场：服务器证书不受本机信任，请联系管理员'
      : /timeout|timed out/i.test(message) ? '无法连接企业市场：连接超时，请检查网络后重试'
        : '无法连接企业市场：网络不可达，请检查网络后重试'
  const describeLoginFailure = (error: unknown): string => {
    const message = error instanceof Error ? error.message : String(error)
    if (/token endpoint rejected the credentials \(401\)|invalid-credentials/i.test(message)) return '账号或密码错误，请重新输入'
    if (/auth endpoint unreachable|upstream-unavailable/i.test(message)) return unreachableText(message)
    return message
  }
  ctx.provide('skill-market', {
    version, health: () => true,
    async call(input: unknown, call?: CallClientPlugin) {
      const command = checkedSkillMarketCommand(input)
      if (!call) throw new Error('跨插件调用不可用')
      const describeAuthFailure = (error: unknown): Error & { code?: string } => {
        const message = error instanceof Error ? error.message : String(error)
        if (/unknown auth source/.test(message)) return new Error('管理员尚未配置企业市场认证源')
        if (/login is required|rejected the credential|requires the credentials from this session|invalid-credentials/i.test(message)) return Object.assign(new Error('访问企业市场需要部门账号登录'), { code: 'market-unauthenticated' })
        if (/auth endpoint unreachable|upstream-unavailable/i.test(message)) return Object.assign(new Error(unreachableText(message)), { code: 'market-unreachable' })
        return error instanceof Error ? error : new Error(message)
      }
      const invoke: SkillInvoke = async request => {
        try {
          return await call('auth-management', { action: 'invoke', sourceKey: SKILL_MARKET_SOURCE_KEY, request }) as { status: number; body: unknown }
        } catch (error) {
          throw describeAuthFailure(error)
        }
      }
      if (command.action === 'market.login') {
        try {
          await call('auth-management', { action: 'login', sourceKey: SKILL_MARKET_SOURCE_KEY, input: { account: command.account, password: command.password } })
        } catch (error) {
          throw new Error(describeLoginFailure(error))
        }
        cache.clear()
        return { status: 'authenticated' }
      }
      if (command.action === 'market.list') {
        const listed = await call('auth-management', { action: 'list' }) as { providers?: AuthProviderState[]; sourcesUnavailable?: string }
        if (listed.sourcesUnavailable) return { state: 'unavailable', message: listed.sourcesUnavailable } satisfies SkillListResult
        let provider = listed.providers?.find(item => item.id === SKILL_MARKET_SOURCE_KEY)
        if (!provider) return { state: 'not-configured', message: '管理员尚未配置企业市场认证源' } satisfies SkillListResult
        if (provider.status === 'anonymous' || provider.status === 'credentials-invalid') return { state: 'unauthenticated', message: provider.status === 'credentials-invalid' ? '部门账号密码已失效，请重新登录' : '访问企业市场需要部门账号登录' } satisfies SkillListResult
        if (provider.status === 'expired') {
          try {
            provider = (await call('auth-management', { action: 'refresh', sourceKey: SKILL_MARKET_SOURCE_KEY }) as LoginResult).state
          } catch (error) {
            const failure = describeAuthFailure(error)
            if (failure.code === 'market-unauthenticated') return { state: 'unauthenticated', message: failure.message } satisfies SkillListResult
            return unavailable(failure)
          }
        }
        const page = command.page ?? 1, pageSize = command.pageSize ?? 12
        const key = JSON.stringify([provider.subject?.userId, provider.expiresAt, command.keyword ?? '', page, pageSize])
        const hit = cache.get<SkillListResult>(key)
        if (hit) return hit
        try {
          const { records, total } = await querySkills(invoke, { keyword: command.keyword, page, pageSize })
          const items = records.map(mapSkillEntry).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
          const result: SkillListResult = { state: 'ok', items, page, pageSize, total }
          cache.set(key, result)
          return result
        } catch (error) {
          if ((error as { code?: string }).code === 'market-unauthenticated') return { state: 'unauthenticated', message: (error as Error).message } satisfies SkillListResult
          return unavailable(error)
        }
      }
      if (command.action === 'market.entry') {
        const version = await fetchSkillLatestVersion(invoke, command.skillId, command.id)
        return { version }
      }
      const detail = await fetchSkillDetail(invoke, command.id, command.version)
      const embedded = embeddedSkillArtifact(detail)
      if (embedded?.kind === 'body') return mapSkillPackage(detail, embedded.bytes)
      const url = embedded?.kind === 'url' ? embedded.url : await fetchSkillDownloadLink(invoke, command.id, [detail.version, detail.latestVersion].find((value): value is string => typeof value === 'string' && value.length > 0) ?? '')
      const artifact = await downloadSkillArtifact(url)
      return mapSkillPackage(detail, artifact)
    },
  })
}
