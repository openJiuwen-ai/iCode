// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { packOwnerClient } from '../../../../../business/tests/fixtures/owner-delivery/pack.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTarArchive as createTar } from '../../../../../framework/shared/archive/safe-tar.js'
import ts from 'typescript'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { assembleBootstrapApp } from '../../../../../engineering/release/assemble-bootstrap.js'
import { describePlugin } from '../../../../../engineering/release/plugin-release.js'
import { createProductRelease } from '../../../../../engineering/release/src/product-release.js'
import { releaseSnapshotBytes } from '../../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { installationPlanFixture } from './installation-plan-fixture.js'
import type { BundleArtifact } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { BuiltinSkillArtifact } from '../../../../../framework/shared/plugin-contracts/builtin-skills.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }

const exec = promisify(execFile)
export const labAccountServerVersion = declaredVersions.components['account-access-server']
export const labHistoricalRef = '234779f2ada607f7003110155839e87918b3208a'
export const labVersions = {
  legacy: '1.19.0',
  a: '1.20.0',
  b: '1.21.0',
  c: '1.22.0',
  bad: '1.23.0',
  stalled: '1.24.0',
  badPlugin: '1.25.0',
  d: '1.26.0',
} as const
export type LabVersion = keyof typeof labVersions

function rewriteExportedModuleVersion(fileName: string, content: string, previous: string, targetVersion: string): string {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS)
  let initializer: ts.StringLiteralLike | undefined
  let exportedLocalName: string | undefined

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement) && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === 'version') {
          if (declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) initializer = declaration.initializer
        }
      }
    } else if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const specifier of statement.exportClause.elements) {
        if (specifier.name.text === 'version') {
          exportedLocalName = (specifier.propertyName ?? specifier.name).text
        }
      }
    }
  }

  if (!initializer && exportedLocalName) {
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === exportedLocalName) {
          if (declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) initializer = declaration.initializer
        }
      }
    }
  }

  if (!initializer || initializer.text !== previous) {
    throw new Error(`reversionPluginArtifact: failed to locate exported version ${JSON.stringify(previous)} in ${fileName}`)
  }
  if (previous === targetVersion) return content
  return content.slice(0, initializer.getStart(sourceFile))
    + JSON.stringify(targetVersion)
    + content.slice(initializer.getEnd())
}

export function reversionPluginArtifact<T extends Record<string, any>>(source: T, targetVersion: string): T {
  const clone = structuredClone(source)
  const meta = (clone.manifest ?? clone) as { version: string; business?: string; ui?: string; entry?: string }
  const previous = meta.version
  const files = clone.files as Record<string, string>
  const entryFiles = [...new Set([meta.business, meta.ui, meta.entry].filter((name): name is string => typeof name === 'string' && name.length > 0))]
  if (!entryFiles.length) {
    throw new Error('reversionPluginArtifact: artifact declares no executable entry files')
  }
  for (const name of entryFiles) {
    const content = files[name]
    if (typeof content !== 'string') {
      throw new Error(`reversionPluginArtifact: missing entry file ${name}`)
    }
    files[name] = rewriteExportedModuleVersion(name, content, previous, targetVersion)
  }
  meta.version = targetVersion
  return clone
}

