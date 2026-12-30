// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export * from '@icode-teams/plugin-sdk/host'
import type { ClientEnvironmentValues } from '@icode-teams/plugin-sdk/host'

export interface ClientConfigurationState { saved?: ClientEnvironmentValues; revision: string }
export type ClientConfigurationCommand = { action: 'read' } | { action: 'prepare-startup' } | ({ action: 'save'; revision: string } & ClientEnvironmentValues)
