// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runLegacySignCommand, runPackCommand, signPluginArtifact } from './pack.js'

export { signPluginArtifact, runLegacySignCommand, runPackCommand }
export type { SignArtifactOptions, SignedArtifactResult } from './pack.js'
export type { BuildPluginOptions, BuiltPluginArtifact } from './build.js'
export type { ExternalPluginCheckOptions, ExternalPluginCheckResult } from './check.js'

const USAGE = [
  'Usage:',
  '  teams-plugin check [plugin-dir] [--manifest <path>] [--source-kind teams|third-party] [--prefix <prefix>] [--json]',
  '  teams-plugin build [plugin-dir] [--manifest <path>] [--out <dir>] [--version <semver>] [--role client|server|all] [--source-kind teams|third-party]',
  '  teams-plugin pack [plugin-dir-or-artifact] [--manifest <path>] --out <dir> [--sign] [--repository <org/repo>] [--commit <sha>] [--scope <scope>] [--prefix <prefix>] [--source-kind teams|third-party] [--ownership-handoff <csv>] [--key-file <pem>] [--version <semver>] [--skip-check]',
  '  teams-plugin --input <artifact.json> --out <dir> --repository <org/repo> --commit <sha> --scope <scope> [--prefix <prefix>]',
].join('\n')

export async function runPluginCli(argv: readonly string[]): Promise<number> {
  const first = argv[0]
  if (!first || first === '--help' || first === '-h') {
    console.log(USAGE)
    return 0
  }
  if (first.startsWith('--')) {
    return runLegacySignCommand(argv)
  }
  if (first === 'check') {
    const { runCheckCommand } = await import('./check.js')
    return runCheckCommand(argv.slice(1))
  }
  if (first === 'build') {
    const { runBuildCommand } = await import('./build.js')
    return runBuildCommand(argv.slice(1))
  }
  if (first === 'pack') {
    return runPackCommand(argv.slice(1))
  }
  throw new Error(`Unknown teams-plugin subcommand: ${first}\n${USAGE}`)
}
