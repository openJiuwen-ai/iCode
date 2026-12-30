// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs, parseEnv } from 'node:util'
import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { atomicWrite } from '../../../../framework/shared/atomic-file/atomic-file.js'
import { readPrivateRuntimeFile } from '../install/business/runtime-inputs.js'
import { expandBusinessYaml, type BusinessYaml } from '../install/business/yaml-config.js'

export interface Inventory {
  zones: string[]
  registry: string
  controlCli: string
  blocked: Record<string, string>
}

export interface Site extends Omit<BusinessYaml, 'runtime' | 'domains'> {
  runtime?: Record<string, string>
  device?: { nodeId: string; ssh: string; root: string; command: string; ca: string }
  archive?: { directory: string; url: string }
  nodeIds?: string[]
}

export async function privateFile(path: string) {
  if ((await lstat(path)).uid !== process.getuid!()) throw new Error('operator-owned configuration required')
  return readPrivateRuntimeFile(path)
}

export function options(argv: string[]) {
  const [action, ...args] = argv
  const { values } = parseArgs({ args, options: {
    root: { type: 'string' }, task: { type: 'string' }, zone: { type: 'string' }, stage: { type: 'string' },
    server: { type: 'string' }, client: { type: 'string' }, confirm: { type: 'boolean' }, actor: { type: 'string' },
  } })
  const stages: Record<string, string[]> = {
    test: ['plan', 'server', 'verify', 'client', 'business', 'check'],
    prod: ['admission', 'sync', 'plan', 'verify'], push: [], status: [],
  }
  if (!values.root || !Object.hasOwn(stages, action) || values.stage && !stages[action].includes(values.stage)) {
    throw new Error('usage: teams-deploy test|prod|push|status --root DIR [--task ID] [--zone ZONE|all] [--stage STEP]')
  }
  const task = values.task ?? (action === 'test' && (!values.stage || values.stage === 'plan' || values.stage === 'server')
    ? new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + '-' + randomUUID().slice(0, 8) : '')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(task)) throw new Error('explicit valid task required')
  const readOnly = action === 'status' || values.stage === 'admission'
  if (readOnly ? values.zone : !values.zone) throw new Error('specify --zone only for a target operation')
  if (action !== 'test' && (values.server || values.client)) throw new Error('only test selects versions')
  const authorized = action === 'push' || action === 'prod' && !readOnly
  if (authorized !== Boolean(values.confirm) || values.actor && (action !== 'prod' || readOnly)) throw new Error('prod and push each require separate --confirm')
  return { ...values, task, root: resolve(values.root), action }
}

export function targets(zones: string[], zone: string) {
  if (zones.length < 2 || zones.length !== new Set(zones).size || zones.some(z => !/^[a-z][a-z0-9-]*$/.test(z) || z === 'all')) throw new Error('invalid deployment zones')
  if (zone === 'all') return zones
  if (!zones.includes(zone)) throw new Error('unknown zone')
  return [zone]
}

export async function siteConfig(root: string, name: string, registry: string) {
  const raw = await privateFile(join(root, 'config', name + '.yaml'))
  const env = parseEnv(await privateFile(join(root, 'secrets', name + '.env')))
  const site = expandBusinessYaml(raw, env) as Site
  const test = name.endsWith('-test')
  if (site.environment !== (test ? 'test' : 'prod') || site.instance !== site.environment || site.purpose !== (test ? 'dev' : 'prod')
    || site.artifacts.registry !== registry || site.productionArchive || site.candidateFile || site.releasesFile
    || (test ? site.archive || site.nodeIds : !site.archive || site.device)) throw new Error('inconsistent environment configuration for ' + name)
  return site
}

export async function deploymentYaml(site: Site, directory: string, releasesFile?: string) {
  const { device, archive, nodeIds, runtime, ...spec } = site
  if (!runtime) return dump({ ...spec, releasesFile })
  const environmentFile = join(directory, 'runtime.env')
  const lines = Object.entries(runtime).map(([key, value]) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('invalid environment entry')
    return key + '=' + value + '\n'
  })
  await atomicWrite(environmentFile, lines.join(''), 0o600)
  return dump({ ...spec, releasesFile, runtime: { environmentFile } })
}

export async function inventory(root: string) {
  return load(await privateFile(join(root, 'config/environments.yaml')), { schema: JSON_SCHEMA }) as Inventory
}
