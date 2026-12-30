// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { DesiredComponent } from '../../../../shared/installation-contracts/platform-update-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { RejectedBundleRelease } from '../../../plugins/src/rejected-bundle-release.js'

export interface DesiredControllerOptions {
  deployment?: { owns(componentId: string): boolean }
  platformUpdates?: { prepare(desired: DesiredComponent, signal: AbortSignal): Promise<unknown>; apply(): Promise<unknown>; cancel(componentId: string): Promise<unknown> }
  componentVersion: string
  desiredComponents: Map<string, ComponentState>
  failedDesired: Map<string, { key: string; component: ComponentState; transactionId: string }>
  desiredTransaction(desired: DesiredComponent): string
  daemonRequest(path: string, body: unknown): Promise<unknown>
  bundles: { components(): ComponentState[]; applyRelease(release: ReleaseManifest, publicKey: string, signal: AbortSignal, transactionId: string): Promise<ComponentState> }
  onFeatureApplied(componentId: string): void
  onBundlesChanged(): void
  observeDiagnostic(attributes: Record<string, string>, error: unknown): void
}

export function createDesiredController({ deployment, platformUpdates, componentVersion, desiredComponents, failedDesired,
  desiredTransaction, daemonRequest, bundles, onFeatureApplied, onBundlesChanged, observeDiagnostic }: DesiredControllerOptions) {
  const applyDesired = async (desired: DesiredComponent, signal: AbortSignal) => {
    if (deployment && desired.release) throw new Error('component upgrades require a frozen Control deployment; legacy Desired releases are rejected')
    const release = desired.release
    if (!release || release.componentId !== desired.id || release.version !== desired.version) throw new Error('invalid desired release')
    if (platformUpdates) {
      await platformUpdates.prepare(desired, signal)
      return
    }
    if (desired.id === 'client-core') {
      if (componentVersion === desired.version) { desiredComponents.delete(desired.id); return }
      const failureKey = JSON.stringify([desired.version, release.sha256])
      const previousFailure = failedDesired.get(desired.id)
      if (previousFailure?.key === failureKey) { desiredComponents.set(desired.id, previousFailure.component); return }
      failedDesired.delete(desired.id)
      try {
        await daemonRequest('/api/recovery/core-candidate', desired)
        desiredComponents.set(desired.id, { id: desired.id, type: 'platform', version: componentVersion, desiredVersion: desired.version, health: 'pending' })
      } catch (error) {
        const component: ComponentState = {
          id: desired.id, type: 'platform', version: componentVersion, desiredVersion: desired.version,
          health: error instanceof RejectedBundleRelease ? 'critical' : 'pending',
          ...(error instanceof RejectedBundleRelease ? { lastError: error.message } : {}),
        }
        desiredComponents.set(desired.id, component)
        if (error instanceof RejectedBundleRelease) failedDesired.set(desired.id, { key: failureKey, component, transactionId: desiredTransaction(desired) })
      }
      return
    }
    if (desired.id === 'client-base' || ['client-daemon', 'client-ui', 'client-web-gateway'].includes(desired.id)) throw new Error('base components are not managed by Core Desired')
    const current = bundles.components().find(component => component.id === desired.id)
    if (current?.version === desired.version) { desiredComponents.delete(desired.id); return }
    const failureKey = JSON.stringify([desired.version, release.sha256])
    const previousFailure = failedDesired.get(desired.id)
    if (previousFailure?.key === failureKey) { desiredComponents.set(desired.id, previousFailure.component); return }
    failedDesired.delete(desired.id)
    try {
      const component = await bundles.applyRelease(release, '', signal, desiredTransaction(desired))
      onFeatureApplied(component.id)
      desiredComponents.delete(desired.id)
      onBundlesChanged()
    } catch (error) {
      const transactionId = desiredTransaction(desired)
      const component: ComponentState = {
        id: desired.id, type: 'feature', version: current?.version ?? 'uninstalled', desiredVersion: desired.version,
        health: error instanceof RejectedBundleRelease ? 'critical' : 'pending',
        ...(error instanceof RejectedBundleRelease ? { lastError: error.message } : {}),
      }
      desiredComponents.set(desired.id, component)
      if (error instanceof RejectedBundleRelease) {
        failedDesired.set(desired.id, { key: failureKey, component, transactionId })
        observeDiagnostic({
          'evidence.kind': 'snapshot', 'operation.id': transactionId, 'update.transaction.id': transactionId,
          componentId: desired.id, version: desired.version, currentVersion: component.version, desiredVersion: desired.version,
        }, error)
      }
    }
  }
  const cancelDesired = async (componentId: string) => {
    if (deployment?.owns(componentId)) throw new Error('frozen deployment cancellation requires its plan identity')
    desiredComponents.delete(componentId)
    failedDesired.delete(componentId)
    if (platformUpdates) await platformUpdates.cancel(componentId)
    if (!platformUpdates && componentId === 'client-core') await daemonRequest('/api/recovery/core-candidate/cancel', {})
  }
  return { applyDesired, cancelDesired, clear: (componentId: string) => { desiredComponents.delete(componentId); failedDesired.delete(componentId) } }
}
