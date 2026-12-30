// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiBundle } from './extension-runtime.js'
const source = `
export const version = '1.0.0'
export const uiApi = '2'
export default function preview(_ctx, config) {
  return [
    config.register({id:'delivery',slot:'page',title:'交付助手',order:0,layout:'overview'}),
    config.register({id:'quality',slot:'page',title:'代码质量看板',order:1,layout:'overview'}),
    config.register({id:'activity',slot:'card',title:'团队动态',target:'home.activity',order:0})
  ]
}
export function mount(container, context) {
  const root = document.createElement('div')
  root.className = context.contributionId === 'activity' ? 'ui-stack preview-activity' : 'ui-stack'
  const note = document.createElement('p')
  note.className = 'ui-note'
  note.textContent = '示例扩展 · 开发预览 · ' + context.contributionId
  if (context.contributionId !== 'activity') root.append(note)
  const titles = context.contributionId === 'activity'
    ? ['林 · 发布了代码审查 Skill v1.3', '王 · 完成了团队成员管理验收', '陈 · 更新了项目交付证据']
    : ['独立页面与路由已接入', '当前团队：' + (context.teamId || '未选择'), '设备范围：本机']
  for (const title of titles) {
    const row = document.createElement('div'); row.className = 'ui-section'; row.textContent = title; root.append(row)
  }
  container.append(root)
  return () => root.remove()
}
`
export const previewBundle: UiBundle = { id: 'framework-preview', version: '1.0.0', module: `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}` }
