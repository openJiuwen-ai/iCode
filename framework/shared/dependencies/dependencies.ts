// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Range, SemVer, satisfies, valid } from 'semver'

const options = { includePrerelease: true } as const

export function checkedDependencyRange(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256) throw new Error('dependency range must be a bounded version range')
  const match = /^>=(\S+) <((?:0|[1-9]\d*)\.0\.0-0)$/.exec(value)
  if (!match || valid(match[1]!) !== match[1] || valid(match[2]!) !== match[2]) {
    throw new Error('dependency range must use >=minimum <major.0.0-0')
  }
  const minimum = new SemVer(match[1]!), upper = new SemVer(match[2]!)
  if (minimum.major >= upper.major || !new Range(value, options).test(minimum)) throw new Error('dependency range has an invalid compatibility boundary')
  return value
}

export function dependencySatisfied(version: string | undefined, range: string): boolean {
  checkedDependencyRange(range)
  return typeof version === 'string' && valid(version) === version && satisfies(version, range, options)
}

export function compatibleDependencyRange(minimum: string, exclusiveMajor?: number): string {
  if (valid(minimum) !== minimum) throw new Error(`invalid dependency minimum: ${minimum}`)
  const upper = exclusiveMajor ?? new SemVer(minimum).major + 1
  return checkedDependencyRange(`>=${minimum} <${upper}.0.0-0`)
}
