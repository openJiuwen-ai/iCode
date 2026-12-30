// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { commitPublicationBatch } from './src/publication-commit.js'
import { context } from '@opentelemetry/api'
import { incomingContext, setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../observability/telemetry/src/operation-journal.js'
import { clientPlatformIds } from './contracts/client-platform.js'
import { prepareLegacyRolloutSnapshots } from '../../operations/applications/deployment/src/delivery/snapshot.js'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { preparePublicationBatch, checkedPublicationBatch, batchBytes, verifyPublicationBatch } from "./src/publication-batch.js";
import { combinationId } from './src/release-combination.js'
import type { ReleaseCombination } from './contracts/release-combination.js'
import { sha256 } from './src/releases.js'
import type { IncrementalPlan } from './incremental-plan.js'
import { withPublicationLock } from './archive/publication-lock.js'

const [action, root, argument, version, sourceCommit] = process.argv.slice(2)
const components = [
  'account-access',
  'account-access-server',
  'team-groups',
  'team-groups-server',
  'team-collaboration',
  'team-collaboration-server',
  'auth-management',
  'auth-management-server',
  ...clientPlatformIds,
  'control-host',
  'business-host',
  'agent-management',
  'hook-management',
  'hook-writer-git',
  'agent-resources',
  'agent-resources-server',
  'mcp-market',
  'skill-market',
  'agent-adapter-icode',
  'agent-adapter-codex',
  'agent-adapter-opencode',
  'agent-adapter-pi',
  'agent-adapter-dsh',
  'agent-adapter-claude-code',
  'agent-adapter-agy',
  'agent-execution',
  'chrys-release-catalog-server',
  'code-attribution',
  'code-attribution-server',
  'data-access',
  'data-access-server',
  'data-platform',
  'data-platform-server',
  'session-management',
  'session-management-server',
  'project-management',
  'project-management-server',
  'workflow-designer',
  'collaboration-workflow',
  'collaboration-workflow-server',
]
const client = [...clientPlatformIds, 'platform', 'bootstrap']
const label = ['prepare', 'prepare-plan', 'stage-upload', 'verify', 'commit', 'migrate', 'describe-migration', 'describe-rollouts'].includes(action) ? action : 'unknown'
const journal = operationJournal(join(root ? (action === 'describe-rollouts' ? dirname(root) : root) : process.cwd(), 'logs/publication-cli'))
const telemetry = setupTelemetry({ serviceName: 'archive-publication-cli', record: record => journal.record(record) })
try {
  await context.with(incomingContext({ traceparent: process.env.ICODE_PUBLICATION_TRACEPARENT }), () => telemetry.observe.run('publication.cli', { action: label }, async operation => {
    if (action === 'prepare-plan') {
      if (!root || !argument || version || sourceCommit) throw new Error('usage: prepare-plan ROOT PLAN_FILE')
      const plan = JSON.parse(await readFile(argument, 'utf8')) as IncrementalPlan
      if (plan.schemaVersion !== 1 || !plan.new.length || plan.existingCombinationId) throw new Error('plan has no new publication')
      if (typeof plan.createdAt !== 'string' || !Number.isFinite(Date.parse(plan.createdAt))) throw new Error('plan creation time is invalid')
      if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== plan.sourceCommit) throw new Error('checkout does not match plan source commit')
      const members = [...plan.reuse.map(item => {
        if (!item.reuse) throw new Error(`missing historical proof: ${item.componentId}`)
        return item.reuse
      })]
      for (const item of plan.new) {
        const metadataFile = join(root, 'releases', item.componentId, item.version, item.componentId === 'platform' ? 'bom.json' : 'manifest.json')
        const bytes = await readFile(metadataFile)
        const manifest = JSON.parse(bytes.toString('utf8'))
        if (manifest.version !== item.version || item.componentId !== 'platform' && item.componentId !== 'bootstrap' && manifest.componentId !== item.componentId
          || manifest.source?.commit !== undefined && manifest.source.commit !== plan.sourceCommit
          || item.componentId !== 'platform' && item.componentId !== 'bootstrap' && typeof manifest.sha256 !== 'string') throw new Error(`built release does not match plan: ${item.componentId}`)
        if (item.componentId !== 'platform' && (!manifest.source?.ref || manifest.source.commit !== plan.sourceCommit
          || typeof manifest.builtAt !== 'string' || !Number.isFinite(Date.parse(manifest.builtAt))
          || item.componentId !== 'bootstrap' && (typeof manifest.hostApi !== 'string' || !manifest.hostApi))) throw new Error(`built release provenance is incomplete: ${item.componentId}`)
        const metadataSha256 = sha256(bytes)
        members.push({ componentId: item.componentId, version: item.version,
          sha256: ['platform', 'bootstrap'].includes(item.componentId) ? metadataSha256 : manifest.sha256,
          metadataSha256, source: manifest.source ?? { ref: plan.request.ref, commit: plan.sourceCommit },
          builtAt: manifest.builtAt ?? new Date().toISOString(), hostApi: manifest.hostApi ?? 'package-v1', dependencies: manifest.dependencies ?? [] })
      }
      const content: Omit<ReleaseCombination, 'id'> = {
        schemaVersion: 2, source: { ref: plan.request.ref, commit: plan.sourceCommit },
        ...(['all', 'client-full', 'server-full'].includes(plan.request.scope) && plan.baselineId ? { baselineId: plan.baselineId } : {}),
        ...(['all', 'client-full', 'server-full'].includes(plan.request.scope) ? { version: plan.deliveryVersion } : {}), scope: plan.request.scope,
        operationKey: plan.operationKey, projectDefault: plan.projectDefault, createdAt: plan.createdAt,
        members: members.sort((a, b) => a.componentId.localeCompare(b.componentId)),
        runtimes: [],
      }
      const combination: ReleaseCombination = { ...content, id: combinationId(content) }
      const componentVersions = Object.fromEntries(plan.new.filter(item => !['platform', 'bootstrap'].includes(item.componentId)).map(item => [item.componentId, item.version]))
      const batch = await preparePublicationBatch(root, { scope: plan.request.scope, version: plan.deliveryVersion,
        sourceCommit: plan.sourceCommit, components: plan.new.map(item => item.componentId), componentVersions, combination })
      await writeFile(join(root, 'publication-batch.json'), batchBytes(batch), { flag: 'wx' })
      console.log(JSON.stringify({ combinationId: combination.id, new: plan.new.length, reuse: plan.reuse.length }))
    } else if (action === 'stage-upload') {
      if (!root || !argument || version || sourceCommit) throw new Error('usage: stage-upload ROOT OUTPUT_DIRECTORY')
      const batch = checkedPublicationBatch(JSON.parse(await readFile(join(root, 'publication-batch.json'), 'utf8')))
      await verifyPublicationBatch(root, batch)
      for (const file of batch.files) {
        const target = join(argument, file.path)
        await mkdir(dirname(target), { recursive: true })
        await copyFile(join(root, file.path), target)
      }
      await mkdir(join(argument, 'install'), { recursive: true })
      for (const name of await readdir(join(root, 'install'))) {
        if (!/^[a-z0-9][a-z0-9.-]*$/.test(name)) throw new Error('invalid installer file name')
        await copyFile(join(root, 'install', name), join(argument, 'install', name))
      }
      await copyFile(join(root, 'publication-batch.json'), join(argument, 'publication-batch.json'))
    } else if (action === 'prepare') {
      const selected = argument === 'all' ? [...new Set([...components, ...client, 'server-install'])] : argument === 'components' ? components : argument === 'client-full' ? client : argument === 'server-full' ? ['server-install'] : undefined
      if (!selected || !version || !sourceCommit) throw new Error('usage: prepare ROOT SCOPE VERSION COMMIT')
      if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== sourceCommit) throw new Error('checkout does not match source commit')
      const componentVersions: Record<string, string> = {}
      if (!selected.includes('platform')) for (const id of clientPlatformIds.filter(id => selected.includes(id))) {
        const artifact = JSON.parse(await readFile(join('dist/components', id, 'artifact.json'), 'utf8'))
        if (artifact.componentId !== id || typeof artifact.version !== 'string') throw new Error('invalid built component selection')
        componentVersions[id] = artifact.version
      }
      const pluginArtifacts: Record<string, string> = {
        'account-access': 'plugins/account-access/artifact.json',
        'account-access-server': 'plugins/account-access/server-artifact.json',
        'team-groups': 'plugins/team-groups/artifact.json',
        'team-groups-server': 'plugins/team-groups/server-artifact.json',
        'team-collaboration': 'plugins/team-collaboration/artifact.json',
        'team-collaboration-server': 'plugins/team-collaboration/server-artifact.json',
        'auth-management': 'plugins/auth-management/artifact.json',
        'auth-management-server': 'plugins/auth-management/server-artifact.json',
        'agent-management': 'plugins/agent-management/artifact.json',
        'hook-management': 'plugins/hook-management/artifact.json',
        'hook-writer-git': 'plugins/hook-writer-git/artifact.json',
        'agent-resources': 'plugins/agent-resources/artifact.json',
        'agent-resources-server': 'server-plugins/agent-resources-server/artifact.json',
        'mcp-market': 'plugins/mcp-market/artifact.json',
        'skill-market': 'plugins/skill-market/artifact.json',
        'agent-adapter-icode': 'plugins/agent-adapter-icode/artifact.json',
        'agent-adapter-codex': 'plugins/agent-adapter-codex/artifact.json',
        'agent-adapter-opencode': 'plugins/agent-adapter-opencode/artifact.json',
        'agent-adapter-pi': 'plugins/agent-adapter-pi/artifact.json',
        'agent-adapter-dsh': 'plugins/agent-adapter-dsh/artifact.json',
        'agent-adapter-claude-code': 'plugins/agent-adapter-claude-code/artifact.json',
        'agent-adapter-agy': 'plugins/agent-adapter-agy/artifact.json',
        'agent-execution': 'plugins/agent-execution/artifact.json',
        'chrys-release-catalog-server': 'plugins/agent-management/server-artifact.json',
        'code-attribution': 'plugins/code-attribution/artifact.json',
        'code-attribution-server': 'server-plugins/code-attribution-server/artifact.json',
        'data-access': 'plugins/data-access/artifact.json',
        'data-access-server': 'server-plugins/data-access-server/artifact.json',
        'data-platform': 'plugins/data-platform/artifact.json',
        'data-platform-server': 'server-plugins/data-platform-server/artifact.json',
        'session-management': 'plugins/session-management/artifact.json',
        'session-management-server': 'server-plugins/session-management-server/artifact.json',
        'project-management': 'plugins/project-management/artifact.json',
        'project-management-server': 'server-plugins/project-management-server/artifact.json',
        'workflow-designer': 'plugins/workflow-designer/artifact.json',
        'collaboration-workflow': 'plugins/collaboration-workflow/artifact.json', 'collaboration-workflow-server': 'plugins/collaboration-workflow/server-artifact.json',
      }
      for (const id of selected.filter(id => Object.hasOwn(pluginArtifacts, id))) {
        const artifact = JSON.parse(await readFile(join('dist', pluginArtifacts[id]), 'utf8'))
        const metadata = artifact.manifest ?? artifact
        if ((artifact.manifest ? metadata.id : metadata.componentId) !== id || typeof metadata.version !== 'string') throw new Error('invalid built plugin selection')
        componentVersions[id] = metadata.version
      }
      const batch = await preparePublicationBatch(root, { scope: argument, version, sourceCommit, components: selected, ...(Object.keys(componentVersions).length ? { componentVersions } : {}) })
      await writeFile(join(root, 'publication-batch.json'), batchBytes(batch), { flag: 'wx' })
    } else if (action === 'describe-rollouts') {
      if (!root || !argument || !version || sourceCommit) throw new Error('usage: describe-rollouts STORE_FILE APPROVED_CATALOG_FILE OUTPUT_FILE')
      const state = JSON.parse(await readFile(root, 'utf8'))
      const catalog = JSON.parse(await readFile(argument, 'utf8'))
      await writeFile(version, JSON.stringify(prepareLegacyRolloutSnapshots(state, catalog, telemetry.observe)), { flag: 'wx', mode: 0o600 })
    } else if (action === 'describe-migration') {
      if (!root || !argument || !version || sourceCommit) throw new Error('usage: describe-migration ROOT APPROVED_SELECTION_JSON OUTPUT_FILE')
      const selection = JSON.parse(await readFile(argument, 'utf8'))
      if (selection.scope !== 'migration') throw new Error('explicit migration selection required')
      const batch = await preparePublicationBatch(root, selection)
      await writeFile(version, batchBytes(batch), { flag: 'wx' })
    } else if (action === 'verify' || action === 'commit' || action === 'migrate') {
      if (!root || !argument || version || sourceCommit) throw new Error('usage: verify|commit|migrate ROOT BATCH_FILE')
      const batch = checkedPublicationBatch(JSON.parse(await readFile(argument, 'utf8')))
      if (action === 'migrate' && batch.scope !== 'migration') throw new Error('migration requires an explicitly reviewed migration batch')
      if (action === 'verify') await verifyPublicationBatch(root, batch)
      else {
        const commit = () => commitPublicationBatch(root, batch)
        console.log(action === 'migrate' ? await withPublicationLock(join(root, 'releases'), 'exclusive', commit) : await commit())
      }
    } else throw new Error('expected prepare, prepare-plan, verify, commit, migrate, describe-migration or describe-rollouts')
    operation.event('publication.cli.result', { action: label })
  }))
} finally { await telemetry.shutdown(); await journal.close() }
