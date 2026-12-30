// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  ComparedClient, ComparedInstallation, ComparedRelease, SourceComponentComparison, VersionComparisonReadState,
  VersionComparisonSnapshot, VersionSourceCollectionState,
} from '../../../../../engineering/release/contracts/version-comparison.js'

export type VersionSide = 'client' | 'server'
export type VersionTone = 'default' | 'success' | 'warning' | 'danger'
export type VersionComponent = VersionComparisonSnapshot['components'][number]
export type VersionEnvironmentServer = VersionComparisonSnapshot['environments']['dev']['server']
export type VersionSource = VersionComparisonSnapshot['source']

export interface VersionCell {
  label: string
  notes: string[]
  tone: VersionTone
}

export const maxVersionNodes = 100
export const versionBranchLimit = 200
export const versionPurposes = ['dev', 'main', 'prod'] as const

export const versionReadLabels: Record<VersionComparisonReadState['status'], string> = {
  ready: '已采集', unconfigured: '未配置', error: '查询失败',
}

export const versionIdentityLabels: Record<ComparedInstallation['identity'], string> = {
  'artifact-map': '制品身份映射', 'version-map': '版本映射', development: '开发版本', unknown: '身份未知', unreported: '未上报',
}

export const versionHealthLabels: Record<'healthy' | 'pending' | 'critical' | 'offline', string> = {
  healthy: '健康', pending: '处理中', critical: '异常', offline: '离线',
}

export const versionCollectionLabels: Record<VersionSourceCollectionState['status'], string> = {
  unconfigured: '尚未配置自动采集', idle: '等待采集', running: '正在采集', succeeded: '采集完成', failed: '采集失败',
}

const time = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value

export function checkedVersionBranch(input: string): { branch: string; error: string } {
  const branch = input.trim()
  if (!branch) return { branch: '', error: '请输入分支名称' }
  if (branch.length > versionBranchLimit) return { branch: '', error: `分支名称最多 ${versionBranchLimit} 个字符` }
  return { branch, error: '' }
}

export function toggleVersionNode(selected: readonly string[], id: string): { nodeIds: string[]; error: string } {
  if (selected.includes(id)) return { nodeIds: selected.filter(item => item !== id), error: '' }
  if (selected.length >= maxVersionNodes) return { nodeIds: [...selected], error: `最多选择${maxVersionNodes}台设备` }
  return { nodeIds: [...selected, id], error: '' }
}

export const versionReadSummary = (read: VersionComparisonReadState): string =>
  `${versionReadLabels[read.status]}${read.message ? ` · ${read.message}` : ''}`

export function versionReleaseCell(component: VersionComponent, catalog: VersionComparisonReadState['status'], formal = false): VersionCell {
  const release = formal ? component.formal : component.latest
  if (!release) return catalog === 'ready'
    ? { label: formal ? '暂无正式发布' : '暂无制品', notes: [], tone: 'default' }
    : { label: '制品来源不可用', notes: [], tone: 'danger' }
  return {
    label: release.version,
    notes: [release.source?.commit ? `构建 ${release.source.commit.slice(0, 8)}` : '构建 commit 未知'],
    tone: 'default',
  }
}

export function versionCodeCell(component: VersionComponent, source: VersionSource): VersionCell {
  const comparison = component.comparison
  if (source.status !== 'ready' || !comparison) {
    return { label: '无法比较', notes: [source.message ?? '该组件尚未取得完整构建输入比较'], tone: 'default' }
  }
  if (comparison.status === 'same') {
    return { label: '构建输入一致', notes: ['完整构建输入没有变化'], tone: 'success' }
  }
  return {
    label: '构建输入有变化',
    notes: [comparison.changedFiles.length ? `${comparison.changedFiles.length} 个文件变化` : '构建输入摘要有变化，未定位到文件差异'],
    tone: 'warning',
  }
}

export function versionInstallationCell(
  read: VersionEnvironmentServer, componentId: string, options: { offline?: boolean; full?: boolean } = {},
): VersionCell {
  if (read.status !== 'ready') {
    return { label: versionReadLabels[read.status], notes: read.message ? [read.message] : [], tone: read.status === 'error' ? 'danger' : 'default' }
  }
  const installed = read.components.find(item => item.componentId === componentId)
  if (!installed) return { label: '未上报', notes: [], tone: 'default' }
  const notes: string[] = []
  if (installed.identity === 'development') notes.push('开发版本 · commit 无法确定')
  else if (installed.commit) {
    notes.push(`${versionIdentityLabels[installed.identity]} ${options.full ? installed.commit : installed.commit.slice(0, 8)}`)
  } else notes.push(installed.identity === 'unreported' ? '未上报版本身份' : 'commit 未知')
  if (installed.message) notes.push(installed.message)
  if (options.offline || installed.health === 'offline') notes.push('离线 · 仅代表最后上报')
  else if (installed.health) notes.push(versionHealthLabels[installed.health])
  const tone: VersionTone = options.offline ? 'default'
    : installed.health === 'critical' ? 'danger' : installed.health === 'healthy' ? 'success' : 'default'
  return { label: installed.version ?? '版本未知', notes, tone }
}

