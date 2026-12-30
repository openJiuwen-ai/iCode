// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { describePlugin } from '../../../release/plugin-release.js'
import { releaseHost } from '../../../release/contracts/release-dependencies.js'
import { checkedServerRelease } from '../../../../operations/applications/deployment/service/src/release-validation.js'
import { checkedPluginSchema } from '../../../../framework/shared/plugin-validation/database-schema.js'

const declaration = { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 4194304, maxAccessTtlSeconds: 300 }
const conditionalDeclaration = { ...declaration, requiredCapabilities: ['createOnlyUpload', 'matchChangeTagDownload'] }
function bytes(hostApi: string, objectStorage: unknown = declaration) {
  return Buffer.from(JSON.stringify({ componentId: 'storage-publication-server', featureId: 'storage-publication', version: '1.0.0', hostApi,
    objectStorage, pluginScope: { layer: 'business', id: 'storage-publication' }, sourceKind: 'teams', dependencies: [],
    entry: 'server.js', contract: 'contract.js', files: { 'server.js': 'export const version="1.0.0"', 'contract.js': 'export {}' } }))
}

caseTest('server-v3 storage declarations survive publication identity and Service artifact validation', { category: 'unit', reason: 'Exercises the publication and installation boundaries using the same immutable artifact bytes; no registry or business workflow.' }, () => {
  const artifact = bytes('server-v3')
  const release = describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' })
  checkpoint.equal(release.hostApi, 'server-v3')
  checkpoint.equal(releaseHost(release.hostApi), 'service')
  checkpoint.deepEqual(checkedServerRelease(release, artifact, checkedPluginSchema).objectStorage, declaration)
  const conditionalArtifact = bytes('server-v4', conditionalDeclaration)
  const conditionalRelease = describePlugin(conditionalArtifact, { artifact: 'artifact.json', publisher: 'test' })
  checkpoint.deepEqual(checkedServerRelease(conditionalRelease, conditionalArtifact, checkedPluginSchema).objectStorage, conditionalDeclaration)
  const changed = bytes('server-v3', { ...declaration, maxUploadBytes: 1 })
  checkpoint.throws(() => checkedServerRelease(release, changed, checkedPluginSchema), /sha256 mismatch/)
  checkpoint.throws(() => checkedServerRelease({ ...release, hostApi: 'server-v2' }, artifact, checkedPluginSchema), /invalid server bundle/)
})

caseTest('publication refuses storage declarations on older APIs and invalid grants before publishing', { category: 'unit', reason: 'The public publisher must reject unsupported capability requirements rather than emit an artifact an older host silently ignores.' }, () => {
  for (const hostApi of ['server-v1', 'server-v2']) checkpoint.throws(() => describePlugin(bytes(hostApi), { artifact: 'artifact.json', publisher: 'test' }), /server-v3/)
  for (const invalid of [
    { ...declaration, permissions: ['delete'] },
    { ...declaration, maxAccessTtlSeconds: 0 },
    { ...declaration, endpoint: 'https://other.example' },
    { ...declaration, requiredCapabilities: [] },
    { ...declaration, requiredCapabilities: ['createOnlyUpload', 'createOnlyUpload'] },
    { ...declaration, requiredCapabilities: ['unknownCapability'] },
    { permissions: ['download', 'stat'], maxAccessTtlSeconds: 300, requiredCapabilities: ['createOnlyUpload'] },
    { permissions: ['upload', 'stat'], maxUploadBytes: 1024, maxAccessTtlSeconds: 300, requiredCapabilities: ['matchChangeTagDownload'] },
  ]) {
    checkpoint.throws(() => describePlugin(bytes('server-v3', invalid), { artifact: 'artifact.json', publisher: 'test' }))
  }
})
