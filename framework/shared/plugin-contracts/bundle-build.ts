// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const clientPluginNodeBuildOptions = Object.freeze({
  outdir: 'bundle',
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  minify: true,
  keepNames: true,
} as const)

export const clientPluginBrowserBuildOptions = Object.freeze({
  outdir: 'bundle',
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  minify: true,
  legalComments: 'eof',
} as const)

export function clientPluginDefine(version: string, extra?: Record<string, string>): Record<string, string> {
  return {
    BUNDLE_VERSION: JSON.stringify(version),
    'process.env.NODE_ENV': '"production"',
    ...extra,
  }
}
