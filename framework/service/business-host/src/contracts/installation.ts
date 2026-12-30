// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../shared/plugin-contracts/observation.js'
import type { ComponentInstallation, ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { ToolPayloadRef, ToolReceipt, ToolInventory } from '../../../../shared/component-contracts/tool-inventory.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../shared/installation-contracts/installation-state.js'
import type { ServerArtifact, ServerRevision } from '../../../../../operations/applications/deployment/contracts/server-artifact.js'
import type { ServiceDeploymentRequest, ServiceDeploymentRecord } from '../../../../../operations/applications/deployment/contracts/service-deployment.js'
import type { ReleaseManifest, ReleaseTool } from '../../../../../engineering/release/contracts/releases.js'

export interface ServerActivationOperation { intent: ComponentOperationIntent; release?: ReleaseManifest; bytes?: Buffer }
export interface ServerDeploymentHost {
  observe: ObserveService
  components(): ComponentState[]
  validate(release: ReleaseManifest, bytes: Buffer): void
  requiresColdActivation(revisions: Array<{ release: ReleaseManifest; bytes: Buffer }>): boolean
  activate(operations: ServerActivationOperation[]): Promise<ComponentOperationRecord[]>
  begin(operationIds: Set<string>, componentIds: Set<string>): Promise<void>
  end(): void
  recoverOperation(id: string): Promise<void>
  execute(intent: ComponentOperationIntent, release?: ReleaseManifest, bytes?: Buffer): Promise<ComponentOperationRecord>
}

export interface ServerDeploymentExecution {
  prepare(request: ServiceDeploymentRequest): Promise<ServiceDeploymentRecord>
  execute(id: string): Promise<ServiceDeploymentRecord>
  admit(id: string): Promise<ServiceDeploymentRecord>
  restore(id: string): Promise<ServiceDeploymentRecord>
  recover(): Promise<void>
  query(id: string): Promise<ServiceDeploymentRecord>
}

export interface ServerInstallationInventory {
  readonly operations: ReadonlyMap<string, ComponentOperationRecord>
  readonly pendingOperations: ReadonlyMap<string, string>
  readonly proofs: ReadonlyMap<string, ComponentOperationRecord>
  restore(validate: (release: ReleaseManifest, bytes: Buffer) => unknown): Promise<Array<{ componentId: string; current: ServerRevision; previous?: ServerRevision }>>
  serializeCommit(work: () => Promise<void>): Promise<void>
  installationProof(id: string, candidate: ServerRevision | undefined, healthy: () => boolean, operation: ComponentOperationRecord): ComponentOperationRecord
  adoptProofs(proofs: Map<string, ComponentOperationRecord>): void
  persistSnapshot(loaded: ReadonlyMap<string, ServerRevision>, previous: ReadonlyMap<string, ServerRevision>, proofs: ReadonlyMap<string, ComponentOperationRecord>): Promise<void>
  saveOperation(operation: ComponentOperationRecord): Promise<void>
  readRevision(id: string, version: string, validate: (release: ReleaseManifest, bytes: Buffer) => unknown): Promise<ServerRevision>
  retainedArtifact(release: ReleaseManifest, bytes: Buffer): Promise<Buffer | undefined>
  prepareFiles(directory: string, release: ReleaseManifest, files: Record<string, string>, bytes: Buffer): Promise<void>
}

export interface ServerInstallationServices {
  readonly dataDir: string
  readonly inventory: ServerInstallationInventory
  validateRelease(release: ReleaseManifest, bytes: Buffer): ServerArtifact
  deployment(host: ServerDeploymentHost): ServerDeploymentExecution
  operations: {
    check(intent: ComponentOperationIntent): void
    same(left: ComponentOperationIntent, right: ComponentOperationIntent): boolean
    restoration(intent: ComponentOperationIntent, original: ComponentOperationRecord | undefined, current: ComponentInstallation | null): void
    sameInstallation(left: ComponentInstallation | null, right: ComponentInstallation | null): boolean
  }
  tools: {
    checked(input: { name?: unknown; version?: unknown; platform?: unknown; sha256?: unknown }): ToolPayloadRef
    installBlob(tool: ToolPayloadRef, bytes: Buffer): Promise<void>
    installDeclared(directory: string, tools: ReleaseTool[], component: { componentId: string; componentVersion: string }): Promise<ToolReceipt[]>
    inventory(isActive: (componentId: string, version: string) => boolean): Promise<ToolInventory>
  }
}