export function labPlatformArtifact(source: { componentId: string; files: Record<string, string>; [key: string]: unknown }, name: LabVersion) {
  const artifact = structuredClone(source), id = artifact.componentId, version = labVersions[name]
  if (!version) throw new Error('unknown laboratory fixture version')
  artifact.version = version
  const entry = Object.keys(artifact.files).find(file => file.endsWith('.js'))
  if (!entry) throw new Error('laboratory platform artifact has no executable')
  const original = Buffer.from(artifact.files[entry]!, 'base64').toString()
  let prefix = `// immutable upgrade-lab fixture ${id}@${version}\n`
  if (id === 'client-core' && name === 'bad') prefix += 'throw new Error("upgrade-lab-candidate-startup-failure");\n'
  if (id === 'client-daemon' && name === 'bad') prefix += 'throw new Error("upgrade-lab-daemon-startup-failure");\n'
  if (id === 'client-web-gateway' && name === 'bad') prefix += 'throw new Error("upgrade-lab-gateway-startup-failure");\n'
  if (id === 'client-core' && (name === 'a' || name === 'legacy')) prefix += `if ((await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/lab-restore-gate')) {
await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/lab-restore-started', String(process.pid));
while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/lab-restore-continue')) await new Promise(r => setTimeout(r,25)); }\n`
  if (id === 'client-core' && name === 'b') prefix += `if ((await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/lab-fail-once')) {
await (await import('node:fs/promises')).unlink(process.env.ICODE_DATA_DIR + '/lab-fail-once').catch(() => {});
throw new Error("upgrade-lab-transient-fail-once"); }\n`
  if (id === 'client-core' && name === 'stalled') prefix += `await (await import('node:fs/promises')).writeFile(process.env.ICODE_DATA_DIR + '/lab-candidate-started', String(process.pid));
while (!(await import('node:fs')).existsSync(process.env.ICODE_DATA_DIR + '/lab-candidate-continue')) await new Promise(r => setTimeout(r, 25));\n`
  artifact.files[entry] = Buffer.from(prefix + original).toString('base64')
  if (id === 'client-installer' && artifact.files['deploy/client-update.js']) {
    const receipt = `if (process.argv[3]) { const fs=await import('node:fs/promises'); await fs.mkdir(process.argv[3]+'/installation',{recursive:true}); await fs.appendFile(process.argv[3]+'/installation/lab-executions.ndjson',JSON.stringify({pid:process.pid,action:process.argv[2],targetId:process.argv[4],entry:process.argv[1],at:new Date().toISOString()})+'\\n',{flush:true}); }\n`
    artifact.files['deploy/client-update.js'] = Buffer.from(receipt + Buffer.from(artifact.files['deploy/client-update.js'], 'base64').toString()).toString('base64')
  }
  if (id === 'client-installer' && ['a', 'b', 'c', 'd'].includes(name)) {
    artifact.files[`deploy/lab-inventory/${name}.txt`] = Buffer.from(`inventory-${name}`).toString('base64')
  }
  return artifact
}

