// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'

import { checkedFeatureRelease, featureClosure, featurePayload } from '../../../release/src/features.js'
import type { FeatureReleaseManifest } from '../../../release/contracts/releases.js'
import { sha256, signRelease } from '../../../release/src/releases.js'

const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
})

function feature(featureId: string, version: string, dependencies?: FeatureReleaseManifest['dependencies']): FeatureReleaseManifest {
  const payload = {
    featureId, version, contractVersion: version, contract: { artifact: 'contract.js', sha256: 'a'.repeat(64) },
    client: { componentId: `${featureId}-client`, version }, server: { componentId: `${featureId}-server`, version },
    ...(dependencies ? { dependencies } : {}), publisher: 'test',
  }
  const digest = sha256(featurePayload(payload))
  return { ...payload, sha256: digest, signature: signRelease(keys.privateKey, `feature:${featureId}`, version, digest) }
}

caseTest('feature release validates one contract/client/server version and resolves dependencies once', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const account = feature('account', '1.0.0')
  const tools = feature('tools', '2.0.0', [{ featureId: 'account', version: '1.0.0' }])
  assert.deepEqual(checkedFeatureRelease(tools, keys.publicKey), tools)
  assert.deepEqual((await featureClosure(tools, async id => id === 'account' ? account : tools)).map(item => item.featureId), ['account', 'tools'])
  await assert.rejects(() => featureClosure(feature('other', '1.0.0', [
    { featureId: 'account', version: '1.0.0' }, { featureId: 'account', version: '2.0.0' },
  ]), async (_id, version) => feature('account', version)), /dependency conflict/)
  assert.throws(() => checkedFeatureRelease({ ...tools, contractVersion: '3.0.0' }, keys.publicKey), /sha256 mismatch/)
})
