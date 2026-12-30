// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { globSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const [registry, runtime] = process.argv.slice(2)
const project = resolve(import.meta.dirname, '../../..')
const source = name => join(import.meta.dirname, 'licenses', name)
const shared = name => join(project, 'engineering/release/build/licenses', name)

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
    case 'unix-crypt-td-js@1.1.4': {
      const section = text(join(dir, 'README.markdown')).match(/^BSD License:[\s\S]+/m)?.[0]
      if (!section?.includes('Caldera International')) throw new Error(`Missing Caldera notice for ${id}`)
      return section
    }
    case 'truncate-utf8-bytes@1.0.2':
      return [text(join(dir, 'AUTHORS')), text(source('WTFPL.txt'))].join('\n')
    case 'is-gzip@1.0.0':
      return 'Copyright (c) Kevin Mårtensson <kevinmartensson@gmail.com> (github.com/kevva)\n' + text(source('MIT.txt'))
    case 'tr46@0.0.3':
      return 'Copyright (c) Sebastian Mayr\n' + text(source('MIT.txt'))
    case 'eastasianwidth@0.2.0':
      return 'Copyright komagata\nCopyright (c) 2011 takenspc\n' + text(source('MIT.txt'))
    case 'imurmurhash@0.1.4':
      return 'Copyright (c) 2013 Gary Court, Jens Taylor\n' + text(source('MIT.txt'))
    case 'err-code@2.0.3':
      return text(source('MIT.txt'))
    case '@npmcli/agent@3.0.0':
      return text(shared('ISC.txt'))
    case '@npmcli/redact@3.2.2':
      files.push('The package declares ISC and ships a MIT license file.', text(shared('ISC.txt')))
      break
    case '@pkgjs/parseargs@0.11.0':
      files.push('The package declares MIT and ships an Apache-2.0 license file.', text(join(dir, 'internal/primordials.js')).split('*/')[0].slice(2))
      break
    case '@sigstore/verify@2.1.1':
      return 'Copyright 2023 The Sigstore Authors.\n' + text(join(project, 'LICENSE'))
    case 'spdx-exceptions@2.5.0':
      return ['https://spdx.org', 'https://creativecommons.org/licenses/by/3.0/', text(source('spdx-exceptions.txt')), text(shared('CC-BY-3.0.txt'))].join('\n')
    case 'spdx-license-ids@3.0.23':
      return 'https://creativecommons.org/publicdomain/zero/1.0/\n' + text(shared('CC0-1.0.txt'))
  }
  if (!names.some(name => /^(?:licen[cs]e|copying)/i.test(name))) throw new Error(`Missing ${license} text for ${id}`)
  return files.join('\n\n')
}

function packages(base, lock) {
  const paths = globSync('node_modules/**/package.json', { cwd: base })
    .map(path => path.replaceAll('\\', '/'))
    .filter(path => /^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package.json$/.test(path)).sort()
  if (!paths.length || lock && paths.length !== Object.keys(lock).length - 1) throw new Error('Incomplete registry package tree')
  return paths.map(path => {
    const { name, version, author, license, licenses } = JSON.parse(text(join(base, path)))
    const id = `${name}@${version}`
    const dir = dirname(path)
    const declared = id === 'qrcode-terminal@0.12.0' && licenses?.[0]?.type === 'Apache 2.0' ? 'Apache-2.0' : license
    if (!name || !version || !declared) throw new Error(`Missing registry package declaration in ${path}`)
    if (lock && (!dir.endsWith('node_modules/' + name) || lock[dir]?.version !== version || lock[dir].license !== declared)) throw new Error(`Registry package differs from lock: ${id}`)
    const details = [`${id}   ${declared}`, dir]
    if (author) details.push(`Author: ${typeof author === 'string' ? author : author.name}`)
    details.push(terms(join(base, dir), id, declared))
    return details.join('\n')
  })
}

function write(name, content) {
  const file = join(registry, name)
  const pending = `${file}.${process.pid}.tmp`
  writeFileSync(pending, content, { flag: 'wx', flush: true })
  renameSync(pending, file)
}

const header = text(join(runtime, 'include/node/node_version.h'))
const version = ['MAJOR', 'MINOR', 'PATCH'].map(part => {
  const value = header.match(new RegExp(`^#define NODE_${part}_VERSION (\\d+)$`, 'm'))
  if (!value) throw new Error('Invalid Node version header')
  return value[1]
}).join('.')
const notices = [
  'iCode Teams registry plugins\nCopyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.\nApache License 2.0 (see LICENSE)',
  '1. Verdaccio and its installed dependencies\nThe license labels below reproduce package declarations. The accompanying upstream terms apply, including the advertising clause for unix-crypt-td-js.',
  ...packages(registry, JSON.parse(text(join(registry, 'package-lock.json'))).packages),
  `2. Node.js ${version} and its bundled libraries\n${text(join(runtime, 'LICENSE'))}`,
  '3. Package managers shipped under the Node.js lib directory and their dependencies',
  ...packages(join(runtime, 'lib')),
]
write('LICENSE', text(join(project, 'LICENSE')))
write('NOTICE', notices.join('\n\n') + '\n')
