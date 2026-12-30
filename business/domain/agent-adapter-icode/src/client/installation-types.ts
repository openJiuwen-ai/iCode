// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type PathConfidence = 'verified' | 'convention' | 'unknown'
export interface ChrysPath { path?: string; confidence: PathConfidence }
export interface ChrysInstallation {
  entry: string
  target: string
  method: 'pyapp' | 'external' | 'teams-legacy' | 'managed-runtime' | 'uv'
  runtimeBindingDigest?: string
  version?: string
  error?: string
  uvError?: string
  owner: string
  environment: Record<string, string>
  paths: Record<string, ChrysPath>
}
