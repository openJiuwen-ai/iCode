// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withWindowsRuntimeQueryCleanup } from '../../../support/client/windows-runtime-evidence.js'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'

caseTest('runtime query cleanup preserves native stderr and both failures when the denied workspace cannot be removed', { category: 'harness', reason: 'The real native ACL experiment ended with EPERM during workspace cleanup and hid the original PowerShell failure; cleanup must run once and preserve every error identity.' }, async () => {
  for (const [failVerify, failCleanup] of [[false, false], [true, false], [false, true], [true, true]]) {
    const primary = Object.assign(new Error('native verification failed'), { stderr: '{"kind":"runtime-marker-acl-failure","stage":"parent-verify"}' })
    const cleanup = Object.assign(new Error('workspace cleanup denied'), { code: 'EPERM' })
    const expected = { verified: true }, calls: string[] = []
    const work = withWindowsRuntimeQueryCleanup(async () => {
      calls.push('verify')
      if (failVerify) throw primary
      return expected
    }, async () => {
      calls.push('cleanup')
      if (failCleanup) throw cleanup
    })
    if (failVerify || failCleanup) {
      await checkpoint.rejects(work, error => {
        if (failVerify && failCleanup) {
          checkpoint.ok(error instanceof AggregateError)
          checkpoint.deepEqual((error as AggregateError).errors, [primary, cleanup])
          checkpoint.equal((error as AggregateError).errors[0].stderr, primary.stderr)
        } else { checkpoint.equal(error, failVerify ? primary : cleanup) }
        return true
      })
    } else { checkpoint.equal(await work, expected) }
    checkpoint.deepEqual(calls, ['verify', 'cleanup'])
  }
})