function buildProbePlugin(name: LabVersion, version: string): BundleArtifact {
  const dependencies = name === 'legacy'
    ? []
    : [{ componentId: 'skill-teams-collaboration', range: '>=1.0.0-0 <2.0.0-0', host: 'resource' as const }]
  return {
    manifest: {
      id: 'upgrade-lab-probe',
      version,
      hostApi: '4',
      business: 'business.js',
      contract: 'contract.json',
      contributions: [],
      dependencies,
    },
    files: {
      'contract.json': '{}',
      'business.js': `export const version = ${JSON.stringify(version)};
export default async (ctx, config) => {
  ${name === 'badPlugin' ? 'throw new Error("upgrade-lab-plugin-startup-failure");' : ''}
  const fs = await import('node:fs/promises');
  const syncFs = await import('node:fs');
  await fs.mkdir(config.dataDir, { recursive: true });
  const recordsFile = config.dataDir + '/records.json';
  const queueFile = config.dataDir + '/queue.json';
  const readJson = async (target, fallback) => {
    try { return JSON.parse(await fs.readFile(target, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  };
  const writeAtomic = async (target, value) => {
    const tmp = target + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2);
    await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600, flush: true });
    await fs.rename(tmp, target);
  };
  let flushing = Promise.resolve({ flushed: 0, remaining: 0 });
  const flushQueue = () => {
    const run = flushing.then(async () => {
      const state = await readJson(queueFile, { pending: [] });
      if (!Array.isArray(state.pending) || !state.pending.length) return { flushed: 0, remaining: 0 };
      const remaining = [];
      let flushed = 0;
      for (const item of state.pending) {
        try {
          const r = await fetch('http://server:47832/service-call', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'upsert', id: item.id, clientId: item.clientId, payload: item.payload }),
            signal: AbortSignal.timeout(2500),
          });
          const s = await r.json();
          if (r.ok && s.status === 200 && s.body?.ok === true) flushed++;
          else remaining.push(item);
        } catch {
          remaining.push(item);
        }
      }
      await writeAtomic(queueFile, { pending: remaining });
      return { flushed, remaining: remaining.length };
    });
    flushing = run.catch(() => ({ flushed: 0, remaining: -1 }));
    return run;
  };
  ctx.effect(() => () => flushQueue().catch(() => {}));
  if (!syncFs.existsSync(config.dataDir + '/hold-auto-flush')) {
    setTimeout(() => { void flushQueue().catch(() => {}); }, 150).unref();
  }
  ctx.provide('upgrade-lab-probe', {
    version,
    health: async () => {
      ${name === 'd' ? 'return true;' : 'await readJson(recordsFile, null); return true;'}
    },
    call: async input => {
      if (input.op === 'seed') {
        await writeAtomic(recordsFile, input.data);
        return { version, seeded: true };
      }
      if (input.op === 'enqueue') {
        if (input.holdAutoFlush) await fs.writeFile(config.dataDir + '/hold-auto-flush', '1', { mode: 0o600, flush: true });
        const state = await readJson(queueFile, { pending: [] });
        const next = state.pending.filter(row => row.id !== input.item.id);
        next.push(input.item);
        await writeAtomic(queueFile, { pending: next });
        return { version, pending: next.length };
      }
      if (input.op === 'queue-state') {
        const state = await readJson(queueFile, { pending: [] });
        return { version, pending: state.pending };
      }
      if (input.op === 'flush') {
        await fs.rm(config.dataDir + '/hold-auto-flush', { force: true });
        return { version, ...(await flushQueue()) };
      }
      if (input.op === 'skills') {
        const skills = config.resources ? await config.resources.skills('upgrade-lab-probe') : [];
        return { version, skills: skills.map(s => ({ componentId: s.artifact.componentId, version: s.artifact.version, sha256: s.sha256 })) };
      }
      if (input.op === 'service' || input.op === 'v2-strict') {
        const payload = input.op === 'v2-strict' && ${name === 'd' ? 'true' : 'false'} ? { action: 'v2-only', value: input.value } : { value: input.value };
        const r = await fetch('http://server:47832/service-call', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(4000),
        });
        const s = await r.json();
        if (!r.ok || s.status !== 200) throw new Error('upgrade-lab-business-service-unavailable');
        if (input.op === 'v2-strict' && ${name === 'd' ? 's.body.api !== 2' : 's.body.api !== 1'}) {
          throw new Error('upgrade-lab-version-mismatch-requires-client-upgrade');
        }
        if (input.op === 'service' && typeof s.body.value !== 'number') {
          throw new Error('upgrade-lab-business-service-api-incompatible');
        }
        return { version, value: s.body.value ?? input.value, api: s.body.api, fixture: 'real-worker-service' };
      }
      const data = await readJson(recordsFile, undefined);
      const state = await readJson(queueFile, { pending: [] });
      return { version, value: input.value, data, pendingCount: state.pending.length, fixture: 'real-worker' };
    },
  });
};`,
    },
  }
}

function buildProviderService(name: LabVersion, version: string) {
  const api = name === 'd' ? 2 : 1
  const additive = name === 'c' || name === 'd'
  return {
    componentId: 'upgrade-lab-provider',
    featureId: 'upgrade-lab-provider',
    version,
    hostApi: 'server-v2',
    entry: 'business.js',
    contract: 'contract.json',
    database: { schema: 'upgrade_lab_data' },
    dependencies: [],
    files: {
      'contract.json': '{}',
      'business.js': `export const version = ${JSON.stringify(version)};
export default async (ctx, config) => {
  const db = config.database;
  await db.query('CREATE TABLE IF NOT EXISTS upgrade_lab_data.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const applied = await db.query('SELECT version FROM upgrade_lab_data.schema_migrations ORDER BY version');
  const known = new Set(['0001_initial_records']);
  for (const row of applied.rows) {
    if (!known.has(String(row.version))) throw new Error('upgrade-lab-unknown-schema-migration:' + row.version);
  }
  await db.query('CREATE TABLE IF NOT EXISTS upgrade_lab_data.records (id text PRIMARY KEY, client_id text NOT NULL, payload jsonb NOT NULL, created_version text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  await db.query("INSERT INTO upgrade_lab_data.schema_migrations (version) VALUES ('0001_initial_records') ON CONFLICT DO NOTHING");
  ${additive ? `await db.query("ALTER TABLE upgrade_lab_data.records ADD COLUMN IF NOT EXISTS additive_note text NOT NULL DEFAULT 'additive-evolution'");` : ''}
  ctx.provide('upgrade-lab-provider', {
    version,
    health: async () => { await db.query('SELECT 1'); return true; },
    call: async input => {
      if (input && input.action === 'upsert') {
        await db.query(
          'INSERT INTO upgrade_lab_data.records (id, client_id, payload, created_version, updated_at) VALUES ($1, $2, $3::jsonb, $4, now()) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, created_version = EXCLUDED.created_version, updated_at = now()',
          [String(input.id), String(input.clientId), JSON.stringify(input.payload), version]
        );
        return { ok: true, version, id: String(input.id), api: ${api} };
      }
      if (input && input.action === 'list') {
        const result = input.clientId
          ? await db.query('SELECT id, client_id AS "clientId", payload, created_version AS "createdVersion" FROM upgrade_lab_data.records WHERE client_id = $1 ORDER BY id', [String(input.clientId)])
          : await db.query('SELECT id, client_id AS "clientId", payload, created_version AS "createdVersion" FROM upgrade_lab_data.records ORDER BY id');
        return { ok: true, version, api: ${api}, rows: result.rows };
      }
      if (input && input.action === 'v2-only') {
        ${name === 'd' ? `return { ok: true, version, api: 2, feature: 'v2-exclusive' };` : `throw Object.assign(new Error('upgrade-lab-v2-feature-requires-d'), { status: 400 });`}
      }
      return { version, api: ${api}, value: input?.value };
    },
  });
};`,
    },
  }
}

