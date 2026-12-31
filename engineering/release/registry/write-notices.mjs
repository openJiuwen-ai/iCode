// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deliveryPolicy } from '../../security/delivery-dependencies.ts'
import { createHash } from 'node:crypto'
import { globSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const [registry, runtime, version] = process.argv.slice(2)
const project = resolve(import.meta.dirname, '../../..')
const source = name => join(import.meta.dirname, 'licenses', name)
const components = []

function text(file) {
  const value = readFileSync(file, 'utf8')
  if (!value.trim()) throw new Error(`Empty registry notice source: ${file}`)
  return value
}

function terms(dir, id, license) {
  const names = readdirSync(dir, { recursive: true }).map(name => name.replaceAll('\\', '/'))
    .filter(name => !name.startsWith('node_modules/') && /(?:^|\/)(?:licen[cs]e|notice|copying)(?:[.-](?!js$)[^/]+)?$/i.test(name)).sort()
  const files = names.map(name => `${name}\n${text(join(dir, name))}`)
  switch (id) {
    case 'agent-base@6.0.2':
    case 'assert-plus@1.0.0':
    case 'clipanion@4.0.0-rc.4':
    case 'cookie-signature@1.0.7':
    case 'https-proxy-agent@5.0.1':
    case 'isarray@1.0.0':
    case 'typanion@3.14.0': {
      const readme = text(join(dir, id === 'cookie-signature@1.0.7' ? 'Readme.md' : 'README.md'))
      const section = readme.match(/^(?:## )?License\b[\s\S]+/m)?.[0]
      if (!section?.includes('Permission is hereby granted')) throw new Error(`Missing MIT text for ${id}`)
      return section
    }
    case 'browserify-zlib@0.1.4':
      return text(join(dir, 'src/index.js')).split(/\r?\n\r?\n/)[0]
    case 'truncate-utf8-bytes@1.0.2':
      return [text(join(dir, 'AUTHORS')), text(source('WTFPL.txt'))].join('\n')
    case 'is-gzip@1.0.0':
      return 'Copyright (c) Kevin Mårtensson <kevinmartensson@gmail.com> (github.com/kevva)\n' + text(source('MIT.txt'))
    case 'tr46@0.0.3':
      return 'Copyright (c) Sebastian Mayr\n' + text(source('MIT.txt'))
  }
  if (!names.some(name => /^(?:licen[cs]e|copying)/i.test(name))) throw new Error(`Missing ${license} text for ${id}`)
  return files.join('\n\n')
}

function verifyMatcher(base, lock) {
  const core = 'node_modules/@verdaccio/core'
  const alias = lock['node_modules/minimatch']
  const root = realpathSync(base)
  const dir = join(root, 'matcher')
  const fromCore = createRequire(join(root, core, 'build/auth-utils.js'))
  if (lock[core].version !== '8.4.3' || lock[core].dependencies.minimatch !== '11.0.10'
    || !alias?.link || alias.resolved !== 'matcher' || realpathSync(join(base, 'node_modules/minimatch')) !== dir
    || fromCore.resolve('minimatch') !== join(dir, 'index.cjs')
    || lock.matcher.name !== '@icode-teams/verdaccio-matcher' || lock.matcher.dependencies.picomatch !== '4.0.5'
    || createRequire(join(dir, 'index.cjs')).resolve('picomatch/posix') !== join(dir, 'node_modules/picomatch/posix.js')
    || lock['matcher/node_modules/picomatch'].version !== lock.matcher.dependencies.picomatch) {
    throw new Error('Invalid Verdaccio permission matcher installation')
  }
  for (const file of ['index.cjs', 'package.json']) {
    if (text(join(dir, file)) !== text(join(import.meta.dirname, 'matcher', file))) throw new Error(`Registry matcher source differs: ${file}`)
  }
}

function checkAuthentication(base, lock) {
  const expected = realpathSync(join(base, 'htpasswd'))
  const link = lock['node_modules/verdaccio-htpasswd']
  if (!link?.link || link.resolved !== 'htpasswd' || lock.htpasswd?.name !== 'verdaccio-htpasswd' || lock.htpasswd.license !== 'MIT') {
    throw new Error('Missing local registry authentication package')
  }
  const requireRegistry = createRequire(resolve(base, 'package.json'))
  const fromVerdaccio = createRequire(requireRegistry.resolve('verdaccio'))
  const fromAuth = createRequire(fromVerdaccio.resolve('@verdaccio/auth'))
  for (const consumer of [fromVerdaccio, fromAuth]) {
    if (dirname(consumer.resolve('verdaccio-htpasswd')) !== expected) throw new Error('Unexpected registry authentication implementation')
  }
  for (const name of ['LICENSE', 'NOTICE', 'package.json', 'htpasswd.js', 'index.js', 'index.mjs', 'utils.js']) {
    if (text(join(expected, name)) !== text(join(import.meta.dirname, 'htpasswd', name))) throw new Error('Registry authentication source or terms changed')
  }
}

function checkSources(dir) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (/^(?:unix-crypt-td-js|crypt3)(?:\.|$)/i.test(entry.name) ||
      entry.isFile() && /\.(?:[cm]?js|ts|map|json)$/i.test(entry.name) &&
      /unix-crypt-td-js|\bcrypt3\b/i.test(readFileSync(path, 'utf8'))) {
      throw new Error(`Unexpected legacy authentication code in ${path}`)
    }
  }
}

function packages(base, lock) {
  const hasMatcher = !!lock['node_modules/@verdaccio/core']
  if (hasMatcher) verifyMatcher(base, lock)
  const patterns = ['node_modules/**/package.json']
  if (hasMatcher) patterns.push('matcher/node_modules/**/package.json')
  const paths = globSync(patterns, { cwd: base })
    .map(path => path.replaceAll('\\', '/'))
    .filter(path => /^(?:matcher\/)?(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package.json$/.test(path)).sort()
  const links = Object.keys(lock).filter(path => lock[path].link)
  for (const dir of links) {
    const path = join(base, dir)
    const target = lock[dir].resolved
    if (!/^[a-z0-9_-]+$/.test(target) || isAbsolute(readlinkSync(path)) || realpathSync(path) !== join(realpathSync(base), target)) {
      throw new Error(`Invalid registry package link: ${dir}`)
    }
    if (!paths.includes(dir + '/package.json')) paths.push(dir + '/package.json')
  }
  if (!paths.length || paths.length !== Object.keys(lock).length - 1 - links.length) throw new Error('Incomplete registry package tree')
  return paths.map(path => {
    const { name, version, author, license } = JSON.parse(text(join(base, path)))
    const id = `${name}@${version}`
    const dir = dirname(path)
    if (!name || !version || !license) throw new Error(`Missing registry package declaration in ${path}`)
    const entry = lock[dir]?.link ? lock[lock[dir].resolved] : lock[dir]
    const matchesName = entry?.name ? name === entry.name : dir.endsWith('node_modules/' + name)
    if (!matchesName || entry?.version !== version || entry.license !== license) throw new Error(`Registry package differs from lock: ${id}`)
    components.push({ type: 'library', 'bom-ref': dir, name, version, licenses: [{ expression: license }] })
    if (dir === 'node_modules/minimatch') return `${id}   ${license}\nmatcher (local package permission adapter for @verdaccio/core)\nCopyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.\nSee LICENSE`
    const details = [`${id}   ${license}`, dir]
    if (author) details.push(`Author: ${typeof author === 'string' ? author : author.name}`)
    details.push(terms(join(base, dir), id, license))
    return details.join('\n')
  })
}

function write(name, content) {
  const file = join(registry, name)
  const pending = `${file}.${process.pid}.tmp`
  writeFileSync(pending, content, { flag: 'wx', flush: true })
  renameSync(pending, file)
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

const binary = join(runtime, 'bin/node')
const license = join(runtime, 'LICENSE')
if (readdirSync(runtime).sort().join() !== 'LICENSE,bin' || !lstatSync(join(runtime, 'bin')).isDirectory()
    || readdirSync(join(runtime, 'bin')).join() !== 'node' || !lstatSync(binary).isFile() || !lstatSync(license).isFile()) {
  throw new Error('Unexpected Node runtime contents')
}
const nodeHash = sha256(binary)
if (process.versions.node !== version || nodeHash !== sha256(process.execPath)) throw new Error('Node runtime version mismatch')
components.push({ type: 'application', name: 'node', version, hashes: [{ alg: 'SHA-256', content: nodeHash }] },
  { type: 'file', name: 'Node.js LICENSE', hashes: [{ alg: 'SHA-256', content: sha256(license) }] })
const plugins = readdirSync(join(registry, 'plugins')).sort().map(dir => {
  const { name, version, license } = JSON.parse(text(join(registry, 'plugins', dir, 'package.json')))
  if (name !== dir || !version || license !== 'Apache-2.0') throw new Error(`Invalid registry plugin declaration: ${dir}`)
  components.push({ type: 'library', name, version, licenses: [{ expression: license }] })
  return `${name}@${version}`
})
const lock = deliveryPolicy(project).checkRegistry(registry)
if (lock['node_modules/verdaccio']) {
  checkAuthentication(registry, lock)
  checkSources(join(registry, 'htpasswd'))
  checkSources(join(registry, 'matcher'))
  checkSources(join(registry, 'plugins'))
}
checkSources(join(registry, 'node_modules'))
const notices = [
  'iCode Teams registry plugins\nCopyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.\nApache License 2.0 (see LICENSE)',
  ...plugins,
  '1. Verdaccio and its installed dependencies\nThe license labels below reproduce package declarations. The accompanying upstream terms apply.',
  ...packages(registry, lock),
  `2. Node.js ${version} and its bundled libraries\n${text(license)}`,
]
write('LICENSE', text(join(project, 'LICENSE')))
write('NOTICE', notices.join('\n\n') + '\n')
write('sbom.cdx.json', JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', version: 1, components }) + '\n')
