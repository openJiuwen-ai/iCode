// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function myResourcesLink(category: string, name: string) {
  return `#subscriptions?${new URLSearchParams({ category, keyword: name })}`
}

export function agentConfigurationLink(category?: string, selection?: { target: string; nativeId: string }) {
  const query = new URLSearchParams({ configuration: 'open' })
  if (category) query.set('category', category)
  if (selection) {
    query.set('target', selection.target)
    query.set('nativeId', selection.nativeId)
  }
  return `#agent?${query}`
}
