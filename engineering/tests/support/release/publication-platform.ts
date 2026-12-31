// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function publicationPlatformComponentIds(assembly: 'platform' | 'product', componentIds: readonly string[]): string[] {
  return componentIds.filter(componentId => assembly !== 'product' || !['client-cli', 'client-core', 'client-ui'].includes(componentId))
}
