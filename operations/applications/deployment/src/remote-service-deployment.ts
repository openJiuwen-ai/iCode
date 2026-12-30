// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { RuntimeConfigValues } from '../../../../framework/shared/plugin-contracts/configuration.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'

import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ServiceDeploymentRequest, ServiceDeploymentRecord } from '../contracts/service-deployment.js'

export type ServiceRequest = <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>

export class RemoteServiceDeployment {
  constructor(private readonly request: ServiceRequest) {}
  components() { return this.request<Array<ComponentState & { featureId: string; previousVersion?: string; previousSha256?: string }>>('/components') }
  revision(componentId: string, version: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(componentId) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('invalid component revision')
    return this.request<{ componentId: string; version: string; sha256: string }>(`/components/${componentId}/revisions/${version}`)
  }
  operation(id: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new Error('invalid component operation id')
    return this.request<ComponentOperationRecord>(`/components/operations/${id}`)
  }
  executeOperation(operation: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer) {
    if (operation.action === 'upgrade' && (!release || !bytes)) throw new Error('upgrade release and artifact are required')
    if (operation.action !== 'upgrade' && (release !== undefined || bytes !== undefined)) throw new Error('recovery uses the fixed Service archive')
    return this.request<ComponentOperationRecord>('/components/operations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation.action !== 'upgrade' ? { operation } : { operation, release, artifact: bytes!.toString('base64') }) })
  }
  prepareDeployment(request: ServiceDeploymentRequest) {
    return this.request<ServiceDeploymentRecord>('/components/deployments/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
  }
  executeDeployment(preparationId: string) {
    if (!/^[a-f0-9]{64}$/.test(preparationId)) throw new Error('invalid Service preparation ID')
    return this.request<ServiceDeploymentRecord>(`/components/deployments/${preparationId}/execute`, { method: 'POST' })
  }
  admitDeployment(preparationId: string) {
    if (!/^[a-f0-9]{64}$/.test(preparationId)) throw new Error('invalid Service preparation ID')
    return this.request<ServiceDeploymentRecord>(`/components/deployments/${preparationId}/admit`, { method: 'POST' })
  }
  restoreDeployment(preparationId: string) {
    if (!/^[a-f0-9]{64}$/.test(preparationId)) throw new Error('invalid Service preparation ID')
    return this.request<ServiceDeploymentRecord>(`/components/deployments/${preparationId}/restore`, { method: 'POST' })
  }
  deployment(preparationId: string) {
    if (!/^[a-f0-9]{64}$/.test(preparationId)) throw new Error('invalid Service preparation ID')
    return this.request<ServiceDeploymentRecord>(`/components/deployments/${preparationId}`)
  }
  applyTool(tool: { name: string; version: string; platform: string; sha256: string }, bytes: Buffer) {
    return this.request<void>('/components/apply-tool', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, tarball: bytes.toString('base64') }) }, 180_000)
  }
  apply(release: ReleaseManifest, bytes: Buffer) {
    return this.request<ComponentState>('/components/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
  }
  rollback(componentId: string) { return this.request<ComponentState>(`/components/${componentId}/rollback`, { method: 'POST' }) }
  disable(componentId: string) { return this.request<void>(`/components/${componentId}/disable`, { method: 'POST' }) }
  configure(componentId: string, values: RuntimeConfigValues) { return this.request<void>(`/components/${componentId}/configure`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ values }) }) }
}
