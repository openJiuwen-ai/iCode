// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireFileLock } from '../../../../../framework/shared/file-lock/file-lock.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

type Execute = (command: string, args: string[]) => Promise<string>
const run: Execute = (command, args) => new Promise((resolveRun, reject) => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-4096) })
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
  child.once('error', reject)
  child.once('exit', code => code === 0 ? resolveRun(stdout.trim()) : reject(new Error(`${command} failed (${code}): ${stderr}`)))
})

export interface UpdaterInstallOptions {
  release: string
  payload: string
  expectedSha256: string
  root?: string
  systemdDir?: string
  dryRun?: boolean
  detailed?: boolean
  readProcessCmdline?: (pid: number) => Promise<string[]>
}

const unit = 'icode-teams-updater@test.service'
const override = '10-icode-updater-release.conf'
const phases = new Set(['completed', 'failed', 'rolled-back', 'cancelled'])

async function checkOperations(root: string): Promise<void> {
  const directory = join(root, 'host-update-operations')
  for (const componentId of ['control-host', 'business-host']) {
    if (!/^releases\/[a-f0-9]{64}$/.test(await readlink(join(root, 'components', componentId, 'current')))) throw new Error(`unrecognized ${componentId} installation`)
    const identity = await readFile(join(root, 'components', componentId, 'identity.env'), 'utf8')
    if (!/^ICODE_COMPONENT_VERSION=\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\nICODE_COMPONENT_SHA256=[a-f0-9]{64}\n$/.test(identity)) throw new Error(`invalid ${componentId} installation identity`)
  }
  for (const name of await readdir(directory)) {
    if (!/^[A-Za-z0-9.-]{1,128}\.json$/.test(name)) continue
    const item = JSON.parse(await readFile(join(directory, name), 'utf8')) as { phase?: string; intent?: string; preparedDigests?: Record<string, string>;
      previous?: Record<string, { target?: string; identity?: string }>;
      deployment?: { id?: string; contractVersion?: number; components?: Array<{ componentId?: string; from?: { sha256?: string }; to?: { sha256?: string } }>;
        coordinated?: { planId?: string; preparationId?: string; action?: string } } }
    if (item.phase && phases.has(item.phase)) continue
    if (item.deployment?.contractVersion !== 3) throw new Error(`legacy Host updater operation blocks maintenance and requires explicit recovery: ${name}`)
    if (item.phase !== 'ready') throw new Error(`Host updater operation blocks maintenance: ${name} (${item.phase ?? 'unknown'})`)
    const deployment = item.deployment
    if (!deployment || `${deployment.id}.json` !== name || deployment.contractVersion !== 3 || !Array.isArray(deployment.components) || !deployment.components.length
      || new Set(deployment.components.map(component => component.componentId)).size !== deployment.components.length
      || !/^[a-f0-9]{64}$/.test(item.intent ?? '')
      || !/^[a-f0-9]{64}$/.test(deployment.coordinated?.planId ?? '')
      || !/^[a-f0-9]{64}$/.test(deployment.coordinated?.preparationId ?? '')
      || deployment.components.some(component => !['control-host', 'business-host'].includes(component.componentId ?? '')
        || !/^[a-f0-9]{64}$/.test(component.from?.sha256 ?? '') || !/^[a-f0-9]{64}$/.test(component.to?.sha256 ?? '')
        || !/^[a-f0-9]{64}$/.test(item.preparedDigests?.[component.componentId!] ?? '')
        || item.previous?.[component.componentId!]?.target !== undefined && item.previous?.[component.componentId!]?.target !== `releases/${component.from!.sha256}`)
      || !['prepare', 'execute'].includes(deployment.coordinated?.action ?? '')) throw new Error(`incomplete ready Host updater operation: ${name}`)
    const intent = sha256(Buffer.from(JSON.stringify({ planId: deployment.coordinated!.planId, preparationId: deployment.coordinated!.preparationId,
      components: deployment.components.map(component => ({ componentId: component.componentId, from: component.from!.sha256, to: component.to!.sha256 })) })))
    if (item.intent !== intent) throw new Error(`ready Host intent mismatch: ${name}`)
    for (const component of deployment.components) {
      const candidate = join(root, 'components', component.componentId!, 'releases', component.to!.sha256!)
      if (!(await stat(candidate)).isDirectory()) throw new Error(`ready Host candidate is unavailable: ${name}/${component.componentId}`)
      const entries: Array<[string, string]> = []
      const visit = async (path: string, prefix = ''): Promise<void> => {
        for (const entry of await readdir(path, { withFileTypes: true })) {
          const entryName = prefix ? `${prefix}/${entry.name}` : entry.name
          const next = join(path, entry.name)
          if (entry.isDirectory()) await visit(next, entryName)
          else if (entry.isFile()) entries.push([entryName, sha256(await readFile(next))])
          else throw new Error(`ready Host candidate contains unsupported entry: ${name}`)
        }
      }
      await visit(candidate)
      const digest = sha256(Buffer.from(JSON.stringify(entries.sort((left, right) => left[0].localeCompare(right[0])))))
      if (item.preparedDigests![component.componentId!] !== digest) throw new Error(`ready Host candidate digest mismatch: ${name}/${component.componentId}`)
    }
  }
}

