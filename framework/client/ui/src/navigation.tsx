// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react'
import { ApiOutlined, BookOutlined, ControlOutlined, DatabaseOutlined, RobotOutlined, TeamOutlined } from '@ant-design/icons'
import type { AppView } from './types.js'

export const titles: Record<string, [string, string]> = {
  home: ['工作台', '跨领域查看客户端、应用和待处理事项。'], collaboration: ['组织与协作', '账号、组织、群组和人 / Agent 协作。'], agent: ['Agent 管理', '管理 Agent 资产、安装、版本和生命周期。'],
  compat: ['Agent 生态兼容', '接入和诊断不同 Agent 工具与运行环境。'], knowledge: ['知识管理与应用', '管理知识候选、治理、发布、推荐和效果反馈。'], data: ['数据采集与开放', '管理采集上报、数据开放与消费状态。'],
  configuration: ['配置管理', '集中管理 Agent、Model、Skill、MCP 的配置与应用状态。'], custom: ['自定义应用', '使用团队按自身场景创建的业务应用。'], extensions: ['Teams 扩展', '发现、安装、发布和管理 Teams 功能扩展。'], settings: ['客户端设置', '管理客户端自身的生命周期。'], diagnostics: ['系统诊断', '查看底层组件、进程、版本和运行状态。'],
}

export const domainIcons: Record<string, ReactNode> = { collaboration: <TeamOutlined />, agent: <RobotOutlined />, compat: <ApiOutlined />, knowledge: <BookOutlined />, data: <DatabaseOutlined />, configuration: <ControlOutlined /> }

export function navigate(target: AppView) {
  location.hash = target.startsWith('bundle:') ? `bundle-${target.slice(7)}` : target.startsWith('custom:') ? `app-${target.slice(7)}` : target
}

export const environmentName = () => document.documentElement.dataset.profile === 'test' ? '测试环境' : '正式环境'
