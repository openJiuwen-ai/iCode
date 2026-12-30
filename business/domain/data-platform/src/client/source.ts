// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AccountCommand } from '@icode-teams/plugin-sdk/foundation/identity'
import type { AuthState, DependencyEntry, ServerState } from '../contract.js'
import { withAvailability } from './dependencies.js'


export interface DependencyInputs {
  auth: { state: AuthState; detail?: string }
  server: ServerState
  sessionsRoot?: string
  gitRepositories: number
  hooksInstalled: boolean
  businessUrl?: string
  drainScheduled: boolean
  obsEndpoint: { state: 'unknown' | 'reachable' | 'unreachable'; detail?: string }
}

export interface AuthProbe {
  state: AuthState
  detail?: string
}

export class ExternalBoundary {
  private readonly businessUrl: string | undefined

  constructor(options: { businessUrl?: string }) {
    this.businessUrl = options.businessUrl
  }

  async auth(call: CallClientPlugin | undefined): Promise<AuthProbe> {
    if (!call) return { state: 'plugin-missing', detail: '宿主未提供 callPlugin（需要 hostApi 5）' }
    if (!this.businessUrl) return { state: 'not-configured', detail: 'businessUrl 未配置，上行通道不可用' }
    const command: AccountCommand = { action: 'status' }
    try {
      const result = await call('account-access', command) as { account?: unknown } | undefined
      return result?.account ? { state: 'ready' } : { state: 'required', detail: 'account-access 未登录' }
    } catch (error) {
      return { state: 'plugin-missing', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  dependencies(inputs: DependencyInputs): DependencyEntry[] {
    const account = inputs.auth.state === 'ready'
      ? { availability: 'available' as const }
      : inputs.auth.state === 'required'
        ? { availability: 'available' as const, detail: inputs.auth.detail }
        : inputs.auth.state === 'not-configured'
          ? { availability: 'unconfigured' as const, detail: inputs.auth.detail }
          : { availability: 'unavailable' as const, detail: inputs.auth.detail }
    return withAvailability({
      'core-bundle-host': { availability: 'available' },
      'client-ui-shell': { availability: 'available' },
      'managed-flush': inputs.drainScheduled
        ? { availability: 'available', detail: '受管后台调用（config.dependencies.call）已就绪：后台每 60s+抖动自动 drain' }
        : { availability: 'unavailable', detail: '宿主未提供受管后台调用（config.dependencies.call）：后台调度不可用，drain 为 trigger-only（UI/命令面手动上报仍可用）' },
      'account-access': account,
      'data-server': inputs.server === 'ready'
        ? { availability: 'available' }
        : inputs.server === 'plugin-missing'
          ? { availability: 'unavailable', detail: '服务端组件未加载' }
          : { availability: 'unavailable', detail: '服务端组件尚未成功响应过任何命令' },
      'obs-endpoint': inputs.obsEndpoint.state === 'reachable'
        ? { availability: 'available', detail: '最近一次正文直传成功' }
        : inputs.obsEndpoint.state === 'unreachable'
          ? { availability: 'unavailable', detail: inputs.obsEndpoint.detail ?? '正文直传不可达（索引上报不受影响，队列保留待重试）' }
          : { availability: 'unconfigured', detail: inputs.obsEndpoint.detail ?? '尚未进行过正文直传：OBS endpoint 由服务端签发的上传票据给出，可达性以首次直传结果为准' },
      'icode-sessions': inputs.sessionsRoot
        ? { availability: 'available', detail: '已配置采集范围' }
        : { availability: 'unconfigured', detail: '会话根未配置，不猜测路径、不扫描用户主目录' },
      'icode-hooks': inputs.hooksInstalled
        ? { availability: 'available', detail: 'hook-management 账本已登记本插件条目' }
        : { availability: 'unconfigured', detail: '尚未登记 iCode hook（经 hook-management；可能未探测到 iCode 安装绑定或未开启授权）' },
      git: inputs.gitRepositories
        ? { availability: 'available', detail: `观察到的仓库数：${inputs.gitRepositories}` }
        : { availability: 'unconfigured', detail: '尚未观察到任何仓库（采集范围与仓库绑定尚未建立）' },
      filesystem: { availability: 'available' },
      'kernel-lock': { availability: 'unavailable', detail: '本版本未实现锁 helper，status 报 lock: unsupported' },
      'business-origin': this.businessUrl
        ? { availability: 'available', detail: this.businessUrl }
        : { availability: 'unconfigured', detail: 'businessUrl 未配置' },
      'queue-medium': { availability: 'available', detail: '文件型队列（dataDir 内自实现）' },
    })
  }
}
