// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ClientEnvironmentValues {
  serverUrl: string
  businessUrl: string
}

export interface ClientRuntimeEnvironment {
  editable: boolean
  active: ClientEnvironmentValues
  profile: string
  ports: { core: number; daemon: number; gateway: number }
  installRoot?: string
  dataDir?: string
  deviceBound: boolean
}

export interface ClientEnvironmentState extends ClientRuntimeEnvironment { saved: ClientEnvironmentValues; restartRequired: boolean }

export function clientServiceOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || /\s/.test(value) || !URL.canParse(value)) throw new Error('服务地址必须是完整的 HTTPS 地址或本机 HTTP 地址')
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('服务地址必须是 HTTPS 源地址，不能包含账号、路径或查询参数；本机允许 HTTP')
  }
  return url.origin
}

export interface SavedClientConfiguration extends ClientEnvironmentValues { schema: 1 }
export function checkedConfiguration(value: unknown): SavedClientConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'businessUrl,schema,serverUrl' || (value as SavedClientConfiguration).schema !== 1) throw new Error('无效的客户端配置')
  const data = value as SavedClientConfiguration
  return { schema: 1, serverUrl: clientServiceOrigin(data.serverUrl), businessUrl: clientServiceOrigin(data.businessUrl) }
}
