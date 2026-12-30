// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { authoredRuntimeManifests, pluginDeploymentMode } from '../../../release/source-declarations.js'
import { generatePluginCatalog, sourcePluginCatalog } from '../../../release/plugin-catalog.js'
import { pluginCatalog } from '../../../release/contracts/plugin-catalog.generated.js'

caseTest('Control runtime mapping is generated from unified declarations without scope or suffix inference', { category: 'harness', reason: 'Compare the actual production projection with root declarations and explicit publication registration.' }, async () => {
  const generated = await sourcePluginCatalog(process.cwd())
  checkpoint.deepEqual(pluginCatalog, generated)
  checkpoint.deepEqual(generated.find(plugin => plugin.id === 'agent-management'), { id: 'agent-management', client: 'agent-management' })
  checkpoint.deepEqual(generated.find(plugin => plugin.id === 'agent-adapter-icode'), { id: 'agent-adapter-icode', client: 'agent-adapter-icode', service: 'chrys-release-catalog-server' })
  checkpoint.deepEqual(generated.find(plugin => plugin.id === 'mcp-market'), { id: 'mcp-market', client: 'mcp-market' })
  checkpoint.deepEqual(generated.find(plugin => plugin.id === 'team-collaboration')?.requiredStorageCapabilities, ['matchChangeTagDownload'])
  checkpoint.deepEqual(generated.find(plugin => plugin.id === 'data-platform')?.requiredStorageCapabilities, ['matchChangeTagDownload'])
  checkpoint.deepEqual(generated.filter(plugin => plugin.requiredStorageCapabilities !== undefined).map(plugin => plugin.id),
    ['data-platform', 'team-collaboration'])
  checkpoint.deepEqual(generated.filter(plugin => plugin.requiredStoragePermissions !== undefined).map(plugin => plugin.id),
    ['account-access', 'agent-resources', 'data-platform', 'team-collaboration'])
  checkpoint.equal(generated.find(plugin => plugin.id === 'agent-resources')?.requiredStorageCapabilities, undefined)
  checkpoint.equal(generated.find(plugin => plugin.id === 'account-access')?.requiredStorageCapabilities, undefined)
  checkpoint.equal(generated.some(plugin => Object.hasOwn(plugin, 'default') || Object.hasOwn(plugin, 'version')), false)
})
import { pluginSourceKind } from '../../../release/build/plugin-source.js'
import { packPlugin } from '../../../release/build/plugin.js'
import { cp, mkdir, mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import * as plugin0 from '../../../../business/domain/agent-adapter-icode/pack.js'
import * as plugin1 from '../../../../business/domain/agent-adapter-codex/pack.js'
import * as plugin2 from '../../../../business/domain/agent-adapter-opencode/pack.js'
import * as plugin3 from '../../../../business/domain/agent-adapter-pi/pack.js'
import * as pluginDsh from '../../../../business/domain/agent-adapter-dsh/pack.js'
import * as pluginClaudeCode from '../../../../business/domain/agent-adapter-claude-code/pack.js'
import * as pluginAgy from '../../../../business/domain/agent-adapter-agy/pack.js'
import * as plugin4 from '../../../../business/foundation/agent-execution/pack.js'
import * as plugin5 from '../../../../business/foundation/agent-management/pack.js'
import * as plugin6 from '../../../../business/domain/agent-resources/pack.js'
import * as plugin7 from '../../../../business/domain/collaboration-workflow/pack.js'
import * as codeAttribution from '../../../../business/domain/code-attribution/pack.js'
import * as plugin8 from '../../../../business/domain/data-access/pack.js'
import * as plugin9 from '../../../../business/domain/data-platform/pack.js'
import * as plugin11 from '../../../../business/foundation/hook-management/pack.js'
import * as plugin12 from '../../../../business/domain/hook-writer-git/pack.js'
import * as plugin13 from '../../../../business/foundation/project-management/pack.js'
import * as sessionManagement from '../../../../business/domain/session-management/pack.js'
import * as plugin16 from '../../../../business/domain/team-collaboration/pack.js'
import * as plugin17 from '../../../../business/domain/workflow-designer/pack.js'
import * as plugin18 from '../../../../business/foundation/account-access/pack.js'
import * as plugin19 from '../../../../business/foundation/auth-management/pack.js'
import * as plugin20 from '../../../../business/foundation/client-configuration/pack.js'
import * as plugin21 from '../../../../business/foundation/team-groups/pack.js'
import * as plugin22 from '../../../../business/domain/mcp-market/pack.js'
import * as plugin23 from '../../../../business/domain/skill-market/pack.js'
import * as teamsAssistant from '../../../../business/domain/teams-assistant/pack.js'
import * as enterpriseConnections from '../../../../business/domain/enterprise-connections/pack.js'
import * as scmPlatform from '../../../../business/foundation/scm-platform/pack.js'

const plugins = [
  ['business/domain/agent-adapter-icode', plugin0],
  ['business/domain/agent-adapter-codex', plugin1],
  ['business/domain/agent-adapter-opencode', plugin2],
  ['business/domain/agent-adapter-pi', plugin3],
  ['business/domain/agent-adapter-dsh', pluginDsh],
  ['business/domain/agent-adapter-claude-code', pluginClaudeCode],
  ['business/domain/agent-adapter-agy', pluginAgy],
  ['business/foundation/agent-execution', plugin4],
  ['business/foundation/agent-management', plugin5],
  ['business/domain/agent-resources', plugin6],
  ['business/domain/collaboration-workflow', plugin7],
  ['business/domain/code-attribution', codeAttribution],
  ['business/domain/data-access', plugin8],
  ['business/domain/data-platform', plugin9],
  ['business/foundation/hook-management', plugin11],
  ['business/domain/hook-writer-git', plugin12],
  ['business/foundation/project-management', plugin13],
  ['business/domain/session-management', sessionManagement],
  ['business/domain/team-collaboration', plugin16],
  ['business/domain/workflow-designer', plugin17],
  ['business/foundation/account-access', plugin18],
  ['business/foundation/auth-management', plugin19],
  ['business/foundation/client-configuration', plugin20],
  ['business/foundation/team-groups', plugin21],
  ['business/domain/mcp-market', plugin22],
  ['business/domain/skill-market', plugin23],
  ['business/domain/enterprise-connections', enterpriseConnections],
  ['business/foundation/scm-platform', scmPlatform],
  ['business/domain/teams-assistant', teamsAssistant],
] as const

caseTest('plugin catalog regeneration preserves the exact committed catalog and release inputs', {
  category: 'harness', reason: 'Run the production generator in an owned temporary directory and detect even comment-only drift before packaging changes frozen CI inputs.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-plugin-catalog-'))
  const outputs = ['engineering/release/contracts/plugin-catalog.generated.ts', 'engineering/release/release-components.json']
  const inputs = ['engineering/release/release-components.json', 'engineering/release/skills', '.agents/skills',
    ...plugins.map(([root]) => `${root}/manifest.json`)]
  try {
    const committed = await Promise.all(outputs.map(path => readFile(path)))
    for (const path of inputs) {
      await mkdir(dirname(join(directory, path)), { recursive: true })
      await cp(path, join(directory, path), { recursive: true })
    }
    await mkdir(join(directory, 'engineering/release/contracts'), { recursive: true })
    for (let pass = 0; pass < 2; pass++) {
      await generatePluginCatalog(directory)
      for (const [index, path] of outputs.entries()) {
        checkpoint.ok((await readFile(join(directory, path))).equals(committed[index]),
          `${path} differs after generation ${pass + 1}; run node --import tsx engineering/release/plugin-catalog.ts and commit its outputs`)
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('first-party plugin roots build separate Host artifacts with unchanged identities, dependencies, APIs and resources', {
  category: 'harness', reason: 'Builds each maintained first-party source through the production pack validator; includes UI-free client plugins and independently versioned client/Service artifacts.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-plugin-source-layout-'))
  try {
    const discovered = []
    for (const area of ['business/domain', 'business/foundation']) for (const entry of await readdir(area, { withFileTypes: true })) {
      if (entry.isDirectory()) discovered.push(`${area}/${entry.name}`)
    }
    checkpoint.deepEqual(discovered.sort(), plugins.map(([root]) => root).sort())
    const ids = new Set<string>()
    for (const [root, exports] of plugins) {
      const source = JSON.parse(await readFile(`${root}/manifest.json`, 'utf8'))
      const declarations = authoredRuntimeManifests(`${root}/manifest.json`, source)
      const built = new Set<string>()
      for (const [exportName, builder] of Object.entries(exports)) {
        if (!exportName.startsWith('pack') || typeof builder !== 'function') continue
        const output = join(directory, `${source.id}-${exportName}.json`)
        const version = '1.4.0-test.1'
        const result = await packPlugin({ module: resolve(root, 'pack.ts'), exportName }, version, output)
        const artifact = JSON.parse(await readFile(output, 'utf8'))
        const manifest = result.role === 'client' ? artifact.manifest : artifact
        const id = result.componentId
        const declared = declarations.find(item => (item.componentId ?? item.id) === id)
        checkpoint.ok(declared, `${root}: undeclared artifact ${id}`)
        checkpoint.equal(ids.has(id), false, `duplicate runtime artifact ${id}`)
        ids.add(id); built.add(id)
        checkpoint.equal(manifest.version, version)
        checkpoint.equal(manifest.hostApi, declared!.hostApi)
        checkpoint.deepEqual(manifest.dependencies ?? [], declared!.dependencies ?? [])
        checkpoint.deepEqual(manifest.pluginScope, (declared as { pluginScope?: unknown }).pluginScope)
        if (result.role === 'client') {
          checkpoint.deepEqual(artifact.manifest.clientInstall, source.client.clientInstall)
          checkpoint.equal(artifact.manifest.uiApi, source.client.uiApi)
          for (const resource of artifact.manifest.assets ?? []) checkpoint.ok(Object.hasOwn(artifact.files, resource), `${id}: missing ${resource}`)
        }
      }
      checkpoint.deepEqual([...built].sort(), declarations.map(item => (item.componentId ?? item.id)!).sort())
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('unified source declarations support client-only, service-only and explicit unrelated runtime IDs', {
  category: 'unit', reason: 'Plugin identity and runtime artifact identity are separate existing facts; no suffix or feature-name inference is allowed.',
}, () => {
  const path = 'business/domain/example/manifest.json'
  const client = { id: 'native-widget', hostApi: '4' }
  const service = { componentId: 'catalog-worker', hostApi: 'server-v2' }
  checkpoint.deepEqual(authoredRuntimeManifests(path, { id: 'example', client }), [client])
  checkpoint.deepEqual(authoredRuntimeManifests(path, { id: 'example', service }), [service])
  checkpoint.deepEqual(authoredRuntimeManifests(path, { id: 'example', client, service }), [client, service])
  for (const invalid of [{ id: 'example' }, { id: 'other', client }, { id: 'example', client: null },
    { id: 'example', service: { id: 'wrong-role' } }, { id: 'example', client, unknown: true }]) {
    checkpoint.throws(() => authoredRuntimeManifests(path, invalid))
  }
})

caseTest('source deployment mode allows optional only on business domain plugins and rejects invalid values', {
  category: 'unit', reason: 'Optional extension deployment is strictly scoped to business/domain manifests; foundation plugins and unknown mode values must fail validation explicitly.',
}, () => {
  const domainPath = 'business/domain/example/manifest.json'
  const foundationPath = 'business/foundation/base/manifest.json'
  const client = { id: 'example-client', hostApi: '4' }
  const service = { componentId: 'example-server', hostApi: 'server-v2' }

  checkpoint.equal(pluginDeploymentMode(domainPath, { id: 'example', client }), 'required')
  checkpoint.equal(pluginDeploymentMode(domainPath, { id: 'example', deployment: 'optional', client, service }), 'optional')
  checkpoint.deepEqual(authoredRuntimeManifests(domainPath, { id: 'example', deployment: 'optional', client, service }), [client, service])
  checkpoint.equal(pluginDeploymentMode(foundationPath, { id: 'base', client }), 'required')
  checkpoint.deepEqual(authoredRuntimeManifests(foundationPath, { id: 'base', client }), [client])

  checkpoint.throws(
    () => pluginDeploymentMode(foundationPath, { id: 'base', deployment: 'optional', client }),
    /only supported for business domain plugins/,
  )
  checkpoint.throws(
    () => authoredRuntimeManifests(foundationPath, { id: 'base', deployment: 'optional', client }),
    /only supported for business domain plugins/,
  )

  for (const invalidDeployment of ['required', 'core', '', true, null, 1]) {
    checkpoint.throws(
      () => pluginDeploymentMode(domainPath, { id: 'example', deployment: invalidDeployment, client }),
      /invalid plugin deployment mode/,
    )
    checkpoint.throws(
      () => authoredRuntimeManifests(domainPath, { id: 'example', deployment: invalidDeployment, client }),
      /invalid plugin deployment mode/,
    )
  }
})

caseTest('root pack provenance keeps third-party classification and rejects non-plugin build inputs', {
  category: 'harness', reason: 'The structural root-pack change must retain realpath-based source identity and keep engineering fixtures outside product build roots.',
}, async () => {
  checkpoint.equal(await pluginSourceKind('business/domain/mcp-market/pack.ts'), 'teams')
  checkpoint.equal(await pluginSourceKind('business/foundation/account-access/pack.ts'), 'teams')
  checkpoint.equal(await pluginSourceKind('business/third-party/fixtures/terminal.json'), 'third-party')
  await checkpoint.rejects(pluginSourceKind('engineering/tests/fixtures/tool-management/pack.ts'), /outside a registered source root/)
})
