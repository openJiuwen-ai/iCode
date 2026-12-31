#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { discoverCatalogHead } from './registry/plugins/verdaccio-teams-publish-guard/catalog-discovery.cjs'
import { catalogArchiveReader } from './registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import { checkedCatalogCommit, readCatalogProjection, readComponentHistoryPage } from './registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'

const packageName = '@icode-teams/component-control-cli'
const sha256 = value => createHash('sha256').update(value).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const packagePath = (prefix, name) => join(prefix, 'node_modules', ...name.split('/'))

function usage() {
  return 'usage: install-control-cli.mjs --registry <url> [--version <exact-version>] [--prefix <directory>]'
}

function versionParts(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/.exec(version)
  if (!match || match[4]?.split('.').some(part => /^0\d+$/.test(part))) throw new Error('version must be an exact semantic version')
  return { core: match.slice(1, 4).map(BigInt), pre: match[4]?.split('.') }
}

export function compareVersions(left, right) {
  const a = versionParts(left), b = versionParts(right), compare = (x, y) => x < y ? -1 : x > y ? 1 : 0
  for (let i = 0; i < 3; i++) { const difference = compare(a.core[i], b.core[i]); if (difference) return difference }
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
    const difference = nx && ny ? compare(BigInt(x), BigInt(y)) : nx !== ny ? nx ? -1 : 1 : compare(x, y)
    if (difference) return difference
  }
  return 0
}

