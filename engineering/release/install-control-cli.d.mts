// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface InstallOptions {
  help: false
  version?: string
  registry: string
  prefix: string
}

export function parseArgs(args: string[]): { help: true } | InstallOptions
export function executablePath(prefix: string): string
export function compareVersions(left: string, right: string): number
export function install(options: InstallOptions): { package: string; version: string; executable: string; reused: boolean; catalogRevision: string }
