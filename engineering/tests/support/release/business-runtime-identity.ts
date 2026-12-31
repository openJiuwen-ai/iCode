// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BusinessRuntime } from '../../../../console/src/service-client.js'

export function businessRuntimeIdentity(version: string, sha256: string): BusinessRuntime {
  const unsupported = async (): Promise<never> => { throw new Error('component mutation is not available in this Host identity fixture') }
  return {
    identity: async () => ({ componentId: 'business-host', version, sha256 }),
    components: async () => [],
    revision: unsupported,
    operation: unsupported,
    executeOperation: unsupported,
    apply: unsupported,
    rollback: unsupported,
    disable: unsupported,
    close: async () => {},
  }
}
