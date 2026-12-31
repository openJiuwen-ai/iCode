// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { registerHooks } from 'node:module'
import { readFile, rm } from 'node:fs/promises'
import type { IncrementalPlan } from '../incremental-plan.js'
import { generatePluginCatalog } from '../plugin-catalog.js'
import type { PackageBuildContext } from './context.js'
import { runPluginBuild } from './plugin.js'
import { buildArchiveWorker } from './targets/archive-worker.js'
import { buildBuiltinSkills } from './targets/builtin-skills.js'
import { buildBusinessHost } from './targets/business-host.js'
import { buildClientCli } from './targets/client-cli.js'
import { buildClientProcessRunners } from './client-process-runners.js'
import { buildClientCore } from './targets/client-core.js'
import { buildClientDaemon } from './targets/client-daemon.js'
import { buildClientInstaller } from './targets/client-installer.js'
import { buildClientPlatformBom } from './targets/client-platform-bom.js'
import { buildClientUi } from './targets/client-ui.js'
import { buildClientWebGateway } from './targets/client-web-gateway.js'
import { buildControlCli } from './targets/control-cli.js'
import { buildControlHost } from './targets/control-host.js'
import { buildDevSamples } from './targets/dev-samples.js'
import { buildBuiltinPlugins } from './targets/plugins.js'
import { buildServerDeployment } from './targets/server-deployment.js'
import { buildServerInstall } from './targets/server-install.js'

const businessRoot = new URL('../../../business/', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'esbuild' && context.parentURL?.startsWith(businessRoot)) {
      return { shortCircuit: true, url: new URL('./plugin-esbuild.ts', import.meta.url).href }
    }
    return nextResolve(specifier, context)
  },
})

if (process.argv.includes('--plugin')) {
  await runPluginBuild(process.argv.slice(2))
  process.exit(0)
}

const version = process.env.ICODE_PLATFORM_VERSION ?? '2.0.0'
const plan: IncrementalPlan | undefined = process.env.ICODE_RELEASE_PLAN_FILE
  ? JSON.parse(await readFile(process.env.ICODE_RELEASE_PLAN_FILE, 'utf8')) : undefined
if (process.argv.includes('--catalog-prepared')) {
  if (!plan) throw new Error('--catalog-prepared requires a release plan')
} else await generatePluginCatalog(process.cwd())

const selected = new Map(plan?.new.map(item => [item.componentId, item.version]) ?? [])
const finalVersions = new Map([...plan?.reuse.map(item => [item.componentId, item.version] as const) ?? [], ...selected])
const declaredSkillVersions = JSON.parse(await readFile('engineering/release/versions.json', 'utf8')).components as Record<string, string>
process.env.ICODE_BUILTIN_SKILL_VERSIONS = JSON.stringify({ ...declaredSkillVersions, ...plan?.builtinSkillVersions, ...Object.fromEntries(finalVersions) })

const context: PackageBuildContext = {
  plan,
  version,
  finalVersions,
  declaredSkillVersions,
  has: (id: string) => !plan || selected.has(id),
  componentVersion: (id: string) => {
    const result = selected.get(id)
    if (plan && !result) throw new Error(`unplanned build component: ${id}`)
    return result ?? version
  },
}

await rm(new URL('../../../dist/', import.meta.url), { recursive: true, force: true })

await Promise.all([
  buildClientProcessRunners(context),
  buildClientDaemon(context),
  buildClientWebGateway(context),
  buildClientUi(context),
  buildClientCli(context),
])

for (const buildTarget of [
  buildClientCore,
  buildClientInstaller,
  buildControlHost,
  buildControlCli,
  buildBusinessHost,
  buildServerDeployment,
  buildServerInstall,
  buildArchiveWorker,
  buildBuiltinSkills,
  buildBuiltinPlugins,
  buildDevSamples,
  buildClientPlatformBom,
]) {
  await buildTarget(context)
}

if (!process.argv.includes('--quiet')) console.log(JSON.stringify({ ok: true, output: 'dist' }))