async function status(execute: Execute) {
  const state = await execute('systemctl', ['show', unit, '--property=ActiveState', '--value'])
  if (!['active', 'inactive', 'failed'].includes(state)) throw new Error('updater state is unavailable or transitioning')
  return state
}

async function pid(execute: Execute): Promise<number> {
  const value = await execute('systemctl', ['show', unit, '--property=MainPID', '--value'])
  if (!/^[1-9]\d*$/.test(value)) throw new Error('updater has no running PID')
  return Number(value)
}

export async function installUpdater(options: UpdaterInstallOptions, execute: Execute = run): Promise<{ pid: number; sha256: string }> {
  if (!/^\d+\.\d+\.\d+-test\.\d+$/.test(options.release) || !/^[a-f0-9]{64}$/.test(options.expectedSha256)) throw new Error('test release and updater digest are required')
  const root = resolve(options.root ?? '/opt/icode-teams/test')
  const payload = resolve(options.payload)
  const systemdDir = resolve(options.systemdDir ?? '/etc/systemd/system')
  const metadata = JSON.parse(await readFile(join(payload, 'server-install.json'), 'utf8')) as { version?: string; updaterSha256?: string }
  const bytes = await readFile(join(payload, 'server-updater.js'))
  const digest = sha256(bytes)
  if (metadata.version !== options.release || metadata.updaterSha256 !== digest || digest !== options.expectedSha256) throw new Error('published updater identity mismatch')
  if (!(await lstat(join(root, 'current'))).isSymbolicLink() || !/^deployments\/[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(await readlink(join(root, 'current')))) throw new Error('unrecognized current Host installation')
  const config = await readFile(join(root, 'stack.env'), 'utf8')
  if (!config.split(/\r?\n/).includes('ICODE_DEPLOYMENT_ENVIRONMENT=test') || !config.split(/\r?\n/).includes(`ICODE_DEPLOYMENT_ROOT=${root}`)) throw new Error('test stack identity mismatch')
  if (config.split(/\r?\n/).some(line => line.startsWith('ICODE_INSTANCE_PURPOSE=') && line !== 'ICODE_INSTANCE_PURPOSE=dev')) throw new Error('test-only updater maintenance requires a TEST installation')
  const node = await execute('/usr/bin/node', ['--version'])
  if (!/^v20\./.test(node)) throw new Error('updater maintenance requires the existing Node 20 runtime')
  const unitFile = await readFile(join(systemdDir, 'icode-teams-updater@.service'), 'utf8')
  if (!unitFile.includes('ExecStart=/usr/bin/node /opt/icode-teams/%i/current/server-updater.js') || root !== '/opt/icode-teams/test' && !options.root) throw new Error('updater unit does not belong to this installation')
  const releaseDir = join(root, 'updater-releases', options.release)
  const target = join(releaseDir, 'server-updater.js')
  const dropinDir = join(systemdDir, `${unit}.d`)
  const dropin = join(dropinDir, override)
  if (options.dryRun) { await checkOperations(root); return { pid: 0, sha256: digest } }
  const unlock = await acquireFileLock(join(root, '.server-install.lock'))
  try {
    const interrupted = (await readdir(root)).filter(name => name.startsWith('.updater-install-'))
    if (interrupted.length) throw new Error('incomplete updater maintenance requires recovery before retry')
    await checkOperations(root)
    const before = await status(execute)
    if (before !== 'active') throw new Error('test updater must be active before maintenance')
    const oldPid = await pid(execute)
    const oldLink = await readlink(join(root, 'current'))
    const oldConfig = sha256(Buffer.from(config))
    const previousOverride = await readFile(dropin).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    const overrideInfo = await lstat(dropin).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (overrideInfo && !overrideInfo.isFile()) throw new Error('updater override is not a regular file')
    if (previousOverride) {
      const prefix = `[Service]\nExecStart=\nExecStart=/usr/bin/node ${root}/updater-releases/`
      const source = previousOverride.toString('utf8')
      if (!source.startsWith(prefix) || !/^[A-Za-z0-9.-]+\/server-updater\.js\n(?:Environment=ICODE_UPDATER_DIAGNOSTICS=detailed\n)?$/.test(source.slice(prefix.length))) throw new Error('unrecognized updater override')
    }
    const expectedOldEntry = previousOverride ? previousOverride.toString('utf8').split('ExecStart=/usr/bin/node ')[1].split('\n')[0]
      : join(root, 'current', 'server-updater.js')
    const oldCommand = options.readProcessCmdline ? await options.readProcessCmdline(oldPid)
      : (await readFile(`/proc/${oldPid}/cmdline`)).toString('utf8').split('\0').filter(Boolean)
    if (oldCommand[0] !== '/usr/bin/node' || oldCommand[1] !== expectedOldEntry) throw new Error('running updater does not match the installed entry')
    const previousEnabled = await execute('systemctl', ['show', unit, '--property=UnitFileState', '--value'])
    if (!['enabled', 'disabled'].includes(previousEnabled)) throw new Error('updater enablement is unavailable')
    const releaseRoot = await lstat(join(root, 'updater-releases')).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (releaseRoot && !releaseRoot.isDirectory()) throw new Error('updater releases path is not a directory')
    const existingDirectory = await lstat(releaseDir).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (existingDirectory && !existingDirectory.isDirectory()) throw new Error('updater release path is not a directory')
    const existingFile = await lstat(target).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (existingFile && !existingFile.isFile()) throw new Error('updater release file is not regular')
    const existing = await readFile(target).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (existing && sha256(existing) !== digest) throw new Error('immutable updater release contains different bytes')
    const next = `[Service]\nExecStart=\nExecStart=/usr/bin/node ${target}\n${options.detailed ? 'Environment=ICODE_UPDATER_DIAGNOSTICS=detailed\n' : ''}`
    if (previousOverride?.toString('utf8') === next && existing) {
      const cmdline = options.readProcessCmdline ? await options.readProcessCmdline(oldPid)
        : (await readFile(`/proc/${oldPid}/cmdline`)).toString('utf8').split('\0').filter(Boolean)
      if (cmdline[0] === '/usr/bin/node' && cmdline[1] === target) return { pid: oldPid, sha256: digest }
    }
    if (!existing) {
      await mkdir(releaseDir, { recursive: true, mode: 0o755 })
      const temp = `${target}.${randomUUID()}.pending`
      await writeFile(temp, bytes, { flag: 'wx', mode: 0o644, flush: true })
      await rename(temp, target)
    }
    const transaction = await mkdtemp(join(root, '.updater-install-'))
    await writeFile(join(transaction, 'recovery.json'), JSON.stringify({ release: options.release, previousOverride: previousOverride?.toString('base64'), previousEnabled,
      oldPid, oldLink, oldConfig, target, digest }), { mode: 0o600, flush: true })
    let stopped = false, changed = false, recovered = false
    try {
      await execute('systemctl', ['stop', unit]); stopped = true
      await checkOperations(root)
      if (await readlink(join(root, 'current')) !== oldLink || sha256(await readFile(join(root, 'stack.env'))) !== oldConfig) throw new Error('Host installation changed during updater maintenance')
      await mkdir(dropinDir, { recursive: true })
      const temporary = `${dropin}.${randomUUID()}.pending`
      await writeFile(temporary, next, { flag: 'wx', mode: 0o644, flush: true })
      await rename(temporary, dropin); changed = true
      await execute('systemctl', ['daemon-reload'])
      await execute('systemctl', ['start', unit])
      const newPid = await pid(execute)
      if (newPid === oldPid || await status(execute) !== 'active') throw new Error('updater restart did not establish a new active process')
      await new Promise(resolveWait => setTimeout(resolveWait, 1_000))
      if (await pid(execute) !== newPid || await status(execute) !== 'active') throw new Error('updater did not remain active after restart')
      const cmdline = options.readProcessCmdline ? await options.readProcessCmdline(newPid)
        : (await readFile(`/proc/${newPid}/cmdline`)).toString('utf8').split('\0').filter(Boolean)
      if (cmdline[0] !== '/usr/bin/node' || cmdline[1] !== target || sha256(await readFile(target)) !== digest) throw new Error('running updater identity differs from release')
      if (await readlink(join(root, 'current')) !== oldLink || sha256(await readFile(join(root, 'stack.env'))) !== oldConfig) throw new Error('Host installation changed during updater maintenance')
      recovered = true
      return { pid: newPid, sha256: digest }
    } catch (error) {
      if (changed) {
        await execute('systemctl', ['stop', unit])
        if (previousOverride) await writeFile(dropin, previousOverride, { mode: 0o644, flush: true })
        else await rm(dropin)
        await execute('systemctl', ['daemon-reload'])
      }
      if (stopped) await execute('systemctl', ['start', unit])
      recovered = true
      throw error
    } finally { if (recovered) await rm(transaction, { recursive: true, force: true }) }
  } finally { await unlock() }
}

async function main() {
  const args = process.argv.slice(2)
  const value = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
  const release = value('--release'), payload = value('--payload'), expectedSha256 = value('--updater-sha256')
  if (!release || !payload || !expectedSha256 || value('--environment') !== 'test') throw new Error('usage: install-updater.js --environment test --release VERSION --payload DIRECTORY --updater-sha256 SHA256 [--dry-run]')
  const result = await installUpdater({ release, payload, expectedSha256, dryRun: args.includes('--dry-run'), detailed: args.includes('--detailed') })
  process.stdout.write(JSON.stringify(result) + '\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) await main()
