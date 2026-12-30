// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { readPlatformUiHostCapabilities } from '../../../../framework/client/installation/src/platform-component-store.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'
import { scriptKeyOf } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import { resolveGlobalWorkflowsDir } from '../../../domain/workflow-designer/src/client/script-save.js'
import type { ChatPreparation, ChatRead, ChatSession, EngineStatus, ScriptCreateResult, ScriptEntry, ScriptPreview, ScriptSaveResult, ScriptsOverview, ScriptView } from '../../../domain/workflow-designer/src/contract.js'

async function fixture(root: string, answerSource: string) {
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'workflow-designer-engine-channel', emit: () => {} })
  telemetry.provide(context)
  await installClientPlatformFixture(root, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
  const apply = async (manifest: FeatureBundleManifest, directory: string, files: Record<string, string>) => {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    for (const [name, contents] of Object.entries(files)) await writeFile(join(directory, name), contents)
    await host.apply(manifest, directory)
  }
  const lifecycle = 'export async function createChrysLifecycle(){return {call:async(input)=>{'
    + "if(!input||input.action!=='chrys.engine.locate')throw new Error('unexpected chrys call '+JSON.stringify(input));"
    + `return {engine:(${answerSource})}}}}`
  await host.restore()

  const built = await build({
    entryPoints: ['business/domain/agent-adapter-icode/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
    define: { BUNDLE_VERSION: '"1.0.0"' },
    banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    plugins: [{ name: 'deterministic-lifecycle', setup(builder) {
      builder.onLoad({ filter: /agent-adapter-icode\/src\/client\/lifecycle\.ts$/ }, () => ({ contents: lifecycle, loader: 'ts' }))
      builder.onLoad({ filter: /agent-adapter-icode\/src\/client\/migration\.ts$/ }, () => ({ contents: 'export async function migrateChrysAdapter(){}', loader: 'ts' }))
    } }],
  })
  await apply(
    {
      id: 'agent-adapter-icode',
      version: '1.0.0',
      hostApi: '5',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'agent-management' },
      extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }] },
      peerActions: ['chrys.engine.locate'],
    },
    join(root, 'sources/adapter'), { 'business.mjs': built.outputFiles![0]!.text, 'contract.mjs': 'export {}' },
  )
  await apply(
    {
      id: 'agent-management',
      version: '1.0.0',
      hostApi: '5',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'platform', id: 'agent-management' },
      extensions: { defines: [{ point: 'agent.adapter', version: 1 }] },
      peerActions: ['engine.locate'],
    },
    join(root, 'sources/agent-management'),
    {
      'business.mjs': `export const version='1.0.0';export default (ctx, config) => ctx.provide('agent-management', { version, health: () => true, call: async (input, call) => { if (!input || input.action !== 'engine.locate') throw new Error('unexpected agent-management call ' + JSON.stringify(input)); const providers = config.extensions.list('agent.adapter', { version: 1 }); for (const p of providers) { const desc = await call(p.componentId, { action: 'adapter.describe' }); if (desc.actions.includes('chrys.engine.locate')) return await call(p.componentId, { action: 'chrys.engine.locate' }); } throw new Error('No installed agent adapter supports engine.locate'); } })`,
      'contract.mjs': 'export {}',
    },
  )
  const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
  await apply(artifact.manifest, join(root, 'sources/designer'), artifact.files)
  return { host, apply, close: async () => { await host.close(); await telemetry.shutdown() } }
}

const visible = (status: EngineStatus): string => `${status.problem ?? ''}\n${(status.notes ?? []).join('\n')}`

const FAKE_ENGINE = join(import.meta.dirname, '../../support/workflow-designer/fake-engine.mjs')