function checkedRegistry(value) {
  if (!value) throw new Error('--registry is required (use private configuration)')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('--registry must be an HTTP(S) URL without credentials, query, or fragment')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function parseArgs(args) {
  let version, registry
  let prefix = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'icode-teams-control-cli')
  const seen = new Set()
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--help') return { help: true }
    if (!['--version', '--registry', '--prefix'].includes(argument)) throw new Error(`unknown argument: ${argument}`)
    if (seen.has(argument)) throw new Error(`duplicate argument: ${argument}`)
    seen.add(argument)
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value`)
    if (argument === '--version') { versionParts(value); version = value }
    else if (argument === '--registry') registry = value
    else prefix = resolve(value)
  }
  return { help: false, ...(version ? { version } : {}), registry: checkedRegistry(registry), prefix }
}

function npm(options, args) {
  try {
    const windowsEntry = platform() === 'win32' ? join(dirname(execFileSync('where.exe', ['npm.cmd'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]), 'node_modules', 'npm', 'bin', 'npm-cli.js') : undefined
    return execFileSync(windowsEntry ? process.execPath : 'npm', [...(windowsEntry ? [windowsEntry] : []), ...args, '--registry', options.registry,
      `--@icode-teams:registry=${options.registry}`, '--cache', options.cache,
      '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0', '--fetch-timeout=20000'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
  } catch (error) {
    throw new Error(`npm ${args[0]} failed (${error.code ?? `exit ${error.status}`}); check npm availability, private registry access and authentication`)
  }
}

function installPackage(options, prefix, name, version) {
  npm(options, ['install', '--prefix', realpathSync(prefix), '--save=true', '--save-exact', '--package-lock=true', '--bin-links=true', `${name}@${version}`])
}

function loadCatalogArchive(options, scratch, id, reference, kind) {
  const version = kind === 'record' ? '1.0.0' : `0.0.0-c${id}`
  const filename = kind === 'record' ? 'records.json' : 'catalog.json'
    if (reference?.registry !== options.registry || reference.name !== `@icode-teams/installation-catalog-${kind}-${id}`
      || reference.version !== version || reference.releaseFormat !== 2 || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(reference.integrity)) throw new Error('catalog archive reference identity mismatch')
    const tarball = new URL(reference.tarball), registry = new URL(options.registry)
    if (tarball.origin !== registry.origin || !tarball.pathname.startsWith(registry.pathname) || tarball.username || tarball.password || tarball.search || tarball.hash) throw new Error('catalog archive must belong to the configured registry')
    installPackage(options, scratch, reference.name, reference.version)
    const directory = packagePath(scratch, reference.name), manifest = json(join(directory, 'package.json'))
    const lock = json(join(scratch, 'package-lock.json')).packages?.[`node_modules/${reference.name}`]
    const expected = { kind: 'installation', componentId: `catalog-${kind}-${id}`, version, platform: 'universal', filename }
    const file = join(directory, 'payload', filename)
    if (manifest.name !== reference.name || manifest.version !== reference.version || lock?.integrity !== reference.integrity || lock.resolved !== reference.tarball
      || manifest.teamsArtifact?.schemaVersion !== 1 || manifest.teamsArtifact.releaseFormat !== 2 || !isDeepStrictEqual(manifest.teamsArtifact.metadata, expected)
      || manifest.teamsArtifact.files?.length !== 1 || manifest.teamsArtifact.files[0].path !== filename || manifest.teamsArtifact.files[0].sha256 !== id || !lstatSync(file).isFile()) throw new Error('catalog archive package identity or inventory mismatch')
    return readFileSync(file)
}

async function committedCatalog(options, scratch) {
  const head = await discoverCatalogHead(options.registry)
  if (!head) throw new Error('registry has no committed batches-v1 publication catalog')
  const commit = checkedCatalogCommit(head, loadCatalogArchive(options, scratch, head.id, head.reference, 'commit'))
  const current = Object.fromEntries(Object.entries(commit.current).filter(([, path]) => path[0] === 'releases' && path[1] === 'control-cli'))
  const load = catalogArchiveReader(async (id, reference) => loadCatalogArchive(options, scratch, id, reference, 'record'))
  const catalog = await readCatalogProjection({ ...commit, current }, head.id, load,
    options.version ? [['releases', 'control-cli', options.version]] : [])
  const latest = Object.values(catalog.releases['control-cli'] ?? {}).sort((a, b) => compareVersions(b.version, a.version))[0]
  if (!options.version && latest && catalog.withdrawn?.some(item => item.componentId === 'control-cli' && item.version === latest.version)) {
    let before, facts = 0, bytes = 0
    do {
      const page = await readComponentHistoryPage(commit, head.id, 'control-cli', load, { limit: 100, before })
      bytes += Buffer.byteLength(JSON.stringify(page.catalog)); facts += Object.keys(page.catalog.releases['control-cli'] ?? {}).length
      if (bytes > 512 * 1024 * 1024 || facts > 100_000) throw new Error('selected CLI history exceeds read budget')
      Object.assign(catalog.releases['control-cli'] ??= {}, page.catalog.releases['control-cli'])
      for (const withdrawal of page.catalog.withdrawn ?? []) {
        if (!(catalog.withdrawn ??= []).some(item => isDeepStrictEqual(item, withdrawal))) catalog.withdrawn.push(withdrawal)
      }
      before = page.nextBefore
    } while (before)
  }
  return catalog
}

function selectRelease(catalog, options) {
  const releases = Object.values(catalog.releases['control-cli'] ?? {})
  const eligible = releases.filter(release => !(catalog.withdrawn ?? []).some(item => item.componentId === 'control-cli' && item.version === release.version))
  for (const release of eligible) versionParts(release.version)
  const release = options.version ? eligible.find(item => item.version === options.version) : eligible.sort((a, b) => compareVersions(b.version, a.version))[0]
  if (!release) throw new Error('no eligible committed Control CLI release matches the request')
  const ref = release.npmArtifact
  if (release.componentId !== 'control-cli' || release.hostApi !== 'operator-cli-v1' || release.artifact !== 'icode-teams-control.js'
    || !/^[a-f0-9]{64}$/.test(release.sha256) || !Number.isSafeInteger(release.size) || release.size < 1
    || ref?.name !== packageName || ref.version !== release.version || ref.registry !== options.registry || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(ref.integrity)) throw new Error('committed Control CLI release identity is invalid')
  const tarball = new URL(ref.tarball), registry = new URL(options.registry)
  if (tarball.origin !== registry.origin || !tarball.pathname.startsWith(registry.pathname) || tarball.username || tarball.password || tarball.search || tarball.hash) throw new Error('committed CLI artifact must belong to the configured registry')
  return release
}

export function executablePath(prefix) {
  return join(prefix, 'node_modules', '.bin', platform() === 'win32' ? 'icode-teams-control.cmd' : 'icode-teams-control')
}

function verifyInstalled(prefix, release) {
  const directory = packagePath(prefix, packageName), manifest = json(join(directory, 'package.json'))
  const lock = json(join(prefix, 'package-lock.json')).packages?.[`node_modules/${packageName}`]
  if (manifest.name !== packageName || manifest.version !== release.version || manifest.bin?.['icode-teams-control'] !== 'payload/icode-teams-control.js'
    || lock?.integrity !== release.npmArtifact.integrity || lock.resolved !== release.npmArtifact.tarball) throw new Error('installed CLI package identity or integrity differs from the committed release')
  const payload = join(directory, 'payload'), bytes = readFileSync(join(payload, release.artifact))
  const { npmArtifact: _, ...description } = release
  if (sha256(bytes) !== release.sha256 || bytes.length !== release.size || !isDeepStrictEqual(json(join(payload, 'release.json')), description)) throw new Error('installed CLI payload differs from the committed release')
  const executable = executablePath(prefix)
  if (!statSync(executable).isFile() || platform() !== 'win32' && realpathSync(executable) !== realpathSync(join(payload, release.artifact))) throw new Error('installed CLI executable is invalid')
  return executable
}

export async function install(options) {
  const scratch = mkdtempSync(join(tmpdir(), 'teams-control-cli-catalog-'))
  options = { ...options, cache: join(scratch, 'cache') }
  try {
    const catalog = await committedCatalog(options, scratch), release = selectRelease(catalog, options)
    const parent = join(options.prefix, sha256(options.registry)), destination = join(parent, release.version)
    let present = false
    try { lstatSync(destination); present = true } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!present) {
      mkdirSync(parent, { recursive: true })
      const staging = mkdtempSync(join(parent, '.install-'))
      try {
        installPackage(options, staging, packageName, release.version)
        verifyInstalled(staging, release)
        renameSync(staging, destination)
      } finally { rmSync(staging, { recursive: true, force: true }) }
    }
    return { package: packageName, version: release.version, executable: verifyInstalled(destination, release), reused: present, catalogRevision: catalog.revision }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) console.log(usage())
    else console.log(JSON.stringify(await install(options)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
