// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parseReleaseRequest, releaseComponentIds } from './src/release-request.js'
import { checkedFrozenRelease } from './src/release-format.js'
import type { ReleaseManifest } from './contracts/releases.js'
import type { ReleaseSource } from './contracts/releases.js'
import { checkedReleaseCombination } from './src/release-combination.js'
import type { ReleaseCombination } from './contracts/release-combination.js'
export { checkedPublicationTestExecutor } from './registry/plugins/verdaccio-teams-publish-guard/publication-test-executor.cjs'
export type { PublicationTestExecutor } from './registry/plugins/verdaccio-teams-publish-guard/publication-test-executor.cjs'

export interface Run { id: number; display_title: string }
export function releaseOutcome(status: string, conclusion: string | null): 'waiting' | 'success' {
  if (status !== 'completed') return 'waiting'
  if (conclusion === 'success') return 'success'
  throw new Error(`release ${conclusion || 'unknown'}`)
}
export function selectDispatchedRun(runs: Run[], dispatchId: string): Run | undefined {
  const matches = runs.filter(run => run.display_title === `Publish release ${dispatchId}`)
  if (matches.length > 1) throw new Error('multiple Actions runs match dispatch ID')
  return matches[0]
}
function originalSource(source: ReleaseSource): string {
  return `ref=${source.ref}; commit=${source.commit}; build=${source.buildNumber ?? 'unrecorded'}; workflow=${source.workflowUrl ?? 'unrecorded'}`
}
function publicationIdentity(value: unknown, runId: number, attempt: number): string[] {
  const result = value as { npmRegistry?: string; catalogVersion?: string; catalogRevision?: string }
  const lines = [`Actions run/attempt: ${runId}/${attempt}`]
  if (result.npmRegistry !== undefined) {
    if (!result.catalogVersion || !/^[a-f0-9]{64}$/.test(result.catalogRevision ?? '')) throw new Error('release catalog identity is incomplete')
    lines.push(`制品仓: ${result.npmRegistry}`, `目录版本: ${result.catalogVersion}`, `目录 revision: ${result.catalogRevision}`)
  }
  return lines
}
export function formatArchivedResult(value: unknown, runId: number, attempt: number, expected?: { commit: string; scope: string; channel: string }): string {
  if ((value as { schemaVersion?: unknown })?.schemaVersion === 2) {
    const result = value as { schemaVersion: 2; runId: number; attempt: number; requested: { source: { ref: string; commit: string }; scope: string; channel: string; operationKey: string; targets?: Array<{ componentId: string; version: string }> }; components: Array<{ componentId: string; version: string; status: string; release?: ReleaseManifest; stage?: string; error?: string }> }
    if (result.runId !== runId || result.attempt !== attempt || !Array.isArray(result.components) || !result.components.length && result.requested?.targets === undefined) throw new Error('component release result identity mismatch')
    const requested = result.requested
    if (!requested || !/^[a-f0-9]{40}$/.test(requested.source?.commit) || !requested.source.ref || !requested.scope || !['test', 'prod'].includes(requested.channel) || !/^[a-f0-9]{64}$/.test(requested.operationKey)) throw new Error('release request identity mismatch')
    if (expected && (requested.source.commit !== expected.commit || requested.scope !== expected.scope || requested.channel !== expected.channel)) throw new Error('release result does not match dispatched request')
    const selection = parseReleaseRequest(['--ref', requested.source.ref, '--channel', requested.channel, '--scope', requested.scope])
    if (['all', 'catalog', 'client-full', 'server-full'].includes(selection.scope)) throw new Error('component receipt cannot represent installation scope')
    const allowed = selection.scope === 'components' ? releaseComponentIds : selection.components
    if (requested.targets !== undefined && (!Array.isArray(requested.targets) || new Set(requested.targets.map(item => item.componentId)).size !== requested.targets.length
      || requested.targets.some(item => !allowed.includes(item.componentId) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.version)))) throw new Error('invalid frozen batch target list')
    const selected = requested.targets?.map(item => item.componentId) ?? allowed
    if (JSON.stringify([...selected].sort()) !== JSON.stringify(result.components.map(item => item.componentId).sort())) throw new Error('component receipt does not exactly match requested selection')
    const failed = result.components.filter(item => ['failed', 'pending', 'running'].includes(item.status)).length
    const incomplete = result.components.some(item => ['pending', 'running'].includes(item.status))
    const lines = [incomplete ? '组件发布未完成' : failed ? `组件发布${failed === result.components.length ? '失败' : '部分成功'}` : '组件发布成功', `请求范围: ${requested.scope}`, `请求源提交: ${requested.source.commit}`]
    const seen = new Set<string>()
    for (const item of result.components) {
      if (['pending', 'running'].includes(item.status)) {
        if (seen.has(item.componentId) || !item.componentId) throw new Error('invalid incomplete component result')
        seen.add(item.componentId)
        lines.push(`${item.componentId}: ${item.status}${item.stage ? ` (${item.stage})` : ''}`)
        continue
      }
      if (item.status === 'failed') {
        if (seen.has(item.componentId) || !item.componentId || !item.stage || !item.error) throw new Error('invalid failed component result')
        seen.add(item.componentId)
        lines.push(`${item.componentId}: failed (${item.stage}); ${item.error}`)
        continue
      }
      if (requested.targets && requested.targets.find(target => target.componentId === item.componentId)?.version !== item.version) throw new Error('component version differs from frozen batch target')
      if (!item.release) throw new Error('successful component result has no release')
      checkedFrozenRelease(item.release)
      if (['published', 'retained'].includes(item.status) && (item.release.source?.commit !== requested.source.commit || item.release.source.ref !== requested.source.ref)) throw new Error('published component source does not match request')
      if (seen.has(item.componentId) || item.componentId !== item.release.componentId || item.version !== item.release.version || !['published', 'reused', 'retained'].includes(item.status)) throw new Error('invalid component publication result')
      seen.add(item.componentId)
      lines.push(`${item.componentId}@${item.version}: ${item.status}; ${originalSource(item.release.source!)}; sha256=${item.release.sha256}`)
      for (const identity of publicationIdentity(item, runId, attempt).slice(1)) lines.push(`${item.componentId}: ${identity}`)
    }
    return [...lines, ...(result.components.length ? publicationIdentity(value, runId, attempt) : [`Actions run/attempt: ${runId}/${attempt}`, '构建输入无变化；没有归档新组件'])].join('\n')
  }
  const result = value as { schemaVersion: number; runId: number; attempt: number; reused: boolean; combination: ReleaseCombination;
    memberResults?: Array<{ componentId: string; version: string; status: 'published' | 'reused'; source: ReleaseSource; sha256: string }>;
    requested: { source: { ref: string; commit: string }; scope: string; channel: string; operationKey: string } }
  if (result?.schemaVersion !== 1 || result.runId !== runId || result.attempt !== attempt || typeof result.reused !== 'boolean') throw new Error('release result identity mismatch')
  const combination = checkedReleaseCombination(result.combination)
  const requested = result.requested
  if (!requested || !/^[a-f0-9]{40}$/.test(requested.source?.commit) || !requested.source.ref || !requested.scope || !['test', 'prod'].includes(requested.channel) || !/^[a-f0-9]{64}$/.test(requested.operationKey)) throw new Error('release request identity mismatch')
  if (expected && (requested.source.commit !== expected.commit || requested.scope !== expected.scope || requested.channel !== expected.channel)) throw new Error('release result does not match dispatched request')
  if (result.memberResults && (result.memberResults.length !== combination.members.length
    || new Set(result.memberResults.map(item => item.componentId)).size !== result.memberResults.length || result.memberResults.some(item => {
    const member = combination.members.find(value => value.componentId === item.componentId)
    return !member || member.version !== item.version || member.sha256 !== item.sha256 || JSON.stringify(member.source) !== JSON.stringify(item.source)
      || !['published', 'reused'].includes(item.status)
  }))) throw new Error('full release member result differs from frozen combination')
  const lines = [`制品发布成功${result.reused ? '（复用已有组合）' : ''}`, `请求范围: ${requested.scope}`, `请求源提交: ${requested.source.commit}`, `制品来源: ${originalSource(combination.source)}`,
    `组合身份: ${combination.id}`, `交付组合版本: ${combination.version}`]
  for (const item of result.memberResults ?? []) lines.push(`${item.componentId}@${item.version}: ${item.status}; ${originalSource(item.source)}; sha256=${item.sha256}`)
  for (const id of ['control-host', 'business-host']) {
    const member = combination.members.find(item => item.componentId === id)
    if (member) lines.push(`${id === 'control-host' ? 'Control Host' : 'Business Host'} 版本: ${member.version}`)
  }
  const server = combination.members.find(item => item.componentId === 'server-install')
  if (['server-full', 'all'].includes(combination.scope) && !server) throw new Error('archived server full package is missing')
  if (['server-full', 'all'].includes(combination.scope) && server) {
    lines.push(`服务端完整包版本: ${server.version}`, `RELEASE='${server.version}'`,
      `DEPLOY_TARGET='<部署账号@服务端主机>'`,
      `node --import tsx operations/applications/deployment/install/server/download-installation.ts --registry-config '<本机私有制品仓配置文件>' --component server-install --version "$RELEASE" --output server-install.zip`,
      `./operations/applications/deployment/install/server/deploy-server-stack.sh --target "$DEPLOY_TARGET" --package server-install.zip --release "$RELEASE" --environment test --config '<本机私有配置文件>' --dry-run`)
    lines.push('生产发布先在 MAIN 通过 deploy-main.yml 部署并验证，再通过 deploy-prod.yml 人工确认原 MAIN run、将原始制品归档到 prod 目录并部署服务端与推送客户端（也支持 promote_only 产出 confirmationUrl 或传已有 confirmation_url 复跑），生产阶段不重新出包。稳定版本号不授予生产准入。')
  } else lines.push('本次范围未产出服务端完整包；不提供完整包部署命令。')
  return [...lines, ...publicationIdentity(value, runId, attempt)].join('\n')
}
