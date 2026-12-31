// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const BASE_POLLUTING_NODE_OPTION_PATTERNS = [
  /--inspect(?:-brk|-wait)?(?:=|\b)/,
  /--cpu-prof\b/,
  /--heap-prof\b/,
  /--(?:experimental-test-)?coverage\b/,
]

const LOADER_POLLUTING_NODE_OPTION_PATTERN =
  /(?:--import|--loader|--require|-r)\s+\S*(?:tsx|ts-node|c8|nyc|istanbul)/

export interface CleanMeasurementEnvOptions {
  forbidLoaders?: boolean
}

export function assertCleanMeasurementEnv(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  execArgv: readonly string[] = process.execArgv,
  options: CleanMeasurementEnvOptions = {},
): void {
  const forbidLoaders = options.forbidLoaders ?? true
  const problems: string[] = []
  if (env.NODE_V8_COVERAGE && env.NODE_V8_COVERAGE.trim() !== '') {
    problems.push(`NODE_V8_COVERAGE is set (${env.NODE_V8_COVERAGE})`)
  }
  const nodeOptions = env.NODE_OPTIONS ?? ''
  const patterns = forbidLoaders
    ? [...BASE_POLLUTING_NODE_OPTION_PATTERNS, LOADER_POLLUTING_NODE_OPTION_PATTERN]
    : BASE_POLLUTING_NODE_OPTION_PATTERNS
  for (const pattern of patterns) {
    if (pattern.test(nodeOptions)) {
      problems.push(`NODE_OPTIONS contains forbidden instrumentation (${nodeOptions})`)
      break
    }
  }
  for (const arg of execArgv) {
    if (/^--(?:inspect(?:-brk|-wait)?|cpu-prof|heap-prof)(?:=|$)/.test(arg)) {
      problems.push(`process.execArgv contains forbidden profiler/inspector flag (${arg})`)
    }
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to run performance measurement in polluted environment: ${problems.join('; ')}`)
  }
}
