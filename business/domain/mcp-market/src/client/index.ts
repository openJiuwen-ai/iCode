// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { AuthProviderState, LoginResult } from '@icode-teams/plugin-sdk/foundation/auth'
import { MARKET_SOURCE_KEY, checkedMarketCommand, type MarketEntry, type MarketListResult } from '../contract.js'
import { fetchMcpDetail, queryMcps, type MarketInvoke } from './upstream.js'
import { mapMarketEntry, mapMarketPackage } from './map.js'
import { marketCache } from './cache.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export default async function mcpMarket(ctx: Context, _config: ClientPluginConfig) {
  const cache = marketCache()
  const unavailable = (error: unknown): MarketListResult => ({ state: 'unavailable', message: error instanceof Error ? error.message : String(error) })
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
  ctx.provide('mcp-market', {
    version, health: () => true,
    async call(input: unknown, call?: CallClientPlugin) {
      const command = checkedMarketCommand(input)
      if (!call) throw new Error('跨插件调用不可用')
      const describeAuthFailure = (error: unknown): Error & { code?: string } => {
        const message = error instanceof Error ? error.message : String(error)
        if (/unknown auth source/.test(message)) return new Error('管理员尚未配置企业市场认证源')
        if (/login is required|rejected the credential|requires the credentials from this session|invalid-credentials/i.test(message)) return Object.assign(new Error('访问企业市场需要部门账号登录'), { code: 'market-unauthenticated' })
        if (/auth endpoint unreachable|upstream-unavailable/i.test(message)) return Object.assign(new Error(unreachableText(message)), { code: 'market-unreachable' })
        return error instanceof Error ? error : new Error(message)
      }
      const invoke: MarketInvoke = async request => {
        try {
          return await call('auth-management', { action: 'invoke', sourceKey: MARKET_SOURCE_KEY, request }) as { status: number; body: unknown }
        } catch (error) {
          throw describeAuthFailure(error)
        }
      }
      if (command.action === 'market.login') {
        try {
          await call('auth-management', { action: 'login', sourceKey: MARKET_SOURCE_KEY, input: { account: command.account, password: command.password } })
        } catch (error) {
          throw new Error(describeLoginFailure(error))
        }
        cache.clear()
        return { status: 'authenticated' }
      }
      if (command.action === 'market.list') {
        const listed = await call('auth-management', { action: 'list' }) as { providers?: AuthProviderState[]; sourcesUnavailable?: string }
        if (listed.sourcesUnavailable) return { state: 'unavailable', message: listed.sourcesUnavailable } satisfies MarketListResult
        let provider = listed.providers?.find(item => item.id === MARKET_SOURCE_KEY)
        if (!provider) return { state: 'not-configured', message: '管理员尚未配置企业市场认证源' } satisfies MarketListResult
        if (provider.status === 'anonymous' || provider.status === 'credentials-invalid') return { state: 'unauthenticated', message: provider.status === 'credentials-invalid' ? '部门账号密码已失效，请重新登录' : '访问企业市场需要部门账号登录' } satisfies MarketListResult
        if (provider.status === 'expired') {
          try {
            provider = (await call('auth-management', { action: 'refresh', sourceKey: MARKET_SOURCE_KEY }) as LoginResult).state
          } catch (error) {
            const failure = describeAuthFailure(error)
            if (failure.code === 'market-unauthenticated') return { state: 'unauthenticated', message: failure.message } satisfies MarketListResult
            return unavailable(failure)
          }
        }
        const page = command.page ?? 1, pageSize = command.pageSize ?? 12
        const key = JSON.stringify([provider.subject?.userId, provider.expiresAt, command.keyword ?? '', page, pageSize])
        const hit = cache.get<MarketListResult>(key)
        if (hit) return hit
        try {
          const { records, total } = await queryMcps(invoke, { keyword: command.keyword, page, pageSize })
          const items = records.map(mapMarketEntry).filter((entry): entry is MarketEntry => entry !== undefined)
          const result: MarketListResult = { state: 'ok', items, page, pageSize, total }
          cache.set(key, result)
          return result
        } catch (error) {
          if ((error as { code?: string }).code === 'market-unauthenticated') return { state: 'unauthenticated', message: (error as Error).message } satisfies MarketListResult
          return unavailable(error)
        }
      }
      const detail = await fetchMcpDetail(invoke, command.id, command.publisherId, command.version)
      return mapMarketPackage(detail)
    },
  })
}
