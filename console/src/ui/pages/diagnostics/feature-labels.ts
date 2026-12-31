// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const featureLabels: Record<string, string> = {
  'account-login': '账号登录',
  'agent-work-launch': 'Agent 启动',
  'agent-work-session': 'Agent 会话管理',
  'agent-session-import': 'Agent 会话导入',
  'agent-resource-install': '市场资源安装',
  'agent-resource-mcp': 'MCP 资源管理',
  'collaboration-task-create': '协作任务创建',
  'collab-icode-entry': '协作 iCode 入口',
  'component-deploy': '组件部署',
  'component-deploy-prepare': '组件部署准备',
  'component-deploy-recover': '组件部署恢复',
  'chrys-upgrade': 'iCode 升级',
}

export const featureLabel = (featureId: string) => featureLabels[featureId] ?? featureId
