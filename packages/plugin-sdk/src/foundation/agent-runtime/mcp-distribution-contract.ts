// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type McpDistribution =
  | { type: 'npm'; name: string; version: string }
  | { type: 'pypi'; name: string; version: string; entry: string }
  | { type: 'bundle'; format: 'mcpb' | 'zip' | 'file'; runtime: 'node' | 'python' | 'binary'; entry: string; digest: string; platform?: 'win32' | 'linux' | 'darwin'; arch?: 'x64' | 'arm64'; platforms?: Array<'win32' | 'linux' | 'darwin'>; runtimeVersion?: string; version?: string }
