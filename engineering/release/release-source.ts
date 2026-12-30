// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseSource } from './contracts/releases.js'

export function releaseSource(ref: string, commit: string): ReleaseSource {
  const source: ReleaseSource = { ref, commit }
  const formalWorkflow = /\/\.github\/workflows\/publish-release\.yml@[^@\s]+$/.test(process.env.GITHUB_WORKFLOW_REF ?? '')
  if (process.env.GITHUB_ACTIONS !== 'true' || !formalWorkflow && !process.env.ICODE_RELEASE_BUILD_NUMBER) return source
  const number = process.env.GITHUB_RUN_ID
  const buildNumber = process.env.ICODE_RELEASE_BUILD_NUMBER
  const server = process.env.GITHUB_SERVER_URL
  const repository = process.env.GITHUB_REPOSITORY
  if (!number || !/^[1-9]\d*$/.test(number) || !buildNumber || !/^[1-9]\d*$/.test(buildNumber) || !server || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('GitHub publication requires build number, run ID, server URL and repository for frozen source provenance')
  }
  const url = new URL(`${server.replace(/\/$/, '')}/${repository}/actions/runs/${buildNumber}`)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('invalid GitHub publication workflow URL')
  return { ...source, buildNumber, workflowUrl: url.href }
}
