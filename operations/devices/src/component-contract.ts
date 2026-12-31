// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { checkInstallation } from '../../../framework/shared/installation/component-operation.js'
import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import { componentTypes } from '../../../engineering/release/contracts/component-types.js'

const platforms = new Set<NodeJS.Platform>(['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd'])
const healthValues = new Set(['healthy', 'pending', 'critical', 'offline'])
export const platform = (value: unknown): NodeJS.Platform => {
  if (typeof value !== 'string' || !platforms.has(value as NodeJS.Platform)) throw new HttpError(400, 'invalid platform')
  return value as NodeJS.Platform
}
export const components = (value: unknown): ComponentState[] => {
  if (!Array.isArray(value) || value.length > 1_000) throw new HttpError(400, 'invalid components')
  const seen = new Set<string>()
  return value.map((raw) => {
    const input = object(raw)
    const component: ComponentState = {
      id: string(input.id, 'component id'),
      type: string(input.type, 'component type') as ComponentState['type'],
      version: string(input.version, 'component version'),
      health: string(input.health, 'component health') as ComponentState['health'],
    }
    if (!componentTypes.has(component.type) || !healthValues.has(component.health) || seen.has(component.id)) throw new HttpError(400, 'invalid component')
    seen.add(component.id)
    if (input.dependencies !== undefined) component.dependencies = checkedDependencyDeclarations(input.dependencies, component.id)
    if (input.hostApi !== undefined) component.hostApi = string(input.hostApi, 'component host API', 64)
    if (input.uiApi !== undefined) component.uiApi = string(input.uiApi, 'component UI API', 32)
    if (input.desiredVersion !== undefined) component.desiredVersion = string(input.desiredVersion, 'desired version')
    if (input.lastError !== undefined) component.lastError = string(input.lastError, 'last error', 4_096)
    if (input.extensionType !== undefined) {
      const extensionType = string(input.extensionType, 'extension type') as ComponentState['extensionType']
      if (!['native', 'h5', 'miniapp'].includes(extensionType!)) throw new HttpError(400, 'invalid extension type')
      component.extensionType = extensionType
    }
    if (input.publisher !== undefined) component.publisher = string(input.publisher, 'component publisher')
    if (input.source !== undefined) component.source = string(input.source, 'component source', 2_048)
    if (input.permissions !== undefined) {
      if (!Array.isArray(input.permissions) || input.permissions.length > 64 || input.permissions.some(value => typeof value !== 'string' || !value || value.length > 128)) throw new HttpError(400, 'invalid component permissions')
      component.permissions = input.permissions as string[]
    }
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'invalid component enabled state')
      component.enabled = input.enabled
    }
    if (input.installation !== undefined) {
      const installation = input.installation as NonNullable<ComponentState['installation']>
      try { checkInstallation(installation) } catch { throw new HttpError(400, 'invalid component installation identity') }
      if (!installation || !['feature', 'platform', 'skill'].includes(component.type) || installation.version !== component.version
        || component.type === 'skill' && (!/^skill-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(component.id) || installation.artifactSha256 !== installation.digest)) throw new HttpError(400, 'component installation identity mismatch')
      component.installation = structuredClone(installation)
    }
    return component
  })
}
