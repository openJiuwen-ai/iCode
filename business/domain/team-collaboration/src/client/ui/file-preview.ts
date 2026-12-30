// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PreviewVersion, UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { contextIdentity } from '@icode-teams/plugin-sdk/ui/workspace'

export function previewMaterial(context: UiMountContext, selected: PreviewVersion, groups: PreviewVersion[][]) {
  if (!context.filePreview) throw new Error('客户端未提供文件预览能力')
  const files = groups.map(versions => {
    const current = versions.find(v => v.key === selected.key)
    return { key: versions[0].key, versions, initialKey: current?.key ?? versions[0].key }
  })
  const target = files.find(file => file.initialKey === selected.key)
  if (!target) throw new Error('找不到所选文件版本')
  return context.filePreview.open({ requestIdentity: contextIdentity(context), groups: files, initialGroupKey: target.key })
}

export function downloadMaterial(context: UiMountContext, file: PreviewVersion) {
  if (!context.filePreview) throw new Error('客户端未提供文件下载能力')
  return context.filePreview.download(file, contextIdentity(context))
}
