// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { localOperation } from '../../../support/applications/deployment/local-operation-flow.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { checkedClientPlatformBom, clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { assembleBootstrapApp } from '../../../../../engineering/release/assemble-bootstrap.js'

flowTest('full client assembly preserves independently versioned components and rejects incomplete or conflicting ownership', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-independent-platform-'))
  try {
    const components = clientPlatformIds.map((componentId, index) => ({ componentId, version: `1.${index}.0` }))
    const bom = { product: 'icode-teams-client', version: '3.0.0', components }
    await mkdir(join(root, 'platform'))
    await writeFile(join(root, 'platform/bom.json'), JSON.stringify(bom))
    for (const component of components) {
      const directory = join(root, 'components', component.componentId)
      await mkdir(directory, { recursive: true })
      const files = Object.fromEntries(clientPlatformFiles[component.componentId].map(name => [name, Buffer.from(`${component.componentId}@${component.version}:${name}`).toString('base64')]))
      await writeFile(join(directory, 'artifact.json'), JSON.stringify({ ...component, files }))
    }
    await localOperation(flow, root, 'client.bootstrap.assemble', 'ok', async (assert: Assertions) => {
    const result = await assembleBootstrapApp(root, join(root, 'app'), '3.0.0')
    assert.equal(result.version, '3.0.0')
    assert.equal(result.files.length, Object.values(clientPlatformFiles).flat().length)
    assert.equal(await readFile(join(root, 'app/dist/core/index.js'), 'utf8'), 'client-core@1.1.0:core/index.js')
    assert.equal(await readFile(join(root, 'app/dist/ui/app.js'), 'utf8'), 'client-ui@1.3.0:ui/app.js')
    assert.throws(() => checkedClientPlatformBom({ ...bom, components: components.slice(1) }), /exactly once/)
    assert.throws(() => checkedClientPlatformBom({ ...bom, components: [components[0], ...components.slice(0, -1)] }), /exactly once/)
    assert.throws(() => checkedClientPlatformBom({ ...bom, components: [...components, { componentId: 'client-base', version: '3.0.0' }] }), /exactly once/)
    }, { version: '3.0.0', components: components.length, files: Object.values(clientPlatformFiles).flat().length }, 'client.bootstrap.assembled')
    const file = join(root, 'components/client-ui/artifact.json')
    const artifact = JSON.parse(await readFile(file, 'utf8'))
    delete artifact.files['ui/style.css']
    artifact.files['ui/assets/next.css'] = Buffer.from('versioned-style').toString('base64')
    await writeFile(file, JSON.stringify(artifact))
    await localOperation(flow, root, 'client.bootstrap.assemble', 'ok', async (assert: Assertions) => {
      const evolved = await assembleBootstrapApp(root, join(root, 'app'), '3.0.0')
      assert.equal(evolved.files.includes('ui/style.css'), false)
      assert.equal(await readFile(join(root, 'app/dist/ui/assets/next.css'), 'utf8'), 'versioned-style')
      await assert.rejects(readFile(join(root, 'app/dist/ui/style.css')), { code: 'ENOENT' })
      assert.equal(await readFile(join(root, 'app/dist/core/index.js'), 'utf8'), 'client-core@1.1.0:core/index.js')
    }, { version: '3.0.0', components: components.length, files: Object.values(clientPlatformFiles).flat().length }, 'client.bootstrap.assembled')
    artifact.files['daemon/index.js'] = Buffer.from('wrong-owner').toString('base64')
    await writeFile(file, JSON.stringify(artifact))
    await localOperation(flow, root, 'client.bootstrap.assemble', 'error', async (assert: Assertions) => {
    await assert.rejects(assembleBootstrapApp(root, join(root, 'app')), /file ownership/)
    assert.equal(await readFile(join(root, 'app/dist/core/index.js'), 'utf8'), 'client-core@1.1.0:core/index.js')
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})