caseTest('the designer runs the instance the iCode management plugin selected, with its environment and self-reported roots', {
  category: 'unit',
  skip: process.platform === 'win32',
  timeout: 60_000,
  reason: 'The test-profile client has no launcher inside its isolated root, so the only place that knows which instance the user adopted is the iCode management plugin (D25). This mounts both real plugins and asserts the designer probes the selected entry with the instance environment, and that a created script is classified and written by the engine self-reported config root instead of the developer home.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-channel-'))
  try {
    const engineHome = join(root, 'engine-home')
    const configDir = join(engineHome, '.chrys')
    const sessionRoot = join(root, 'sessions-root')
    const dump = join(root, 'engine-env.txt')
    const engine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await mkdir(join(configDir, 'workflows'), { recursive: true })
    await mkdir(sessionRoot, { recursive: true })
    await writeFile(engine, '#!/bin/sh\nif [ "$1" = "--version" ]; then env > "$ENGINE_ENV_DUMP"; echo 0.28.0; exit 0; fi\nif [ "$1" = "workflow" ] && [ "$2" = "list" ]; then echo \'{ "workflows": [] }\'; exit 0; fi\necho "unknown command" >&2; exit 2\n', { mode: 0o755 })

    const answer = JSON.stringify({
      state: 'ready', entry: engine, version: '0.28.0',
      environment: { HOME: engineHome, XDG_CONFIG_HOME: join(engineHome, '.config'), ENGINE_ENV_DUMP: dump },
      config: configDir, sessionRoot,
    })
    const { host, close } = await fixture(root, answer)
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'ready')
      assert.equal(status.source, 'selected', 'the selected instance is used as-is, not guessed from a local path')
      assert.equal(status.path, engine)
      assert.equal(status.version, '0.28.0')

      const dumped = await readFile(dump, 'utf8')
      assert.match(dumped, new RegExp(`^HOME=${engineHome}$`, 'm'), 'the instance environment must reach the child process')

      const target = join(configDir, 'workflows', 'channel_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '渠道探针', workflowId: 'channel_probe', scriptPath: target }) as ScriptCreateResult
      assert.equal(created.created, true)
      assert.equal(created.entry.key, scriptKeyOf(target), 'the key is the save-path digest, fixed at creation')
      assert.equal(created.entry.source, 'global', 'a target under the engine self-reported config root is classified as a global workflow')
      assert.equal(created.entry.path, target)
      assert.ok((await stat(target)).isFile(), 'creation writes the target file where the engine discovers it')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an engine channel that reports no instance stays visible even when the official path saves the day', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Falling back to the documented official launcher is allowed, but the reason the authoritative channel did not supply an instance must remain visible in the reported status; silently substituting a source is what makes "which engine ran" unknowable.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-none-'))
  try {
    const { host, close } = await fixture(root, JSON.stringify({ state: 'none', reason: 'No iCode installation is available on this device' }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      if (status.source === 'official') {
        assert.equal(status.state, 'ready', 'the official fallback must still resolve here')
        assert.match((status.notes ?? []).join('\n'), /No iCode installation is available on this device/)
      } else {
        assert.equal(status.state, 'missing')
        assert.match(status.problem ?? '', /No iCode installation is available on this device/)
      }
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a malformed engine channel answer fails loudly instead of being read as "no engine"', {
  category: 'unit',
  timeout: 60_000,
  reason: 'A wrong payload shape across the plugin boundary means the protocol broke. Treating it as "no engine" would hide the defect behind an official-path fallback, so the designer must report the parse failure.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-malformed-'))
  try {
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready' }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'missing')
      assert.match(visible(status), /绝对路径/, 'the parse failure must be the reported reason')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the engine location peer action is direct-only and only callable by a business scope that asks for it', {
  category: 'unit',
  timeout: 60_000,
  reason: 'The new peer action widens what other business scopes may ask the iCode manager for, so the screen has to hold from both sides: a wrapped request is rejected by the target, a consumer that did not declare the exact action is rejected by the host, and a consumer that did declare it is served.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-peer-'))
  try {
    const answer = JSON.stringify({ state: 'none', reason: 'No iCode installation is available on this device' })
    const { host, apply, close } = await fixture(root, answer)
    try {
      const located = await host.call('agent-adapter-icode', { action: 'chrys.engine.locate' }) as { engine: { state: string; reason?: string } }
      assert.equal(located.engine.state, 'none')
      await assert.rejects(host.call('agent-adapter-icode', { action: 'chrys.engine.locate', command: { action: 'chrys.engine.locate' } }), /direct request/)

      const consumer = (id: string, dependencies: FeatureBundleManifest['dependencies']) => apply(
        { id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id }, ...(dependencies ? { dependencies } : {}) },
        join(root, 'sources', id),
        { 'business.mjs': `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:(input,call)=>call('agent-adapter-icode',{action:'chrys.engine.locate'})})`, 'contract.mjs': 'export {}' },
      )

      await consumer('fixture-undeclared', [{ componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0' }])
      await assert.rejects(host.call('fixture-undeclared', { action: 'probe' }), /ownership boundary/)

      await consumer('fixture-declared', [{ componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0', actions: ['chrys.engine.locate'] }])
      assert.deepEqual(await host.call('fixture-declared', { action: 'probe' }), { engine: { state: 'none', reason: 'No iCode installation is available on this device' } })
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('scripts.overview joins engine discovery with the registry and skips sources the contract does not know', {
  category: 'unit',
  timeout: 60_000,
  reason: 'The entry view is the engine discovery joined with the plugin registry (§5): an entered script must appear exactly once under its registry key (entered:true), unentered ones appear with the key derived from their path (entered:false, so a later scripts.enter lands on the same key), and a source the contract does not define must be skipped instead of rendering an unenterable entry as clickable. Builtin examples stay entered:false until saved as a new workflow id. The overview also carries globalWorkflowsDirectory — the workflows directory under the engine self-reported config root, the very same source the create hard gate uses — which the new-workflow dialog\'s global scope composes its save path from; the fixture injects a config root here so the self-reported value is asserted exactly (the machine-rule fallback is covered by the cases without an injected config).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-overview-join-'))
  try {
    const sources = join(root, '.chrys', 'workflows')
    await mkdir(sources, { recursive: true })
    const script = (title: string) => `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("${title}")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`
    const alpha = join(sources, 'alpha.py')
    const beta = join(sources, 'beta.py')
    const weird = join(sources, 'weird.py')
    const demo = join(sources, 'demo.py')
    await writeFile(alpha, script('Alpha'))
    await writeFile(beta, script('Beta'))
    await writeFile(weird, script('Weird'))
    await writeFile(demo, script('Demo'))
    const listing = JSON.stringify({ workflows: [
      { id: 'alpha', source: 'global', title: 'Alpha', path: alpha },
      { id: 'beta', source: 'project', title: 'Beta', path: beta },
      { id: 'weird', source: 'mystery', title: 'Weird', path: weird },
      { id: 'demo', source: 'builtin', title: 'Demo', path: demo },
    ] })
    const engine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(engine, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.28.0; exit 0; fi\nif [ "$1" = "workflow" ] && [ "$2" = "list" ]; then echo '${listing}'; exit 0; fi\necho "unknown command" >&2; exit 2\n`, { mode: 0o755 })

    const configRoot = join(root, 'engine-config')
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: engine, version: '0.28.0', config: configRoot }))
    try {
      const entered = await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: alpha, workflowId: 'alpha', title: 'Alpha', source: 'global' }) as ScriptEntry
      assert.equal(entered.entered, true)
      assert.equal(entered.key, scriptKeyOf(alpha))

      const overview = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      assert.deepEqual(overview.engine, { available: true })
      assert.equal(overview.globalWorkflowsDirectory, join(configRoot, 'workflows'), 'the overview reports the engine self-reported config root’s workflows directory (the same source the create hard gate uses)')
      const byPath = new Map(overview.entries.flatMap(entry => entry.path === undefined ? [] : [[entry.path, entry] as const]))
      assert.equal(overview.entries.filter(entry => entry.path === alpha).length, 1, 'an entered script must appear exactly once: registry and discovery are joined, not concatenated')
      const joined = byPath.get(alpha)!
      assert.equal(joined.entered, true)
      assert.equal(joined.key, scriptKeyOf(alpha))
      const discovered = byPath.get(beta)!
      assert.equal(discovered.entered, false)
      assert.equal(discovered.key, scriptKeyOf(beta), 'an unentered script is keyed by its path so a later scripts.enter lands on the same key')
      assert.equal(discovered.source, 'project')
      const builtin = byPath.get(demo)!
      assert.equal(builtin.entered, false)
      assert.equal(builtin.source, 'builtin')
      assert.equal(byPath.has(weird), false, 'a source the contract does not define must be skipped, not offered as an entry')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an engine-unconfirmed workflow opens from the entry surface and adopts the engine-confirmed title on the next refresh', {
  category: 'unit',
  timeout: 60_000,
  reason: 'The engine list reports only previously confirmed metadata: a freshly placed .py carries title:"" even though its WorkflowBuilder title is right there in the file, and the old enter gate turned that into "title is required" — every unconfirmed workflow was unopenable from this product. The overview must derive the display name from the file itself (static parse, never executing code), scripts.enter must accept the empty observed title and register the derived name, and once the TUI preview confirms the file (the fake engine starts reporting the ledgered title) the next overview must adopt the authoritative name for the registered entry and keep it as a registry fact. create keeps rejecting an empty title — the new-workflow form rule is untouched.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-enter-title-'))
  try {
    const sources = join(root, '.chrys', 'workflows')
    await mkdir(sources, { recursive: true })
    const tour = join(sources, 'tour.py')
    await writeFile(tour, 'from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("权威前的文件名")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n')
    const listing = join(root, 'listing.json')
    const respond = async (title: string) => {
      await writeFile(listing, JSON.stringify({ workflows: [{ id: 'tour', source: 'project', title, path: tour }] }))
    }
    await respond('')
    const engine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(engine, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.28.0; exit 0; fi\nif [ "$1" = "workflow" ] && [ "$2" = "list" ]; then cat "$ENGINE_LISTING"; exit 0; fi\necho "unknown command" >&2; exit 2\n', { mode: 0o755 })
    const configRoot = join(root, 'engine-config')
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: engine, version: '0.28.0', config: configRoot, environment: { ENGINE_LISTING: listing } }))
    try {
      const first = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      const unconfirmed = first.entries.find(entry => entry.path === tour)
      assert.ok(unconfirmed, 'the unconfirmed workflow is listed')
      assert.equal(unconfirmed.entered, false)
      assert.equal(unconfirmed.title, '权威前的文件名', 'the display name is derived from the file, not the empty engine metadata')
      const entered = await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: tour, workflowId: 'tour', title: '', source: 'project' }) as ScriptEntry
      assert.equal(entered.entered, true, 'the empty observed title no longer blocks entering (the old gate raised title is required)')
      assert.equal(entered.title, '权威前的文件名', 'the registry name is the derived file title')

      await assert.rejects(
        host.call('workflow-designer', { action: 'script.create', title: '', workflowId: 'never_flow', scriptPath: join(configRoot, 'workflows', 'never_flow.py') }),
        /title is required/,
      )

      await respond('确认后的权威名')
      const second = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      const adopted = second.entries.find(entry => entry.path === tour)
      assert.ok(adopted)
      assert.equal(adopted.entered, true)
      assert.equal(adopted.title, '确认后的权威名', 'the confirmed engine title is adopted on the next overview refresh')
      await writeFile(listing, JSON.stringify({ workflows: [] }))
      const third = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      const persisted = third.entries.find(entry => entry.path === tour)
      assert.ok(persisted)
      assert.equal(persisted.title, '确认后的权威名', 'the adopted name is a registry fact, not a per-request display')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('scripts.overview keeps the registry entries when the engine cannot list workflows', {
  category: 'unit',
  timeout: 60_000,
  reason: 'The engine is only one half of the entry view: when discovery fails, the local facts (entered scripts, their unsaved state) must still come back with engine.available=false and the real reason — swallowing them into an empty list would hide the user’s own work behind an engine outage. Old-version draft entries (no save path, pre-D79 layout) are the one registry fact that must stay hidden: the entry view has no draft group any more. The global workflows directory is engine-independent in the same spirit: it keeps the machine-rule fallback value during the outage, so the new-workflow dialog’s 全局 scope can still compose a save path that can never disagree with the create hard gate (same source).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-overview-failed-'))
  try {
    const engine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(engine, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.28.0; exit 0; fi\necho "engine discovery is broken" >&2; exit 1\n', { mode: 0o755 })

    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: engine, version: '0.28.0' }))
    try {
      const target = join(root, '.chrys', 'workflows', 'local_draft.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '本地脚本', workflowId: 'local_draft', scriptPath: target }) as ScriptCreateResult
      assert.equal(created.created, true)

      const dataDirectory = join(root, 'plugins', 'workflow-designer', 'data')
      const registryPath = join(dataDirectory, 'scripts.json')
      const registry = JSON.parse(await readFile(registryPath, 'utf8')) as { version: number; entries: Record<string, Record<string, unknown>> }
      registry.entries['draft-0d5c9a1b-2e34-4f67-89ab-cdef01234567'] = { title: '旧版草稿', workflowId: 'legacy_draft' }
      await writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`)

      const overview = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      assert.equal(overview.engine.available, false)
      assert.match(overview.engine.reason ?? '', /读取工作流列表失败/, 'the real discovery failure must reach the entry view')
      assert.equal(overview.globalWorkflowsDirectory, resolveGlobalWorkflowsDir(), 'the global workflows directory survives an engine outage: the same machine-rule fallback the create hard gate uses')
      assert.equal(overview.entries.length, 1, 'registry entries are local facts and must survive an engine failure')
      assert.equal(overview.entries[0]?.key, created.entry.key)
      assert.equal(overview.entries[0]?.entered, true)
      assert.equal(overview.entries[0]?.source, 'project', '目标不在引擎全局目录之下：按项目作用域分类')
      assert.equal(overview.entries.some(entry => entry.source === 'draft'), false, 'an old-version draft entry (no scriptPath) is no longer offered by the entry view')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('scripts.overview with a chosen directory filters registry project entries outside it', {
  category: 'unit',
  timeout: 60_000,
  reason: 'Once a directory is chosen the project group promises "scripts of this repository" (§5.6): the engine lists with that directory as its root, so a registry project entry whose scriptPath lives under a different directory must not be returned — keeping it would make the group name a lie. Project entries inside the directory, global entries, and engine-discovered entries are not affected by the filter.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-overview-scoped-'))
  try {
    const repo = join(root, 'repo')
    const elsewhere = join(root, 'elsewhere')
    const script = (title: string) => `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("${title}")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`
    const inside = join(repo, '.chrys', 'workflows', 'inside_probe.py')
    const dotted = join(repo, '.chrys', 'workflows', '..probe.py')
    const outside = join(elsewhere, '.chrys', 'workflows', 'outside_probe.py')
    const global = join(root, '.chrys', 'workflows', 'shared_probe.py')
    const discovered = join(repo, '.chrys', 'workflows', 'discovered_probe.py')
    await mkdir(join(repo, '.chrys', 'workflows'), { recursive: true })
    await mkdir(join(elsewhere, '.chrys', 'workflows'), { recursive: true })
    await mkdir(join(root, '.chrys', 'workflows'), { recursive: true })
    await writeFile(inside, script('Inside'))
    await writeFile(dotted, script('Dotted'))
    await writeFile(outside, script('Outside'))
    await writeFile(global, script('Shared'))
    const listing = JSON.stringify({ workflows: [
      { id: 'discovered_probe', source: 'project', title: 'Discovered', path: discovered },
    ] })
    const engine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(engine, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.28.0; exit 0; fi\nif [ "$1" = "workflow" ] && [ "$2" = "list" ]; then echo '${listing}'; exit 0; fi\necho "unknown command" >&2; exit 2\n`, { mode: 0o755 })

    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: engine, version: '0.28.0' }))
    try {
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: inside, workflowId: 'inside_probe', title: 'Inside', source: 'project' })
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: dotted, workflowId: 'dotted_probe', title: 'Dotted', source: 'project' })
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: outside, workflowId: 'outside_probe', title: 'Outside', source: 'project' })
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: global, workflowId: 'shared_probe', title: 'Shared', source: 'global' })

      const overview = await host.call('workflow-designer', { action: 'scripts.overview', directory: repo }) as ScriptsOverview
      assert.deepEqual(overview.engine, { available: true })
      assert.equal(overview.globalWorkflowsDirectory, resolveGlobalWorkflowsDir(), 'no engine config injected: the global workflows directory falls back to the machine rule (same source as the create hard gate)')
      const paths = overview.entries.flatMap(entry => entry.path === undefined ? [] : [entry.path])
      assert.ok(paths.includes(inside), 'a project entry saved inside the chosen directory is kept')
      assert.ok(paths.includes(dotted), 'a project entry whose filename starts with ".." is still inside the directory (only path segments are excluded)')
      assert.ok(paths.includes(global), 'a global registry entry is not scoped to the chosen directory')
      assert.ok(paths.includes(discovered), 'engine discovery rooted at the chosen directory still contributes its entries')
      assert.equal(paths.includes(outside), false, 'a registry project entry under another directory must not leak into the scoped overview')
      const scoped = overview.entries.find(entry => entry.path === inside)!
      assert.equal(scoped.source, 'project')
      assert.equal(scoped.entered, true)
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('scripts.overview without a directory keeps every registry entry', {
  category: 'unit',
  timeout: 60_000,
  reason: 'The directory filter must be scoped to requests that actually carry a directory (§5.6): without one the overview keeps every registry entry, because a project script saved earlier has to stay reachable from the entry view — reopening the dialog without a selected directory must not look like the script disappeared.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-overview-unscoped-'))
  try {
    const repo = join(root, 'repo')
    const elsewhere = join(root, 'elsewhere')
    const script = (title: string) => `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("${title}")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`
    const inside = join(repo, '.chrys', 'workflows', 'inside_probe.py')
    const outside = join(elsewhere, '.chrys', 'workflows', 'outside_probe.py')
    const global = join(root, '.chrys', 'workflows', 'shared_probe.py')
    const discovered = join(repo, '.chrys', 'workflows', 'discovered_probe.py')
    await mkdir(join(repo, '.chrys', 'workflows'), { recursive: true })
    await mkdir(join(elsewhere, '.chrys', 'workflows'), { recursive: true })
    await mkdir(join(root, '.chrys', 'workflows'), { recursive: true })
    await writeFile(inside, script('Inside'))
    await writeFile(outside, script('Outside'))
    await writeFile(global, script('Shared'))
    const listing = JSON.stringify({ workflows: [
      { id: 'discovered_probe', source: 'project', title: 'Discovered', path: discovered },
    ] })
    const engine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(engine, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.28.0; exit 0; fi\nif [ "$1" = "workflow" ] && [ "$2" = "list" ]; then echo '${listing}'; exit 0; fi\necho "unknown command" >&2; exit 2\n`, { mode: 0o755 })

    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: engine, version: '0.28.0' }))
    try {
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: inside, workflowId: 'inside_probe', title: 'Inside', source: 'project' })
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: outside, workflowId: 'outside_probe', title: 'Outside', source: 'project' })
      await host.call('workflow-designer', { action: 'scripts.enter', scriptPath: global, workflowId: 'shared_probe', title: 'Shared', source: 'global' })

      const overview = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      assert.deepEqual(overview.engine, { available: true })
      assert.equal(overview.globalWorkflowsDirectory, resolveGlobalWorkflowsDir(), 'no engine config injected: the global workflows directory falls back to the machine rule (same source as the create hard gate)')
      const paths = overview.entries.flatMap(entry => entry.path === undefined ? [] : [entry.path])
      for (const path of [inside, outside, global, discovered]) {
        assert.ok(paths.includes(path), `the unscoped overview keeps the entry at ${path}`)
      }
      assert.equal(overview.entries.filter(entry => entry.path === outside).length, 1, 'the project entry under another directory is still returned exactly once without a chosen directory')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a hung engine command started by a background prepare is force-killed when the plugin is disabled', {
  category: 'unit',
  skip: process.platform === 'win32',
  timeout: 60_000,
  reason: 'One-shot engine commands are child processes that must not outlive the plugin: dispose aborts them and SIGKILLs after the grace window. A hung engine that ignores SIGTERM is the only way to observe the kill actually landing, so the assertion is that the pid the fake engine recorded no longer exists once the host has closed. The hung command is triggered from the background session preparation rather than an in-flight call, because the host drains in-flight calls before disposing and a stuck call would time the drain out instead.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-hang-'))
  const pidFile = join(root, 'hung-engine.pid')
  const previousBinary = process.env.ICODE_CHRYS_BINARY
  const previousHangAfter = process.env.FAKE_ENGINE_PROBE_HANG_AFTER
  const previousPidFile = process.env.FAKE_ENGINE_PID_FILE
  process.env.ICODE_CHRYS_BINARY = FAKE_ENGINE
  process.env.FAKE_ENGINE_PROBE_HANG_AFTER = '1'
  process.env.FAKE_ENGINE_PID_FILE = pidFile
  try {
    const { host, close } = await fixture(root, 'null')
    try {
      const overview = await host.call('workflow-designer', { action: 'scripts.overview' }) as ScriptsOverview
      assert.equal(overview.engine.available, true, '挂起之前的第一趟总览应正常返回')

      const created = await host.call('workflow-designer', { action: 'script.create', title: '挂起探针', workflowId: 'hang_probe', scriptPath: join(root, '.chrys', 'workflows', 'hang_probe.py') }) as ScriptCreateResult
      assert.equal(created.created, true)
      await host.call('workflow-designer', { action: 'session.prepare', key: created.entry.key })

      const started = Date.now() + 10_000
      while (!(await stat(pidFile).then(() => true, () => false))) {
        if (Date.now() > started) throw new Error('假引擎没有在期限内写下 pid 文件')
        await delay(100)
      }
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      assert.ok(Number.isSafeInteger(pid) && pid > 0, `pid 文件内容不合法：${String(pid)}`)

      await close()
      const gone = Date.now() + 10_000
      for (;;) {
        try {
          process.kill(pid, 0)
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH', `检查进程失败：${String(error)}`)
          return
        }
        if (Date.now() > gone) throw new Error(`挂起的引擎进程（pid ${String(pid)}）在插件停用后仍活着`)
        await delay(100)
      }
    } finally {
      await close()
    }
  } finally {
    if (previousBinary === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = previousBinary
    if (previousHangAfter === undefined) delete process.env.FAKE_ENGINE_PROBE_HANG_AFTER
    else process.env.FAKE_ENGINE_PROBE_HANG_AFTER = previousHangAfter
    if (previousPidFile === undefined) delete process.env.FAKE_ENGINE_PID_FILE
    else process.env.FAKE_ENGINE_PID_FILE = previousPidFile
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a first prompt records the session id onto the creation key, and the recorded id drives the restore', {
  category: 'unit',
  timeout: 120_000,
  reason: 'The key is the save-path digest fixed at creation (D79), so the persistence callback addressed by the session cwd can never miss its registry entry — there is no rekeying left to survive. Driving the real plugin on a mounted host with a deterministic engine double (session/new → id, prompt → permission) proves the chain: the first prompt lands the session id on the very key the chat was created with, a save on that key only writes content and cannot invalidate the page-held key, the second message keeps working on the live session, and releasing then preparing again restores that very session from the recorded id.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-session-'))
  const previousAcpSession = process.env.FAKE_ACP_SESSION_ID
  const sessionId = '3f1c0d9e-7b2a-4c5d-8e6f-0a1b2c3d4e5f'
  process.env.FAKE_ACP_SESSION_ID = sessionId
  try {
    const engineHome = join(root, 'engine-home')
    const configDir = join(engineHome, '.chrys')
    const sessionRoot = join(root, 'sessions-root')
    await mkdir(configDir, { recursive: true })
    await mkdir(sessionRoot, { recursive: true })
    const { host, close } = await fixture(root, JSON.stringify({
      state: 'ready', entry: FAKE_ENGINE, version: '0.29.0',
      environment: { HOME: engineHome }, config: configDir, sessionRoot,
    }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'ready', `the deterministic engine must resolve through the channel: ${JSON.stringify(status)}`)

      const target = join(configDir, 'workflows', 'session_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '会话探针', workflowId: 'session_probe', scriptPath: target }) as ScriptCreateResult
      assert.equal(created.created, true)
      const key = created.entry.key
      assert.equal(key, scriptKeyOf(target), 'the key is the save-path digest, fixed at creation')

      const readOf = async (): Promise<ChatRead> =>
        await host.call('workflow-designer', { action: 'session.read', key, cursor: 0 }) as ChatRead
      const waitForSession = async (): Promise<ChatSession> => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const read = await readOf()
          if (read.preparation.state === 'ready') return read.preparation.session
          assert.equal(read.preparation.state, 'preparing', JSON.stringify(read.preparation))
          await delay(25)
        }
        throw new Error('the session never became ready')
      }

      await host.call('workflow-designer', { action: 'session.prepare', key })
      const session = await waitForSession()
      assert.equal(session.resumed, false, 'a fresh definition has no recorded session yet')
      assert.equal(session.sessionId, sessionId)

      assert.deepEqual(await host.call('workflow-designer', { action: 'session.send', key, text: '把标题改一下' }), { accepted: true })
      let requestKey: string | undefined
      for (let attempt = 0; attempt < 200 && requestKey === undefined; attempt += 1) {
        requestKey = (await readOf()).permissions[0]?.requestKey
        if (requestKey === undefined) await delay(25)
      }
      assert.ok(requestKey !== undefined, 'the engine permission request never arrived')
      assert.deepEqual(await host.call('workflow-designer', { action: 'session.answer', key, requestKey, decision: 'allow' }), { answered: true })
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (!(await readOf()).streaming) break
        await delay(25)
      }
      assert.equal((await readOf()).streaming, false, 'the answered turn must finish')

      const view = await host.call('workflow-designer', { action: 'script.read', key }) as ScriptView
      const dataDirectory = dirname(dirname(dirname(view.sessionScriptPath)))
      const registry = JSON.parse(await readFile(join(dataDirectory, 'scripts.json'), 'utf8')) as { entries: Record<string, { chatSessionId?: string }> }
      assert.equal(registry.entries[key]?.chatSessionId, sessionId, 'the first prompt records the session id onto the creation key')

      const saved = await host.call('workflow-designer', { action: 'script.save', key }) as ScriptSaveResult
      assert.equal(saved.saved, true)
      assert.equal(saved.path, target, 'the save writes back to the path fixed at creation')
      assert.equal(saved.view.key, key, 'saving only writes content: the key never moves')
      assert.deepEqual(await host.call('workflow-designer', { action: 'session.send', key, text: '再加一句' }), { accepted: true }, 'the live session keeps accepting prompts after a same-key save')
      let secondRequestKey: string | undefined
      for (let attempt = 0; attempt < 200 && secondRequestKey === undefined; attempt += 1) {
        secondRequestKey = (await readOf()).permissions[0]?.requestKey
        if (secondRequestKey === undefined) await delay(25)
      }
      assert.ok(secondRequestKey !== undefined, 'the second turn must reach its permission request')
      assert.deepEqual(await host.call('workflow-designer', { action: 'session.answer', key, requestKey: secondRequestKey, decision: 'allow' }), { answered: true })
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (!(await readOf()).streaming) break
        await delay(25)
      }
      assert.equal((await readOf()).streaming, false, 'the second turn must finish')

      assert.deepEqual(await host.call('workflow-designer', { action: 'session.release', key }), { released: true })
      await host.call('workflow-designer', { action: 'session.prepare', key })
      const resumed = await waitForSession()
      assert.equal(resumed.resumed, true, 'the recorded id must drive the restore')
      assert.equal(resumed.sessionId, sessionId)
      assert.ok((await readOf()).events.some(event => event.kind === 'restored'), 'the restored conversation is replayed as events')
    } finally {
      await close()
    }
  } finally {
    if (previousAcpSession === undefined) delete process.env.FAKE_ACP_SESSION_ID
    else process.env.FAKE_ACP_SESSION_ID = previousAcpSession
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.create over the channel refuses a save location outside both discovery roots, hard, even with confirmOverwrite', {
  category: 'unit',
  timeout: 120_000,
  reason: 'Hard constraint (product decision): the engine discovers project workflows only under <project root>/.chrys/workflows (and globals only under the self-reported config root\'s workflows directory), so a save location outside both roots yields a script that icode workflow list and the TUI will never show — it cannot be run. Over the host channel the create must reject with the location error verbatim (引擎发现不了 → 两个合法位置 → 请另选位置，全局目录为引擎自报实际路径), a confirmOverwrite retry must reject identically (the gate runs before occupancy, so the flag cannot rescue it), and nothing may reach the disk (target, registry entry, key directory); a path already inside the segment still creates as before over the same channel.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-refuse-'))
  try {
    const engineHome = join(root, 'engine-home')
    const configDir = join(engineHome, '.chrys')
    const sessionRoot = join(root, 'sessions-root')
    await mkdir(configDir, { recursive: true })
    await mkdir(sessionRoot, { recursive: true })
    const { host, close } = await fixture(root, JSON.stringify({
      state: 'ready', entry: FAKE_ENGINE, version: '0.29.0',
      environment: { HOME: engineHome }, config: configDir, sessionRoot,
    }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'ready', `the deterministic engine must resolve through the channel: ${JSON.stringify(status)}`)

      const globalDir = join(configDir, 'workflows')
      const hidden = join(root, 'flows', 'hidden_probe.py')
      const refusal = `引擎发现不了 ${join(root, 'flows')} 下的工作流：保存位置必须在 ${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下（workflow list 与 TUI 只认这两处），否则无法被运行。请另选位置。`
      const blocked = await host.call('workflow-designer', { action: 'script.create', title: '隐蔽位置', workflowId: 'hidden_probe', scriptPath: hidden })
        .then(() => { throw new Error('段外的保存位置必须被位置硬门拒绝') }, (error: unknown) => error as Error)
      assert.ok(blocked.message.includes(refusal), `消息按生产口径点名两个合法位置（got ${blocked.message}）`)
      assert.ok(blocked.message.includes('引擎发现不了'), `后果讲清「引擎发现不了」（got ${blocked.message}）`)
      const forced = await host.call('workflow-designer', { action: 'script.create', title: '隐蔽位置', workflowId: 'hidden_probe', scriptPath: hidden, confirmOverwrite: true })
        .then(() => { throw new Error('confirmOverwrite 不得越过位置硬门') }, (error: unknown) => error as Error)
      assert.ok(forced.message.includes(refusal), `重试仍抛同一位置错误（got ${forced.message}）`)
      await assert.rejects(stat(hidden), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT', '被拒的创建不写出目标')
      await assert.rejects(host.call('workflow-designer', { action: 'script.read', key: scriptKeyOf(hidden) }), /找不到这个编排对象/, '注册表无条目')
      await assert.rejects(
        stat(join(root, 'plugins', 'workflow-designer', 'data', 'scripts', scriptKeyOf(hidden))),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
        '键目录未建',
      )

      const visible = join(root, '.chrys', 'workflows', 'visible_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '合规位置', workflowId: 'visible_probe', scriptPath: visible }) as ScriptCreateResult
      assert.equal(created.created, true, '段下的 project 路径照常创建')
      assert.equal(created.entry.source, 'project')
      assert.ok((await stat(visible)).isFile())
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.delete on a never-prepared script clears the entry, the target file and the session directory', {
  category: 'unit',
  timeout: 120_000,
  reason: 'Deletion (D80) is registry-driven and all-or-nothing: the entry, the target script and the session directory must all disappear, and a key with no entry left must be refused as "orchestration target not found" instead of answering deleted twice. A key that was never prepared is exactly the no-session branch — the snapshot refusal means "no session", so the deletion must proceed.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-delete-'))
  try {
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: FAKE_ENGINE, version: '0.29.0' }))
    try {
      const target = join(root, '.chrys', 'workflows', 'delete_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '删除探针', workflowId: 'delete_probe', scriptPath: target }) as ScriptCreateResult
      assert.equal(created.created, true)
      const key = created.entry.key
      assert.ok((await stat(target)).isFile(), 'creation wrote the target file')

      assert.deepEqual(await host.call('workflow-designer', { action: 'script.delete', key }), { deleted: true })

      const dataDirectory = join(root, 'plugins', 'workflow-designer', 'data')
      await assert.rejects(host.call('workflow-designer', { action: 'script.read', key }), /找不到这个编排对象/, 'the registry entry is gone')
      await assert.rejects(stat(target), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT', 'the target script file is removed')
      await assert.rejects(stat(join(dataDirectory, 'scripts', key)), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT', 'the session directory is removed')

      await assert.rejects(host.call('workflow-designer', { action: 'script.delete', key }), /找不到这个编排对象/)
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.delete refuses a script whose session is mid-turn, and deletes it once the turn has ended', {
  category: 'unit',
  timeout: 120_000,
  reason: 'A session running a turn must not be deleted underneath the user (the turn would be killed mid-flight): the delete action reads the live snapshot and refuses while it is streaming, with a message that says exactly that. The fake ACP server parks its prompt on a permission request, which is a real mid-turn window; once the turn is answered and finished, the very same key must delete cleanly.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-delete-busy-'))
  const previousAcpSession = process.env.FAKE_ACP_SESSION_ID
  const sessionId = '7c3b8e2f-41d6-4a59-9b0c-1d2e3f4a5b6c'
  process.env.FAKE_ACP_SESSION_ID = sessionId
  try {
    const { host, close } = await fixture(root, JSON.stringify({
      state: 'ready', entry: FAKE_ENGINE, version: '0.29.0',
    }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'ready', `the deterministic engine must resolve through the channel: ${JSON.stringify(status)}`)

      const target = join(root, '.chrys', 'workflows', 'busy_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '忙线探针', workflowId: 'busy_probe', scriptPath: target }) as ScriptCreateResult
      assert.equal(created.created, true)
      const key = created.entry.key

      const readOf = async (): Promise<ChatRead> =>
        await host.call('workflow-designer', { action: 'session.read', key, cursor: 0 }) as ChatRead
      const waitForSession = async (): Promise<ChatSession> => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const read = await readOf()
          if (read.preparation.state === 'ready') return read.preparation.session
          assert.equal(read.preparation.state, 'preparing', JSON.stringify(read.preparation))
          await delay(25)
        }
        throw new Error('the session never became ready')
      }

      await host.call('workflow-designer', { action: 'session.prepare', key })
      const session = await waitForSession()
      assert.equal(session.resumed, false, 'a fresh definition has no recorded session yet')

      assert.deepEqual(await host.call('workflow-designer', { action: 'session.send', key, text: '跑一个回合' }), { accepted: true })
      let requestKey: string | undefined
      for (let attempt = 0; attempt < 200 && requestKey === undefined; attempt += 1) {
        requestKey = (await readOf()).permissions[0]?.requestKey
        if (requestKey === undefined) await delay(25)
      }
      assert.ok(requestKey !== undefined, 'the engine permission request never arrived')
      assert.equal((await readOf()).streaming, true, 'the turn is streaming while the permission is pending')

      await assert.rejects(host.call('workflow-designer', { action: 'script.delete', key }), /正在执行回合/, 'a mid-turn session must not be deleted')
      assert.ok((await stat(target)).isFile(), 'the refusal must leave the target file in place')

      assert.deepEqual(await host.call('workflow-designer', { action: 'session.answer', key, requestKey, decision: 'allow' }), { answered: true })
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (!(await readOf()).streaming) break
        await delay(25)
      }
      assert.equal((await readOf()).streaming, false, 'the answered turn must finish')

      assert.deepEqual(await host.call('workflow-designer', { action: 'script.delete', key }), { deleted: true })
      await assert.rejects(host.call('workflow-designer', { action: 'script.read', key }), /找不到这个编排对象/, 'the registry entry is gone')
      await assert.rejects(stat(target), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT', 'the target script file is removed')
    } finally {
      await close()
    }
  } finally {
    if (previousAcpSession === undefined) delete process.env.FAKE_ACP_SESSION_ID
    else process.env.FAKE_ACP_SESSION_ID = previousAcpSession
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.delete on a discovered-but-never-entered entry removes the target file directly from the caller\'s facts, inside or outside the data directory', {
  category: 'unit',
  timeout: 120_000,
  reason: 'B1 (review P1, revised): the entry view offers engine-discovered scripts with entered:false — a registry-less row whose key is only the path digest, so a delete that understands only registry keys would strand a discovered-but-unentered script forever. The delete must work from the caller\'s discovery facts alone: the request carries { key, discovered: { scriptPath, source } } taken from the row the user saw, business verifies the path digest equals the key (a different real path must surface the original not-found error and must stay untouched — no removing arbitrary paths under a key\'s name), refuses builtin rows (the engine\'s own files), and removes the target file directly. No workspace is built and the source file is never read (an unreadable source can no longer block deletion), and no engine-list round-trip is needed, so a repository entry outside the plugin data directory — where a discovery-list lookup rooted at the data directory would never see it, the review\'s blind spot — is deletable too. rm is force-idempotent: deleting the already-gone target with the same facts still answers deleted:true, while a bare key delete keeps refusing with the original not-found error.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wd-engine-delete-discovered-')))
  try {
    const repo = join(root, 'repo')
    const script = (title: string) => `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("${title}")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`
    const target = join(repo, '.chrys', 'workflows', 'never_entered.py')
    const decoy = join(repo, '.chrys', 'workflows', 'decoy.py')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, script('未进入'))
    await writeFile(decoy, script('替身'))
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: FAKE_ENGINE, version: '0.29.0' }))
    try {
      const overview = await host.call('workflow-designer', { action: 'scripts.overview', directory: repo }) as ScriptsOverview
      assert.deepEqual(overview.engine, { available: true })
      const row = overview.entries.find(entry => entry.path === target)
      assert.ok(row !== undefined, 'the fake engine must list the repo corpus under the chosen directory')
      assert.equal(row.entered, false)
      assert.equal(row.key, scriptKeyOf(target), '未进入条目的键是路径摘要（派生，注册表无此键）')
      assert.equal(row.source, 'project')
      const key = row.key

      await assert.rejects(
        host.call('workflow-designer', { action: 'script.delete', key, discovered: { scriptPath: target, source: 'builtin' } }),
        /内置示例是引擎自己的文件，不可删除。/,
        'builtin 是引擎自己的文件：即使路径摘要匹配也拒绝删除',
      )
      assert.ok((await stat(target)).isFile(), '被拒绝的删除不得移走目标文件')

      assert.deepEqual(
        await host.call('workflow-designer', { action: 'script.delete', key, discovered: { scriptPath: target, source: 'project' } }),
        { deleted: true },
      )
      await assert.rejects(stat(target), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT', '净效果：目标文件被删除')
      await assert.rejects(host.call('workflow-designer', { action: 'script.read', key }), /找不到这个编排对象/, '注册表从未有这个键的条目')
      await assert.rejects(
        stat(join(root, 'plugins', 'workflow-designer', 'data', 'scripts', key)),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
        '不建工作区：会话目录从未创建（删除不进入、无残留）',
      )

      assert.deepEqual(
        await host.call('workflow-designer', { action: 'script.delete', key, discovered: { scriptPath: target, source: 'project' } }),
        { deleted: true },
        '目标已不在＝幂等成功，不得报错',
      )

      await assert.rejects(
        host.call('workflow-designer', { action: 'script.delete', key, discovered: { scriptPath: decoy, source: 'project' } }),
        new RegExp(`找不到这个编排对象：${key}`),
        '挂羊头卖狗肉被挡：路径摘要对不上键＝原始错误，不得移除任意路径',
      )
      assert.ok((await stat(decoy)).isFile(), '被顶替的路径原样保留')

      await assert.rejects(host.call('workflow-designer', { action: 'script.delete', key }), /找不到这个编排对象/, '不带发现事实的键删除仍如实报「找不到」')
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('an overwrite create retires the live session behind the same key: idle it collapses for a brand-new session, mid-turn it refuses like delete', {
  category: 'unit',
  timeout: 180_000,
  reason: 'Review P1: the creation key is the save-path digest and does not change on an overwrite create, so the registry reset never touches the live chats entry — beginPrepare would hit usable() and hand the old Agent (its context and replay) to the freshly created workflow page, the opposite of the takeover semantics (对话历史指针一并重置，chatSessionId 不继承). The disposal must mirror the D80 delete guard: refuse while the session is streaming a turn, collapse the idle session so the next prepare goes through a brand-new session/new. Proof: the overwritten entry answers read with 还没准备好 (the live entry really dropped), the post-overwrite prepare issues a second session/new on the same session directory per the fake ACP wire record (a reused session touches no wire) and its replay carries none of the first turn\'s messages; the mid-turn branch refuses with the waiting message while the turn keeps running answerably on the old session, and the retry after the turn ends completes the takeover to another brand-new session.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'wd-engine-overwrite-'))
  const previousAcpSession = process.env.FAKE_ACP_SESSION_ID
  const previousAcpRecord = process.env.FAKE_ACP_RECORD
  const acpRecord = join(root, 'acp-record.jsonl')
  const SESSION_ID = '0f1e2d3c-4b5a-4968-87d5-9a8b7c6d5e4f'
  process.env.FAKE_ACP_SESSION_ID = SESSION_ID
  process.env.FAKE_ACP_RECORD = acpRecord
  try {
    const engineHome = join(root, 'engine-home')
    const configDir = join(engineHome, '.chrys')
    const sessionRoot = join(root, 'sessions-root')
    await mkdir(configDir, { recursive: true })
    await mkdir(sessionRoot, { recursive: true })
    const { host, close } = await fixture(root, JSON.stringify({
      state: 'ready', entry: FAKE_ENGINE, version: '0.29.0',
      environment: { HOME: engineHome }, config: configDir, sessionRoot,
    }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'ready', `the deterministic engine must resolve through the channel: ${JSON.stringify(status)}`)

      const target = join(configDir, 'workflows', 'overwrite_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '覆盖探针', workflowId: 'overwrite_probe', scriptPath: target }) as ScriptCreateResult
      assert.equal(created.created, true)
      const key = created.entry.key
      assert.equal(key, scriptKeyOf(target), 'the key is the save-path digest, fixed at creation')

      const readOf = async (forKey: string): Promise<ChatRead> =>
        await host.call('workflow-designer', { action: 'session.read', key: forKey, cursor: 0 }) as ChatRead
      const waitForSession = async (forKey: string): Promise<ChatSession> => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const read = await readOf(forKey)
          if (read.preparation.state === 'ready') return read.preparation.session
          assert.equal(read.preparation.state, 'preparing', JSON.stringify(read.preparation))
          await delay(25)
        }
        throw new Error('the session never became ready')
      }
      const liveSessionOf = async (forKey: string): Promise<ChatSession | undefined> => {
        const read = await readOf(forKey)
        return read.preparation.state === 'ready' ? read.preparation.session : undefined
      }
      const factsOf = async (forKey: string): Promise<{ record: { chatSessionId?: string }; sessionDir: string }> => {
        const view = await host.call('workflow-designer', { action: 'script.read', key: forKey }) as ScriptView
        const dataDirectory = dirname(dirname(dirname(view.sessionScriptPath)))
        const registry = JSON.parse(await readFile(join(dataDirectory, 'scripts.json'), 'utf8')) as { entries: Record<string, { chatSessionId?: string }> }
        return { record: registry.entries[forKey] ?? {}, sessionDir: dirname(view.sessionScriptPath) }
      }
      const wireCalls = async (method: string, cwd: string): Promise<number> => {
        const text = await readFile(acpRecord, 'utf8').catch(() => '')
        return text.split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as { method?: string; params?: { cwd?: string } })
          .filter(message => message.method === method && message.params?.cwd === cwd)
          .length
      }


      await host.call('workflow-designer', { action: 'session.prepare', key })
      const first = await waitForSession(key)
      assert.equal(first.resumed, false, 'a fresh definition has no recorded session yet')
      assert.equal(first.sessionId, SESSION_ID)

      assert.deepEqual(await host.call('workflow-designer', { action: 'session.send', key, text: '跑完一个回合' }), { accepted: true })
      let requestKey: string | undefined
      for (let attempt = 0; attempt < 200 && requestKey === undefined; attempt += 1) {
        requestKey = (await readOf(key)).permissions[0]?.requestKey
        if (requestKey === undefined) await delay(25)
      }
      assert.ok(requestKey !== undefined, 'the engine permission request never arrived')
      assert.deepEqual(await host.call('workflow-designer', { action: 'session.answer', key, requestKey, decision: 'allow' }), { answered: true })
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (!(await readOf(key)).streaming) break
        await delay(25)
      }
      assert.equal((await readOf(key)).streaming, false, 'the first turn must finish')
      const facts = await factsOf(key)
      assert.equal(facts.record.chatSessionId, SESSION_ID, '首条消息把会话 id 记到该键条目上（此后它才是「有记录 id 的活会话」）')
      assert.equal(await wireCalls('session/new', facts.sessionDir), 1, '到此为止该会话工作目录只建过一条会话')

      const overwritten = await host.call('workflow-designer', { action: 'script.create', title: '覆盖探针（取代）', workflowId: 'overwrite_probe', scriptPath: target, confirmOverwrite: true }) as ScriptCreateResult
      assert.equal(overwritten.created, true, '覆盖创建照常取代条目')
      assert.equal(overwritten.entry.key, key, '键不变（D79）：取代发生在同一个键上，会话处置才有必要')
      assert.equal((await factsOf(key)).record.chatSessionId, undefined, '新条目不继承旧的 chatSessionId（create 侧重置，对话历史指针断开）')

      await assert.rejects(readOf(key), /还没准备好/, '覆盖创建必须把同键的活会话一并收起，不得留给新编排页复用')

      await host.call('workflow-designer', { action: 'session.prepare', key })
      const renewed = await waitForSession(key)
      assert.equal(renewed.resumed, false, '新条目没有可恢复的会话标识：全新 session/new，不是恢复')
      assert.equal(await wireCalls('session/new', facts.sessionDir), 2, '同一会话工作目录建起了第二条全新会话（复用旧会话不碰线）')
      assert.equal(await wireCalls('session/load', facts.sessionDir), 0, '取代后的新条目没有可恢复的旧会话标识，不发起 session/load')
      assert.equal((await readOf(key)).events.some(event => event.kind === 'message'), false, '旧会话的第一回合不被带进新会话')


      const busyTarget = join(configDir, 'workflows', 'busy_probe.py')
      const busyCreated = await host.call('workflow-designer', { action: 'script.create', title: '忙线探针', workflowId: 'busy_probe', scriptPath: busyTarget }) as ScriptCreateResult
      assert.equal(busyCreated.created, true)
      const busyKey = busyCreated.entry.key
      await host.call('workflow-designer', { action: 'session.prepare', key: busyKey })
      const busyFirst = await waitForSession(busyKey)
      assert.equal(busyFirst.sessionId, SESSION_ID)
      const busyDir = (await factsOf(busyKey)).sessionDir

      assert.deepEqual(await host.call('workflow-designer', { action: 'session.send', key: busyKey, text: '挂起一个回合' }), { accepted: true })
      let busyRequestKey: string | undefined
      for (let attempt = 0; attempt < 200 && busyRequestKey === undefined; attempt += 1) {
        busyRequestKey = (await readOf(busyKey)).permissions[0]?.requestKey
        if (busyRequestKey === undefined) await delay(25)
      }
      assert.ok(busyRequestKey !== undefined, 'the busy-key permission request never arrived')
      assert.equal((await readOf(busyKey)).streaming, true, 'the busy-key turn is streaming while the permission is pending')

      await assert.rejects(
        host.call('workflow-designer', { action: 'script.create', title: '忙线探针（覆盖）', workflowId: 'busy_probe', scriptPath: busyTarget, confirmOverwrite: true }),
        /该保存位置的编排会话正在执行回合：请等回合结束后再覆盖创建/,
        'a mid-turn session must not be overwritten underneath',
      )

      const refusedView = await host.call('workflow-designer', { action: 'script.read', key: busyKey }) as { title: string }
      assert.equal(refusedView.title, '忙线探针', '拒绝时注册表条目未被取代（守卫先于 store.create）')
      assert.equal((await factsOf(busyKey)).record.chatSessionId, SESSION_ID, '拒绝时会话标识未被清空')

      const midSession = await liveSessionOf(busyKey)
      assert.ok(midSession !== undefined, '拒绝后该键仍有活会话（守卫只拒绝、不收起）')
      assert.equal(midSession.sessionId, SESSION_ID, '拒绝后活会话还是原来那条')
      assert.equal((await readOf(busyKey)).streaming, true, 'the refusal must not kill the running turn')
      assert.deepEqual(await host.call('workflow-designer', { action: 'session.answer', key: busyKey, requestKey: busyRequestKey, decision: 'allow' }), { answered: true })
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (!(await readOf(busyKey)).streaming) break
        await delay(25)
      }
      assert.equal((await readOf(busyKey)).streaming, false, 'the answered turn must finish')

      const retried = await host.call('workflow-designer', { action: 'script.create', title: '忙线探针（覆盖）', workflowId: 'busy_probe', scriptPath: busyTarget, confirmOverwrite: true }) as ScriptCreateResult
      assert.equal(retried.created, true, '回合结束后的重试覆盖创建成功')
      await assert.rejects(readOf(busyKey), /还没准备好/, '重试的覆盖创建同样收起同键的旧会话')
      await host.call('workflow-designer', { action: 'session.prepare', key: busyKey })
      const retriedSession = await waitForSession(busyKey)
      assert.equal(retriedSession.resumed, false, '重试覆盖后的新编排页走全新 session/new')
      assert.equal(await wireCalls('session/new', busyDir), 2, '重试覆盖同样为同一会话工作目录建起全新会话（不复用旧会话）')
      assert.equal((await readOf(busyKey)).events.some(event => event.kind === 'message'), false, '重试覆盖前的回合正文不被带进新会话')
    } finally {
      await close()
    }
  } finally {
    if (previousAcpSession === undefined) delete process.env.FAKE_ACP_SESSION_ID
    else process.env.FAKE_ACP_SESSION_ID = previousAcpSession
    if (previousAcpRecord === undefined) delete process.env.FAKE_ACP_RECORD
    else process.env.FAKE_ACP_RECORD = previousAcpRecord
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.delete over the channel refuses a discovered path outside the discovery roots', {
  category: 'unit',
  timeout: 120_000,
  reason: 'The digest check on a discovered delete is a tautology for a caller that derives the key from the very path it supplies (scriptKeyOf(target) === key holds for any path it picks), so the discovery-root gate is what actually stops "delete by name" from removing arbitrary files over the channel: a discovered fact outside both engine roots (the workflows directory under the self-reported config root, or a .chrys/workflows segment) must be refused with the verbatim gate message naming both roots and the .py suffix, and the target file must survive untouched. A .txt path inside the segment is refused identically — the suffix is part of the gate, not a location detail; and neither refusal may leave state behind (no registry entry, no session directory).',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wd-engine-delete-gate-')))
  try {
    const engineHome = join(root, 'engine-home')
    const configDir = join(engineHome, '.chrys')
    const sessionRoot = join(root, 'sessions-root')
    await mkdir(configDir, { recursive: true })
    await mkdir(sessionRoot, { recursive: true })
    const { host, close } = await fixture(root, JSON.stringify({
      state: 'ready', entry: FAKE_ENGINE, version: '0.29.0',
      environment: { HOME: engineHome }, config: configDir, sessionRoot,
    }))
    try {
      const status = await host.call('workflow-designer', { action: 'engine.status' }) as EngineStatus
      assert.equal(status.state, 'ready', `the deterministic engine must resolve through the channel: ${JSON.stringify(status)}`)

      const globalDir = join(configDir, 'workflows')
      const script = (title: string) => `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("${title}")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`
      const refusal = (path: string): string =>
        `发现事实的路径不在引擎发现范围（${globalDir} 或 <项目目录>${sep}.chrys${sep}workflows 之下，且以 .py 结尾）：${path}`
      const outside = join(root, 'flows', 'stray_probe.py')
      const textual = join(root, '.chrys', 'workflows', 'notes_probe.txt')
      await mkdir(join(root, 'flows'), { recursive: true })
      await mkdir(join(root, '.chrys', 'workflows'), { recursive: true })
      await writeFile(outside, script('段外'))
      await writeFile(textual, script('文本'))

      const refused = async (discovered: { scriptPath: string; source: string }): Promise<void> => {
        const target = discovered.scriptPath
        const error = await host.call('workflow-designer', { action: 'script.delete', key: scriptKeyOf(target), discovered })
          .then(() => { throw new Error(`发现根之外的删除事实必须被硬门拒绝：${target}`) }, (reason: unknown) => reason as Error)
        assert.ok(error.message.includes(refusal(target)), `拒绝消息按生产口径点名两个发现根与 .py 后缀（got ${error.message}）`)
        assert.ok((await stat(target)).isFile(), '被拒绝的删除不得移走目标文件')
      }
      await refused({ scriptPath: outside, source: 'global' })
      await refused({ scriptPath: textual, source: 'project' })

      for (const key of [scriptKeyOf(outside), scriptKeyOf(textual)]) {
        await assert.rejects(host.call('workflow-designer', { action: 'script.read', key }), /找不到这个编排对象/, '注册表从未有这个键的条目')
        await assert.rejects(
          stat(join(root, 'plugins', 'workflow-designer', 'data', 'scripts', key)),
          (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
          '不建工作区：会话目录从未创建',
        )
      }
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the session guards held by overwrite-create and delete are released once the action completes', {
  category: 'unit',
  timeout: 120_000,
  reason: 'Overwrite-create and delete hold the exclusive session guard for the whole action, and both must release it in their finally clause: a leaked guard would refuse every later prepare/use for that key with the occupation error, permanently bricking the orchestrator page for a workflow the user just created or is about to recreate. After each action completes over the channel, a session action on the same key must fail for the real reason — 还没准备好, meaning "no session", never 正被覆盖创建占用／正被删除占用. The held window itself is asserted deterministically at the registry unit layer (chat-registry.test.ts); a channel-level concurrent send would have to land inside the action\'s awaits, which is a nondeterministic race, so this case locks the release half — the regression a finally-refactor could silently break.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wd-engine-guard-release-')))
  try {
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: FAKE_ENGINE, version: '0.29.0' }))
    try {
      const targetA = join(root, '.chrys', 'workflows', 'guard_release_probe.py')
      const created = await host.call('workflow-designer', { action: 'script.create', title: '守卫释放探针', workflowId: 'guard_release_probe', scriptPath: targetA }) as ScriptCreateResult
      assert.equal(created.created, true)
      const keyA = created.entry.key
      assert.deepEqual(await host.call('workflow-designer', { action: 'script.delete', key: keyA }), { deleted: true }, '删除照常完成（守卫内 snapshot 的「还没准备好」＝没有会话）')
      await assert.rejects(
        host.call('workflow-designer', { action: 'session.send', key: keyA, text: '删除之后的消息' }),
        /还没准备好/,
        '删除完成后守卫必须释放：失败原因＝没有会话，不得是占用错误',
      )

      const targetB = join(root, '.chrys', 'workflows', 'overwrite_release_probe.py')
      const overwritten = await host.call('workflow-designer', { action: 'script.create', title: '覆盖释放探针', workflowId: 'overwrite_release_probe', scriptPath: targetB, confirmOverwrite: true }) as ScriptCreateResult
      assert.equal(overwritten.created, true)
      const keyB = overwritten.entry.key
      await assert.rejects(
        host.call('workflow-designer', { action: 'session.send', key: keyB, text: '覆盖创建之后的消息' }),
        /还没准备好/,
        '覆盖创建完成后守卫必须释放：新编排页不被占用错误挡住',
      )
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.delete over the channel clears a registry entry whose scriptPath predates the discovery-root gate, including its outside-segment target', {
  category: 'unit',
  timeout: 120_000,
  reason: 'The discovery-root gate guards only the discovered branch — facts the caller brings; the registry branch deletes what the plugin itself registered, and a scriptPath outside both roots can only exist as pre-gate legacy data (create and enter refuse such paths now). Deletion must still proceed from the registry (the entry, its outside-segment target file and the session directory all go — the intentional boundary being that the registry, not a caller-supplied path, is the source of truth here), otherwise an upgraded installation would be stuck with undeletable legacy rows: the delete answers deleted:true, the outside target file is removed, the registry entry and the key directory are gone, and the delete never consults the discovery gate (a gate wrongly applied to the registry branch would refuse).',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wd-engine-delete-legacy-')))
  try {
    const { host, close } = await fixture(root, JSON.stringify({ state: 'ready', entry: FAKE_ENGINE, version: '0.29.0' }))
    try {
      const dataDirectory = join(root, 'plugins', 'workflow-designer', 'data')
      const outside = join(root, 'flows', 'legacy_probe.py')
      await mkdir(join(root, 'flows'), { recursive: true })
      await writeFile(outside, `from chrys.workflows import WorkflowBuilder\n\ndef start(value):\n    return value\n\nwf = WorkflowBuilder("旧位置条目")\nfirst = wf.python("start", start)\nwf.start(first)\nwf.output(first)\nworkflow = wf.build()\n`)
      const key = scriptKeyOf(outside)
      const sessionDirectory = join(dataDirectory, 'scripts', key)
      await mkdir(sessionDirectory, { recursive: true })
      const copy = join(sessionDirectory, 'legacy_probe.py')
      const copyText = await readFile(outside, 'utf8')
      await writeFile(copy, copyText)
      await writeFile(join(dataDirectory, 'scripts.json'), `${JSON.stringify({
        version: 1,
        entries: {
          [key]: {
            key, title: '旧位置条目', workflowId: 'legacy_probe', scriptPath: outside, scope: 'project',
            sessionDirectory, savedDigest: createHash('sha256').update(copyText, 'utf8').digest('hex'),
          },
        },
      }, null, 2)}\n`)

      const view = await host.call('workflow-designer', { action: 'script.read', key }) as ScriptView
      assert.equal(view.scriptPath, outside, '手工种的旧条目在插件侧可见（scriptPath 为段外路径）')

      assert.deepEqual(await host.call('workflow-designer', { action: 'script.delete', key }), { deleted: true })
      await assert.rejects(stat(outside), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT', '段外的目标文件被删除（注册表条目指向它，删除以注册表为准）')
      await assert.rejects(host.call('workflow-designer', { action: 'script.read', key }), /找不到这个编排对象/, '注册表条目已删')
      await assert.rejects(
        stat(sessionDirectory),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
        '会话目录已删',
      )
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent session.prepare and script.preview never invoke an ended callPlugin and materialize SDK once on a fresh machine', {
  category: 'unit',
  skip: process.platform === 'win32',
  timeout: 120_000,
  reason: 'Each plugin call owns an independent callPlugin handle that the host revokes the moment that request finishes (client plugin call context has ended). Concurrent session.prepare and script.preview must pass their own callPlugin explicitly without sharing a mutable channel, resolve EngineLocation before session.prepare returns preparing so background chat creation never calls callPlugin, and on a fresh machine with no materialized SDK run a single-flight workflow validate <scriptPath> --json to materialize the SDK before re-locating and previewing with the engine-reported python interpreter.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wd-concurrent-call-context-')))
  const fakeAcp = join(import.meta.dirname, '../../support/workflow-designer/fake-acp.mjs')
  try {
    const engineHome = join(root, 'engine-home')
    const configDir = join(engineHome, '.chrys')
    const sessionRoot = join(root, 'sessions-root')
    const validateLog = join(root, 'validate-calls.jsonl')
    await mkdir(configDir, { recursive: true })
    await mkdir(sessionRoot, { recursive: true })

    const fakeEngine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    const manifestJson = JSON.stringify({
      schema_version: 1, title: '并发探针', description: null, start: 'start', outputs: ['start'],
      nodes: [{ id: 'start', kind: 'python', parent_loop: null, timeout: null, retry: { max_attempts: 1, backoff: 0 }, agent: null, callable: { name: 'start', arity: 1, async: false }, loop: null }],
      edges: [], warnings: [],
    })
    await writeFile(fakeEngine, `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('0.40.0')
} else if (args[0] === 'workflow' && args[1] === 'list') {
  console.log(JSON.stringify({ workflows: [] }))
} else if (args[0] === 'workflow' && args[1] === 'validate') {
  appendFileSync(${JSON.stringify(validateLog)}, JSON.stringify(args) + '\\n')
  setTimeout(() => {
    const sdkDir = join(${JSON.stringify(configDir)}, 'workflows', 'sdk', 'sdk-materialized-v1', 'chrys', 'workflows')
    mkdirSync(sdkDir, { recursive: true })
    writeFileSync(join(sdkDir, '__init__.py'), '__all__ = []\\n', 'utf8')
    console.log(JSON.stringify({ status: 'pass', diagnostics: [] }))
  }, 60)
} else if (args[0] === 'acp') {
  const child = spawn(process.execPath, [${JSON.stringify(fakeAcp)}, ...args.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, FAKE_ACP_SCENARIO: 'full', FAKE_ACP_SESSION_ID: '11111111-2222-3333-4444-555555555555' },
  })
  child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 0))
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig))
} else {
  process.stderr.write('unknown command ' + args.join(' ') + '\\n')
  process.exit(2)
}
`, { mode: 0o755 })

    const fakePython = join(root, 'runtime', 'python', 'bin', 'chrys-runtime')
    await mkdir(dirname(fakePython), { recursive: true })
    await writeFile(fakePython, `#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const [, , _loader, sdkDir] = process.argv
if (!sdkDir || !existsSync(join(sdkDir, 'chrys', 'workflows', '__init__.py'))) {
  console.log(JSON.stringify({ ok: false, code: 'missing-sdk', message: 'sdk missing: ' + String(sdkDir) }))
  process.exit(0)
}
console.log(JSON.stringify({ ok: true, manifest: ${manifestJson} }))
`, { mode: 0o755 })

    const locatePayload = JSON.stringify({
      state: 'ready',
      entry: fakeEngine,
      version: '0.40.0',
      environment: { HOME: engineHome },
      config: configDir,
      sessionRoot,
      python: fakePython,
    })
    const { host, close } = await fixture(root, locatePayload)
    try {
      const call = <T>(input: unknown) => host.call('workflow-designer', input) as Promise<T>

      const target = join(root, 'repo', '.chrys', 'workflows', 'concurrent_probe.py')
      const created = await call<ScriptCreateResult>({
        action: 'script.create', title: '并发探针', workflowId: 'concurrent_probe', scriptPath: target,
      })
      assert.equal(created.created, true)
      const key = created.entry.key
      const view = await call<ScriptView>({ action: 'script.read', key })

      const [prepared, previewA, previewB] = await Promise.all([
        call<ChatPreparation>({ action: 'session.prepare', key }),
        call<ScriptPreview>({ action: 'script.preview', key }),
        call<ScriptPreview>({ action: 'script.preview', key }),
      ])
      assert.equal(prepared.state, 'preparing')
      assert.equal(previewA.origin, 'engine-sdk', `previewA must succeed via materialized SDK (got ${JSON.stringify(previewA)})`)
      assert.equal(previewB.origin, 'engine-sdk', `previewB must succeed via materialized SDK (got ${JSON.stringify(previewB)})`)
      assert.deepEqual(previewA.interpreter, { path: fakePython, source: 'engine' }, 'preview must use the engine-reported python interpreter')
      assert.equal(previewA.sdkDigest, 'sdk-materialized-v1')

      const validateLines = (await readFile(validateLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
      assert.deepEqual(validateLines, [['workflow', 'validate', view.sessionScriptPath, '--json']])

      const deadline = Date.now() + 15_000
      let readySession: ChatSession | undefined
      while (Date.now() < deadline) {
        const read = await call<ChatRead>({ action: 'session.read', key, cursor: 0 })
        if (read.preparation.state === 'failed') {
          throw new Error(`background session preparation failed unexpectedly: ${read.preparation.problem}`)
        }
        if (read.preparation.state === 'ready') {
          readySession = read.preparation.session
          break
        }
        await delay(25)
      }
      assert.ok(readySession, 'background session preparation must reach ready without calling an ended callPlugin')

      assert.deepEqual(await call<{ released: boolean }>({ action: 'session.release', key }), { released: true })
      const [preparedAgain, previewAgain] = await Promise.all([
        call<ChatPreparation>({ action: 'session.prepare', key }),
        call<ScriptPreview>({ action: 'script.preview', key }),
      ])
      assert.equal(preparedAgain.state, 'preparing')
      assert.equal(previewAgain.origin, 'engine-sdk')
      const deadline2 = Date.now() + 15_000
      let readyAgain = false
      while (Date.now() < deadline2) {
        const read = await call<ChatRead>({ action: 'session.read', key, cursor: 0 })
        if (read.preparation.state === 'failed') throw new Error(`second background prepare failed: ${read.preparation.problem}`)
        if (read.preparation.state === 'ready') { readyAgain = true; break }
        await delay(25)
      }
      assert.equal(readyAgain, true)
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('script.preview keeps explicit no-sdk degradation when automatic SDK materialization fails', {
  category: 'unit',
  skip: process.platform === 'win32',
  timeout: 60_000,
  reason: 'Automatic SDK materialization must never swallow failures: if workflow validate exits non-zero and the SDK directory is still missing on disk, script.preview must still degrade explicitly to origin:static with failure.code=no-sdk while carrying the materialization error detail.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wd-sdk-materialize-fail-')))
  try {
    const configDir = join(root, 'empty-config')
    await mkdir(configDir, { recursive: true })
    const failingEngine = join(root, 'bin', 'icode')
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(failingEngine, '#!/bin/sh\nif [ "$1" = "workflow" ] && [ "$2" = "validate" ]; then echo "validate boom" >&2; exit 2; fi\necho "0.40.0"\n', { mode: 0o755 })

    const { host, close } = await fixture(root, JSON.stringify({
      state: 'ready', entry: failingEngine, version: '0.40.0', config: configDir,
    }))
    try {
      const target = join(root, 'repo', '.chrys', 'workflows', 'fail_sdk_probe.py')
      const created = await host.call('workflow-designer', {
        action: 'script.create', title: '物化失败探针', workflowId: 'fail_sdk_probe', scriptPath: target,
      }) as ScriptCreateResult
      assert.equal(created.created, true)

      const preview = await host.call('workflow-designer', { action: 'script.preview', key: created.entry.key }) as ScriptPreview
      assert.equal(preview.origin, 'static')
      assert.equal(preview.failure?.code, 'no-sdk')
      assert.match(preview.failure?.message ?? '', /validate boom/)
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
