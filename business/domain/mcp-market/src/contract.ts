// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'

export const MARKET_SOURCE_KEY = 'mcp-market'

export interface MarketEntry {
  id: string
  publisherId: string
  name: string
  description?: string
  version: string
  publisher?: string
  updatedAt?: string
}

export type MarketListResult =
  | { state: 'ok'; items: MarketEntry[]; page: number; pageSize: number; total: number }
  | { state: 'not-configured' | 'unauthenticated' | 'unavailable'; message: string }

export interface MarketPackage { bundle: ResourcePackage; version: string }

export type McpMarketCommand =
  | { action: 'market.list'; keyword?: string; page?: number; pageSize?: number }
  | { action: 'market.login'; account: string; password: string }
  | { action: 'package.fetch'; id: string; publisherId: string; version?: string }

const text = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
export function checkedMarketCommand(value: unknown): McpMarketCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效市场请求')
  const command = value as McpMarketCommand
  if (command.action === 'market.list') {
    if (command.keyword !== undefined && (typeof command.keyword !== 'string' || command.keyword.length > 50)) throw new Error('搜索词不超过 50 字符')
    if (command.page !== undefined && (!Number.isInteger(command.page) || command.page < 1)) throw new Error('无效分页参数')
    if (command.pageSize !== undefined && (!Number.isInteger(command.pageSize) || command.pageSize < 1 || command.pageSize > 200)) throw new Error('无效分页参数')
    return { action: 'market.list', ...(command.keyword ? { keyword: command.keyword } : {}), ...(command.page ? { page: command.page } : {}), ...(command.pageSize ? { pageSize: command.pageSize } : {}) }
  }
  if (command.action === 'market.login') {
    if (!text(command.account, 128) || !text(command.password, 256)) throw new Error('请输入部门账号和密码')
    return { action: 'market.login', account: command.account, password: command.password }
  }
  if (command.action === 'package.fetch') {
    if (!text(command.id, 160)) throw new Error('无效市场条目')
    if (!text(command.publisherId, 64)) throw new Error('无效市场条目发布者')
    if (command.version !== undefined && !text(command.version, 64)) throw new Error('无效版本号')
    return { action: 'package.fetch', id: command.id, publisherId: command.publisherId, ...(command.version ? { version: command.version } : {}) }
  }
  throw new Error('不支持的市场命令')
}