export interface VersionDevices {
  status: VersionComparisonReadState['status']
  message?: string
  available: Array<Omit<ComparedClient, 'components'>>
  selected: ComparedClient[]
  missing: string[]
}

export function versionDevices(snapshot: VersionComparisonSnapshot): VersionDevices {
  const clients = snapshot.environments[snapshot.currentPurpose].clients
  return { status: clients.status, ...(clients.message ? { message: clients.message } : {}), available: clients.available, selected: clients.selected, missing: clients.missingNodeIds }
}

export function versionDeviceCells(snapshot: VersionComparisonSnapshot, componentId: string, full = false): Array<{ id: string; hostname: string; missing: boolean; cell: VersionCell }> {
  const devices = versionDevices(snapshot)
  if (devices.status !== 'ready') {
    return [{ id: '', hostname: '', missing: false, cell: { label: versionReadLabels[devices.status], notes: devices.message ? [devices.message] : [], tone: devices.status === 'error' ? 'danger' : 'default' } }]
  }
  const cells = devices.selected.map(node => ({
    id: node.id, hostname: node.hostname, missing: false,
    cell: versionInstallationCell({ status: 'ready', collectedAt: snapshot.collectedAt, components: node.components }, componentId,
      { offline: node.health === 'offline', full }),
  }))
  for (const id of devices.missing) {
    cells.push({ id, hostname: id, missing: true, cell: { label: '设备不在当前实例名单中', notes: [], tone: 'warning' } })
  }
  return cells
}

export function versionSideComponents(snapshot: VersionComparisonSnapshot, side: VersionSide): { rows: VersionComponent[]; tools: VersionComponent[] } {
  return {
    rows: snapshot.components.filter(component => component.role === side),
    tools: snapshot.components.filter(component => component.role === 'tool'),
  }
}

export const versionDiffRows = (rows: VersionComponent[], onlyDiff: boolean): VersionComponent[] =>
  onlyDiff ? rows.filter(component => component.comparison?.status !== 'same') : rows

export function versionErrors(snapshot: VersionComparisonSnapshot, side: VersionSide): string[] {
  const reads: VersionComparisonReadState[] = side === 'client'
    ? [snapshot.catalog, snapshot.source, snapshot.environments[snapshot.currentPurpose].clients]
    : [snapshot.catalog, snapshot.source, ...versionPurposes.map(purpose => snapshot.environments[purpose].server)]
  const errors = reads.filter(read => read.status === 'error').map(read => read.message ?? '来源查询失败')
  if (snapshot.collection.status === 'failed') errors.push(snapshot.collection.message ?? '源码采集失败')
  return errors
}

export interface VersionCollectionView {
  label: string
  detail: string
  disabled: boolean
  pollMs: number
}

export function versionCollectionView(collection: VersionSourceCollectionState | undefined): VersionCollectionView {
  if (!collection) return { label: '正在读取采集配置…', detail: '', disabled: true, pollMs: 0 }
  const detail = [
    collection.automaticBranch ? `自动分支 ${collection.automaticBranch}` : '',
    collection.intervalMs ? `每 ${Math.round(collection.intervalMs / 60_000)} 分钟` : '',
    collection.finishedAt ? `完成于 ${time(collection.finishedAt)}` : '',
    collection.message ?? '',
  ].filter(Boolean).join(' · ')
  return {
    label: collection.branch ? `${versionCollectionLabels[collection.status]} ${collection.branch}` : versionCollectionLabels[collection.status],
    detail,
    disabled: collection.status === 'unconfigured' || collection.status === 'running',
    pollMs: collection.status === 'running' ? 2_000 : 0,
  }
}

export const versionCollectEnabled = (collection: VersionSourceCollectionState | undefined, busy: boolean): boolean =>
  Boolean(collection) && !busy && !versionCollectionView(collection).disabled

export const versionReleaseIdentity = (release?: ComparedRelease): string[] => release
  ? [
    `版本 ${release.version}`,
    `SHA-256 ${release.sha256}`,
    release.source?.commit ? `构建 commit ${release.source.commit}` : '构建 commit 未知',
    ...(release.builtAt ? [`构建时间 ${release.builtAt}`] : []),
  ]
  : ['未取得制品']

export const versionBaselineLines = (comparison?: SourceComponentComparison): string[] => comparison
  ? [`版本 ${comparison.baseline.version}`, `commit ${comparison.baseline.commit}`, `制品 SHA-256 ${comparison.baseline.sha256}`]
  : []

export const versionInputLines = (comparison?: SourceComponentComparison): string[] => comparison
  ? [`目标 ${comparison.inputSha256}`, `基准 ${comparison.baselineInputSha256}`]
  : []

export function versionChangedFiles(component: VersionComponent, source: VersionSource): { files: string[]; note: string } {
  const comparison = component.comparison
  if (source.status !== 'ready' || !comparison) return { files: [], note: '尚未取得完整构建输入比较' }
  if (comparison.status === 'same') return { files: [], note: '完整构建输入没有变化' }
  if (!comparison.changedFiles.length) return { files: [], note: '构建输入摘要有变化，未定位到文件差异' }
  return { files: comparison.changedFiles, note: '' }
}
