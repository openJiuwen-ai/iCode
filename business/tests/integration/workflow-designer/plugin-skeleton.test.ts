// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { readPlatformUiHostCapabilities } from '../../../../framework/client/installation/src/platform-component-store.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { validateUiContribution } from '../../../../framework/client/ui/src/contracts/ui-contributions.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'
import type { WorkflowDesignerStatus } from '../../../domain/workflow-designer/src/contract.js'

caseTest('the workflow-designer artifact declares the agent.workflow entry region and a hidden orchestrator page inside its own owner scope', { category: 'unit', reason: 'The designer is dual-form (§5): workflow-entry is the entry-selector region agent-management mounts in its workflow dialog (target agent.workflow), while workflow-designer-page is the standalone hidden orchestrator route — entered from that dialog or a ?key= deep link, never from the sidebar or the topbar search. Both require UI API 7, and neither contribution carries an icon. Engine location is owned by the iCode management plugin (D25): the manifest must declare exactly that peer dependency with the exact action it asks for, while keeping its own owner scope so no state files or owner scope are shared.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-'))
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    assert.equal(artifact.manifest.id, 'workflow-designer')
    assert.equal(artifact.manifest.hostApi, '4')
    assert.equal(artifact.manifest.uiApi, '7')
    assert.deepEqual(artifact.manifest.pluginScope, { layer: 'business', id: 'workflow-designer' })
    assert.deepEqual(artifact.manifest.dependencies ?? [], [{ componentId: 'agent-management', range: '>=1.0.0-0 <3.0.0-0', actions: ['engine.locate'] }], 'engine location is asked from agent-management through one declared peer action')
    assert.deepEqual(artifact.manifest.contributions, [
      { id: 'workflow-entry', slot: 'region', target: 'agent.workflow', title: '工作流' },
      { id: 'workflow-designer-page', slot: 'page', title: '工作流编排', navigation: 'hidden' },
    ], 'the artifact declares the agent.workflow entry region plus the hidden orchestrator page, and neither carries an icon field')
    for (const contribution of artifact.manifest.contributions ?? []) validateUiContribution(contribution, artifact.manifest.uiApi)
    for (const name of ['business.js', 'ui.js', 'contract.js']) assert.ok(artifact.files[name], `${name} must be packed`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the plugin loads with a persistent work directory, reports status and rejects unknown actions', { category: 'unit', reason: 'A real BundleHost load proves the persistent data directory is wired, the status call is observed through host telemetry and invalid input fails instead of being silently ignored.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-'))
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'workflow-designer-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  await installClientPlatformFixture(root, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const directory = join(root, 'bundle')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [name, contents] of Object.entries(artifact.files)) await writeFile(join(directory, name), contents)
    await host.restore()
    assert.equal(host.installed().length, 0, 'a fresh inventory holds no plugin yet')
    await host.apply(artifact.manifest, directory)

    assert.equal(host.components()[0]?.version, '1.0.0')
    assert.ok(host.uiFile('workflow-designer'), 'a page contribution requires the ui module to be loadable')
    assert.deepEqual(host.contributions()[0]?.contributions.map(item => item.id), ['workflow-entry', 'workflow-designer-page'])

    const status = await host.call('workflow-designer', { action: 'status' }) as WorkflowDesignerStatus
    assert.deepEqual(status, { componentId: 'workflow-designer', version: '1.0.0', storageReady: true })
    await waitForTraceOperation(() => records, { name: 'plugin.call', componentId: 'workflow-designer', status: 'ok' })

    await assert.rejects(host.call('workflow-designer', { action: 'run' }), /unsupported workflow designer action: run/)
    await assert.rejects(host.call('workflow-designer', 'status'), /workflow designer request must be an object/)
    await assert.rejects(host.call('workflow-designer', []), /workflow designer request must be an object/)
  } finally {
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
  assert.equal(host.loaded.size, 0, 'closing the host must release the plugin fiber')
})
