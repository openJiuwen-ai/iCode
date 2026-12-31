// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface InstallationBinding {
  schemaVersion: 1
  instance?: string
  profile: 'prod' | 'test'
  root: string
  platform: 'darwin' | 'linux' | 'win32'
  scope: 'user' | 'system'
  owner: string
  serviceManager?: 'node'
  serviceDirectory: string
  commandPath: string
}
