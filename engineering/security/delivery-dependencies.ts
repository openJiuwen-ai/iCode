// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

export interface PackageLockEntry {
  readonly name?: string
  readonly version?: string
  readonly resolved?: string
  readonly integrity?: string
  readonly dev?: boolean
  readonly optional?: boolean
  readonly license?: string
  readonly dependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
  readonly bin?: string | Record<string, string>
  readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>
  readonly peerDependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly link?: boolean
}

type Packages = Record<string, PackageLockEntry>
type Roots = string[] | 'node'

const tools = new Set([
  '@eslint/js', 'eslint', 'typescript-eslint', 'eslint-plugin-react-hooks', 'c8',
  'dependency-cruiser', 'playwright', 'tsx',
])

export function resolveDependencyPath(packages: Packages, ownerPath: string, depName: string) {
  let cursor = ownerPath
  while (true) {
    const candidate = cursor ? `${cursor}/node_modules/${depName}` : `node_modules/${depName}`
    if (Object.hasOwn(packages, candidate)) return candidate
    if (!cursor) return undefined
    const parentIdx = cursor.lastIndexOf('/node_modules/')
    cursor = parentIdx === -1 ? '' : cursor.slice(0, parentIdx)
  }
}

function packageName(path: string, entry: PackageLockEntry) {
  return entry.name ?? path.split('node_modules/').at(-1)!
}

function reachable(packages: Packages, roots: string[]) {
  const paths = new Set(roots)
  for (const path of paths) {
    const entry = packages[path]
    if (!entry) throw new Error(`Missing installed package at ${path}`)
    if (entry.link) {
      if (!entry.resolved || !packages[entry.resolved]) throw new Error(`Missing workspace target for ${path}`)
      paths.add(entry.resolved)
      continue
    }
    const deps = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies }
    for (const [name, meta] of Object.entries(entry.peerDependenciesMeta ?? {})) {
      if (meta.optional) deps[name] = '*'
    }
    for (const name of Object.keys(deps)) {
      const dep = resolveDependencyPath(packages, path, name)
      if (dep && !tools.has(packageName(dep, packages[dep]))) paths.add(dep)
    }
  }
  return paths
}

function json(file: string) {
  if (!lstatSync(file).isFile()) throw new Error(`Expected regular package metadata at ${file}`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function deliveryPolicy(root: string) {
  const { packages }: { packages: Packages } = json(join(root, 'package-lock.json'))
  if (!packages?.['']) throw new Error(`Missing package-lock.json root in ${root}`)
  const modules = join(root, 'node_modules')
  const linkedModules = lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(modules) : undefined
  const paths = Object.keys(packages)
  const runtime = reachable(packages, paths.filter(path => !path.includes('node_modules/')))
  const development = reachable(packages, paths.filter(path => tools.has(packageName(path, packages[path]))))
  const toolNames = new Set([...development].map(path => packageName(path, packages[path])))

  function check(pkg: PackageLockEntry, path: string, reachableAtDestination: boolean) {
    if (!pkg.name || !pkg.version) throw new Error(`Invalid delivery package at ${path}`)
    if (tools.has(pkg.name) || toolNames.has(pkg.name) && !reachableAtDestination) {
      throw new Error(`Development dependency in delivery: ${pkg.name}@${pkg.version} (${path})`)
    }
  }

  function checkSource(dir: string, pkg: PackageLockEntry, workspace?: string) {
    const linkedPath = linkedModules && relative(linkedModules, dir).replaceAll('\\', '/')
    const path = linkedPath && !isAbsolute(linkedPath) && linkedPath !== '..' && !linkedPath.startsWith('../')
      ? 'node_modules/' + linkedPath
      : relative(root, dir).replaceAll('\\', '/')
    const locked = packages[path]
    if (locked && (packageName(path, locked) !== pkg.name || locked.version !== pkg.version)) {
      throw new Error(`Delivery package differs from lock: ${pkg.name}@${pkg.version} (${path})`)
    }
    const bundled = !!(workspace && packages[workspace]?.bin && pkg.name && packages[workspace].devDependencies?.[pkg.name]
      && resolveDependencyPath(packages, workspace, pkg.name) === path)
    check(pkg, path, runtime.has(path) || bundled)
  }

  function checkRegistry(base: string) {
    const { packages }: { packages: Packages } = json(join(base, 'package-lock.json'))
    if (!packages?.['']) throw new Error('Missing registry package-lock.json root')
    checkInstalled(base, [''], packages)
    return packages
  }

  function checkInstalled(base: string, roots: Roots = [''], lock?: Packages) {
    const installed: Packages = Object.create(null)
    const pending = [base]
    while (pending.length) {
      const dir = pending.pop()!
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === '.bin') continue
        const child = join(dir, entry.name)
        pending.push(child)
        const path = relative(base, child).replaceAll('\\', '/')
        if (!/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^@.][^/]*$/.test(path)) continue
        installed[path] = json(join(child, 'package.json'))
      }
    }
    if (roots !== 'node' && roots.includes('')) installed[''] = lock ? lock[''] : json(join(base, 'package.json'))
    checkTree(installed, roots, lock)
  }

  function checkTree(installed: Packages, roots: Roots, lock?: Packages) {
    if (roots === 'node') roots = ['node_modules/npm', 'node_modules/corepack'].filter(path => installed[path])
    const graph = lock ?? installed
    const live = reachable(graph, roots)
    for (const [path, pkg] of Object.entries(installed)) {
      if (!path) continue
      check(pkg, path, live.has(path))
      if (lock && (!live.has(path) || !lock[path] || packageName(path, lock[path]) !== pkg.name || lock[path].version !== pkg.version)) {
        throw new Error(`Unreachable or mismatched installed package: ${pkg.name}@${pkg.version} (${path})`)
      }
    }
  }

  function checkManifests(manifests: ReadonlyMap<string, string>, nodeRuntime = false) {
    const trees = new Map<string, Packages>()
    for (const [path, text] of manifests) {
      const parts = path.split('/')
      const first = parts.indexOf('node_modules')
      if (first < 0 || !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package.json$/.test(path)) continue
      const prefix = parts.slice(0, first).join('/')
      const installed = trees.get(prefix) ?? Object.create(null)
      installed[parts.slice(first, -1).join('/')] = JSON.parse(text)
      trees.set(prefix, installed)
    }
    for (const [prefix, installed] of trees) {
      const manifest = manifests.get(prefix ? prefix + '/package.json' : 'package.json')
      if (manifest) installed[''] = JSON.parse(manifest)
      checkTree(installed, nodeRuntime ? 'node' : manifest ? [''] : [])
    }
  }

  function checkArtifact(files: Record<string, string>) {
    const manifests = new Map<string, string>()
    for (const [path, value] of Object.entries(files)) {
      if (path === 'package.json' || path.endsWith('/package.json')) {
        manifests.set(path, Buffer.from(value, 'base64').toString('utf8'))
      }
    }
    checkManifests(manifests)
  }

  return { checkSource, checkInstalled, checkRegistry, checkManifests, checkArtifact }
}