export async function prepareLabArtifacts(output: string, historicalDist: string) {
  await mkdir(output, { recursive: false, mode: 0o700 })
  const blobs = join(output, 'blobs')
  await mkdir(blobs)
  const artifacts: Record<string, unknown> = {}, plans: Record<string, unknown> = {}, releases: any[] = []
  const archive = async (bytes: Buffer) => {
    const digest = sha256(bytes)
    await writeFile(join(blobs, digest), bytes)
    return digest
  }
  const hostBytes = await readFile('dist/components/business-host/artifact.json')
  const hostArtifact = JSON.parse(hostBytes.toString())
  const serviceHost = { componentId: 'business-host', version: hostArtifact.version, sha256: await archive(hostBytes), size: hostBytes.length,
    type: 'platform', hostApi: 'server-host-v1', publisher: 'icode-teams-official', artifact: 'artifact.json', dependencies: [], serverRuntime: 'server-runtime-v1' }
  releases.push(serviceHost)
  for (const [name, contents] of Object.entries(hostArtifact.files)) {
    await mkdir(join(output, 'service-runtime', name.substring(0, name.lastIndexOf('/'))), { recursive: true })
    await writeFile(join(output, 'service-runtime', name), Buffer.from(contents as string, 'base64'))
  }

  const accountClientSourceBytes = await readFile('dist/plugins/account-access/artifact.json')
  const accountServerSourceBytes = await readFile('dist/plugins/account-access/server-artifact.json')
  const clientConfigSourceBytes = await readFile('dist/plugins/client-configuration/artifact.json')
  const skillSourceBytes = await readFile('dist/skills/skill-teams-collaboration/artifact.json')

  const accountClientSource = JSON.parse(accountClientSourceBytes.toString('utf8')) as BundleArtifact
  const accountServerSource = JSON.parse(accountServerSourceBytes.toString('utf8')) as Record<string, any>
  const clientConfigSource = JSON.parse(clientConfigSourceBytes.toString('utf8')) as BundleArtifact
  const skillSource = JSON.parse(skillSourceBytes.toString('utf8')) as BuiltinSkillArtifact

  const accountServerLab = reversionPluginArtifact(accountServerSource, labAccountServerVersion)
  const accountServerBytes = Buffer.from(JSON.stringify(accountServerLab))
  await archive(accountServerBytes)
  releases.push(describePlugin(accountServerBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' }))

  const proof: Record<string, string> = {
    'business-host': serviceHost.sha256,
    'account-access': sha256(accountClientSourceBytes),
    'account-access-server': sha256(accountServerSourceBytes),
    'client-configuration': sha256(clientConfigSourceBytes),
    'skill-teams-collaboration': sha256(skillSourceBytes),
  }
  const historicalProof: Record<string, string> = {}
  for (const id of clientPlatformIds) proof[id] = sha256(await readFile(`dist/components/${id}/artifact.json`))
  for (const id of clientPlatformIds) historicalProof[id] = sha256(await readFile(join(historicalDist, 'components', id, 'artifact.json')))

  const runtime = join(output, 'node-runtime')
  await mkdir(join(runtime, 'bin'), { recursive: true })
  await cp(process.execPath, join(runtime, 'bin/node'))
  await exec('tar', ['-czf', join(output, 'runtime.tar.gz'), '-C', output, 'node-runtime'])

  for (const [name, version] of Object.entries(labVersions)) {
    const directory = join(output, name), dist = join(directory, 'dist')
    await mkdir(join(dist, 'platform'), { recursive: true })
    const selected: any[] = []
    for (const id of clientPlatformIds) {
      const source = name === 'legacy' ? join(historicalDist, 'components', id, 'artifact.json') : `dist/components/${id}/artifact.json`
      const artifact = labPlatformArtifact(JSON.parse(await readFile(source, 'utf8')), name as LabVersion)
      const bytes = Buffer.from(JSON.stringify(artifact)), digest = await archive(bytes)
      await mkdir(join(dist, 'components', id), { recursive: true })
      await writeFile(join(dist, 'components', id, 'artifact.json'), bytes)
      const release = { componentId: id, version, type: 'platform', hostApi: 'component-v1', publisher: 'icode-teams-official',
        dependencies: [], clientUpdateProtocol: artifact.clientUpdateProtocol, supportedUiApis: artifact.supportedUiApis,
        ...(artifact.clientHostContractVersion === undefined ? {} : { clientHostContractVersion: artifact.clientHostContractVersion }),
        ...(artifact.windowsEnvHelperProtocol === undefined ? {} : { windowsEnvHelperProtocol: artifact.windowsEnvHelperProtocol }),
        ...(artifact.requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol: artifact.requiresWindowsEnvHelperProtocol }),
        sha256: digest, size: bytes.length, artifact: 'artifact.json' }
      releases.push(release); selected.push(release)
    }

    const plugin = buildProbePlugin(name as LabVersion, version)
    const pluginBytes = Buffer.from(JSON.stringify(plugin))
    await archive(pluginBytes)
    const pluginRelease = describePlugin(pluginBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
    releases.push(pluginRelease); selected.push(pluginRelease)

    const disabledPlugin: BundleArtifact = {
      manifest: {
        id: 'upgrade-lab-disabled',
        version,
        hostApi: '4',
        business: 'business.js',
        contract: 'contract.json',
        contributions: [],
        dependencies: [],
      },
      files: {
        'contract.json': '{}',
        'business.js': `export const version = ${JSON.stringify(version)}; export default ctx => ctx.provide('upgrade-lab-disabled', { version, health: () => true, call: () => ({ version, unexpectedActive: true }) });`,
      },
    }
    const disabledBytes = Buffer.from(JSON.stringify(disabledPlugin))
    await archive(disabledBytes)
    const disabledRelease = describePlugin(disabledBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
    releases.push(disabledRelease); selected.push(disabledRelease)

    const ownerFile = join(directory, 'owner-client.json')
    await packOwnerClient(version, ownerFile)
    const ownerBytes = await readFile(ownerFile), owner = JSON.parse(ownerBytes.toString()) as BundleArtifact
    await archive(ownerBytes)
    const ownerRelease = describePlugin(ownerBytes, { artifact: 'artifact.json', publisher: 'Ordinary Owner' })
    releases.push(ownerRelease); selected.push(ownerRelease)

    const dependent: BundleArtifact = {
      manifest: {
        id: 'upgrade-lab-dependent',
        version,
        hostApi: '4',
        business: 'business.js',
        contract: 'contract.json',
        contributions: [],
        dependencies: [{ componentId: 'upgrade-lab-provider', host: 'service', range: '>=1.21.0 <2.0.0-0' }],
      },
      files: {
        'contract.json': '{}',
        'business.js': `export const version=${JSON.stringify(version)}; export default ctx=>ctx.provide('upgrade-lab-dependent',{version,health:()=>true,call:input=>({version,value:input.value})});`,
      },
    }
    const dependentBytes = Buffer.from(JSON.stringify(dependent))
    await archive(dependentBytes)
    const dependentRelease = describePlugin(dependentBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
    releases.push(dependentRelease); selected.push(dependentRelease)

    let planPlugins: BundleArtifact[] = [plugin, owner]
    let planSkills: BuiltinSkillArtifact[] = []
    if (name !== 'legacy') {
      const accountClient = reversionPluginArtifact(accountClientSource, version)
      const accountClientBytes = Buffer.from(JSON.stringify(accountClient))
      await archive(accountClientBytes)
      const accountClientRelease = describePlugin(accountClientBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
      releases.push(accountClientRelease); selected.push(accountClientRelease)

      const clientConfig = reversionPluginArtifact(clientConfigSource, version)
      const clientConfigBytes = Buffer.from(JSON.stringify(clientConfig))
      await archive(clientConfigBytes)
      const clientConfigRelease = describePlugin(clientConfigBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
      releases.push(clientConfigRelease); selected.push(clientConfigRelease)

      const skill = { ...structuredClone(skillSource), version }
      const skillBytes = Buffer.from(JSON.stringify(skill)), skillDigest = await archive(skillBytes)
      const skillRelease = {
        componentId: skill.componentId,
        version,
        type: 'skill' as const,
        hostApi: 'skill-v1' as const,
        publisher: 'icode-teams-official',
        dependencies: skill.dependencies,
        artifact: 'artifact.json',
        sha256: skillDigest,
        size: skillBytes.length,
      }
      releases.push(skillRelease); selected.push(skillRelease)

      planPlugins = [accountClient, clientConfig, plugin, disabledPlugin, owner]
      planSkills = [skill]
    }

    const artifacts_list: any[] = selected
    if (name === 'b') {
      const incompatBytes = Buffer.from(JSON.stringify({
        manifest: {
          id: 'upgrade-lab-incompat-hostapi',
          version,
          hostApi: '7',
          business: 'business.js',
          contract: 'contract.json',
          contributions: [],
          dependencies: [],
        },
        files: {
          'contract.json': '{}',
          'business.js': `export const version = ${JSON.stringify(version)}; export default () => {};`,
        },
      }))
      const incompatDigest = await archive(incompatBytes)
      const incompatRelease = {
        componentId: 'upgrade-lab-incompat-hostapi',
        version,
        type: 'feature' as const,
        hostApi: '7',
        publisher: 'icode-teams-official',
        dependencies: [],
        artifact: 'artifact.json',
        sha256: incompatDigest,
        size: incompatBytes.length,
      }
      releases.push(incompatRelease)
      artifacts_list.push(incompatRelease)
    }

    const serviceArtifact = buildProviderService(name as LabVersion, version)
    const serviceBytes = Buffer.from(JSON.stringify(serviceArtifact))
    await archive(serviceBytes)
    releases.push(describePlugin(serviceBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' }))

    if (name === 'a' || name === 'b') {
      const coldProvider = {
        componentId: 'upgrade-lab-cold-provider',
        featureId: 'upgrade-lab-cold-provider',
        version,
        hostApi: 'server-v2',
        pluginScope: { layer: 'platform', id: 'cold-lab-provider' },
        ...(name === 'b' ? { initializationActions: ['cold.sync'] } : {}),
        entry: 'business.js',
        contract: 'contract.json',
        dependencies: [],
        files: {
          'contract.json': '{}',
          'business.js': name === 'a'
            ? `export const version = ${JSON.stringify(version)}; export default ctx => ctx.provide('upgrade-lab-cold-provider', { version, health: () => true, call: () => ({ version, baseline: true }) });`
            : `export const version = ${JSON.stringify(version)}; export default (ctx, config) => { if (config.initialization?.version !== 1) throw new Error('initialization host required'); ctx.effect(() => () => new Promise(() => {})); ctx.provide('upgrade-lab-cold-provider', { version, health: () => true, expectInitializers() {}, initializeFromDependency() { return { ok: true }; }, call: () => ({ version, upgraded: true }) }); };`,
        },
      }
      const coldProviderBytes = Buffer.from(JSON.stringify(coldProvider))
      await archive(coldProviderBytes)
      releases.push(describePlugin(coldProviderBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' }))

      const coldConsumer = {
        componentId: 'upgrade-lab-cold-consumer',
        featureId: 'upgrade-lab-cold-consumer',
        version,
        hostApi: 'server-v2',
        pluginScope: { layer: 'business', id: 'cold-lab-consumer' },
        entry: 'business.js',
        contract: 'contract.json',
        dependencies: name === 'a'
          ? [{ componentId: 'upgrade-lab-cold-provider', range: '>=1.20.0-0 <2.0.0-0' }]
          : [{ componentId: 'upgrade-lab-cold-provider', range: '>=1.20.0-0 <2.0.0-0', actions: ['cold.sync'], initializationActions: ['cold.sync'] }],
        files: {
          'contract.json': '{}',
          'business.js': name === 'a'
            ? `export const version = ${JSON.stringify(version)}; export default ctx => ctx.provide('upgrade-lab-cold-consumer', { version, health: () => true, call: () => ({ version, baseline: true }) });`
            : `export const version = ${JSON.stringify(version)}; export default ctx => ctx.provide('upgrade-lab-cold-consumer', { version, health: () => true, async initializeDependencies(call) { await call('upgrade-lab-cold-provider', { action: 'cold.sync' }); throw new Error('upgrade-lab-cold-consumer-startup-failure'); }, call: () => ({ version, upgraded: true }) });`,
        },
      }
      const coldConsumerBytes = Buffer.from(JSON.stringify(coldConsumer))
      await archive(coldConsumerBytes)
      releases.push(describePlugin(coldConsumerBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' }))
    }

    if (name === 'a' || name === 'b') {
      const extProviderVersion = name === 'a' ? version : '2.0.0'
      const extProvider: BundleArtifact = {
        manifest: {
          id: 'upgrade-lab-ext-provider',
          version: extProviderVersion,
          hostApi: '4',
          business: 'business.js',
          contract: 'contract.json',
          contributions: [],
          dependencies: [],
        },
        files: {
          'contract.json': '{}',
          'business.js': `export const version = ${JSON.stringify(extProviderVersion)}; export default ctx => ctx.provide('upgrade-lab-ext-provider', { version, health: () => true, call: input => ({ extProvider: true, version, echo: input ?? null }) });`,
        },
      }
      const extProviderBytes = Buffer.from(JSON.stringify(extProvider))
      await archive(extProviderBytes)
      const extProviderRelease = describePlugin(extProviderBytes, { artifact: 'artifact.json', publisher: 'icode-teams-official' })
      releases.push(extProviderRelease)
      artifacts_list.push(extProviderRelease)

      const extAddon: BundleArtifact = {
        manifest: {
          id: 'upgrade-lab-ext-addon',
          version,
          hostApi: '5',
          sourceKind: 'teams',
          business: 'business.js',
          contract: 'contract.json',
          contributions: [],
          dependencies: name === 'a'
            ? [{ componentId: 'upgrade-lab-ext-provider', range: '>=1.20.0-0 <2.0.0-0' }]
            : [{ componentId: 'upgrade-lab-ext-provider', range: '>=2.0.0-0 <3.0.0-0' }],
        },
        files: {
          'contract.json': '{}',
          'business.js': `export const version = ${JSON.stringify(version)}; export default ctx => ctx.provide('upgrade-lab-ext-addon', { version, health: () => true, call: input => ({ extAddon: true, version, echo: input ?? null }) });`,
        },
      }
      const extAddonBytes = Buffer.from(JSON.stringify(extAddon))
      await archive(extAddonBytes)
      const extAddonRelease = describePlugin(extAddonBytes, { artifact: 'artifact.json', publisher: '@teams-private-extensions/plugins' })
      releases.push(extAddonRelease)
      artifacts_list.push(extAddonRelease)
    }

    await writeFile(join(dist, 'platform/bom.json'), JSON.stringify({ product: 'icode-teams-client', version,
      components: clientPlatformIds.map(componentId => ({ componentId, version })) }))
    if (name === 'legacy') {
      const assembler = pathToFileURL(resolve(historicalDist, '../engineering/release/assemble-bootstrap.ts')).href
      await exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `const {assembleBootstrapApp}=await import(${JSON.stringify(assembler)});await assembleBootstrapApp(${JSON.stringify(dist)},${JSON.stringify(join(directory, 'app'))},${JSON.stringify(version)});`])
      await exec('zip', ['-qry', join(directory, 'app.zip'), '.'], { cwd: join(directory, 'app') })
    } else {
      const app = join(directory, 'app')
      const { files } = await assembleBootstrapApp(dist, app, version)
      await createTar({ file: join(directory, 'app.tar.gz'), cwd: app, gzip: true, portable: true },
        files.map(name => `dist/${name}`).sort())
    }
    await cp(join(output, 'runtime.tar.gz'), join(directory, 'runtime.tar.gz'))
    const installation = await installationPlanFixture(directory, dist, version, planPlugins, {
      skills: planSkills,
      appArchive: name === 'legacy' ? 'app.zip' : 'app.tar.gz',
      publishers: { [owner.manifest.id]: 'Ordinary Owner' },
    })
    for (const [digest, bytes] of installation.blobs) await writeFile(join(blobs, digest), bytes)
    plans[name] = installation.plan('http://127.0.0.1:47831', 'test')
    artifacts[name] = selected
  }
  const combinations: Record<string, any> = {}
  const productIds: Record<string, string> = {}
  const productBuiltAt = '2026-12-01T00:00:00Z'
  const productCommit = 'a'.repeat(40)
  for (const name of ['a', 'b', 'c', 'd'] as const) {
    const version = labVersions[name]
    const officialMembers = (artifacts[name] as any[])
      .filter((r: any) => r.publisher === 'icode-teams-official' && r.componentId !== 'upgrade-lab-incompat-hostapi' && r.componentId !== 'upgrade-lab-dependent' && r.componentId !== 'upgrade-lab-disabled' && r.componentId !== 'upgrade-lab-ext-addon' && r.componentId !== 'upgrade-lab-ext-provider')
      .map((r: any) => {
        const enriched = {
          ...r,
          dependencies: r.dependencies ?? [],
          source: { ref: 'main', commit: productCommit },
          builtAt: productBuiltAt,
        }
        const descBytes = releaseSnapshotBytes(enriched)
        return {
          ...enriched,
          npmArtifact: {
            registry: 'http://127.0.0.1:47831/',
            name: `@icode-teams/component-${r.componentId}`,
            version: r.version,
            integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
            tarball: `http://127.0.0.1:47831/fixture-${r.componentId}-${r.version}.tgz`,
            releaseFormat: 2 as const,
            description: { sha256: sha256(descBytes), size: descBytes.length },
          },
        }
      })
    const product = createProductRelease('client', version, officialMembers, productBuiltAt)
    combinations[product.id] = product
    productIds[name] = product.id
    if (name === 'b') {
      const extProvider = (artifacts[name] as any[]).find((r: any) => r.componentId === 'upgrade-lab-ext-provider')
      if (extProvider) {
        const enriched = {
          ...extProvider,
          dependencies: extProvider.dependencies ?? [],
          source: { ref: 'main', commit: productCommit },
          builtAt: productBuiltAt,
        }
        const descBytes = releaseSnapshotBytes(enriched)
        const withExtProvider = createProductRelease('client', '1.21.1', [
          ...officialMembers,
          {
            ...enriched,
            npmArtifact: {
              registry: 'http://127.0.0.1:47831/',
              name: `@icode-teams/component-${extProvider.componentId}`,
              version: extProvider.version,
              integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
              tarball: `http://127.0.0.1:47831/fixture-${extProvider.componentId}-${extProvider.version}.tgz`,
              releaseFormat: 2 as const,
              description: { sha256: sha256(descBytes), size: descBytes.length },
            },
          },
        ], productBuiltAt)
        combinations[withExtProvider.id] = withExtProvider
        productIds['b-with-ext-provider'] = withExtProvider.id
      }
    }
  }
  const source = (await exec('git', ['rev-parse', 'HEAD'])).stdout.trim()
  await writeFile(join(output, 'fixtures.json'), JSON.stringify({ schema: 1, source, inputs: proof, recipeSha256: sha256(await readFile(import.meta.filename)), runtime: process.versions.node,
    historical: { ref: labHistoricalRef, inputs: historicalProof }, versions: labVersions, accountServerVersion: labAccountServerVersion, plans, artifacts, releases, combinations, productIds, serviceHost }, null, 2), { mode: 0o600 })
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (!process.argv[2] || !process.argv[3]) throw new Error('usage: node --import tsx .../container-upgrade-lab-artifacts.ts OUTPUT HISTORICAL_DIST')
  await prepareLabArtifacts(resolve(process.argv[2]), resolve(process.argv[3]))
}
