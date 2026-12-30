// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import fetchArtifact from 'make-fetch-happen'
import { readTarGzipTextFiles } from '../../../../framework/shared/archive/safe-tar.js'
import { parseAllDocuments } from 'yaml'
import { writeTextAtomic } from '../../../security/atomic-io.js'
import { forEachReleaseItem } from '../../src/bounded-work.js'
import { pnpmBundle, formatPnpmNotice } from '../pnpm-notices.js'

const source = 'https://github.com/pnpm/pnpm/tree/v11.19.0'
const globLock = 'isaacs/node-glob/e80cb38ae60d6cbff9e75f39032a994858994d35/package-lock.json'
const spdx = 'spdx/license-list-data/67703f3a37fea2bb626dd88c4ac8adb7f8113209/text'
const raw = 'https://raw.githubusercontent.com/'
const registry = 'https://registry.npmjs.org/'
const shared = (name: string) => readFile(join(import.meta.dirname, '../licenses', name + '.txt'), 'utf8')

async function download(url: string, integrity?: string) {
  const response = await fetchArtifact(url, { redirect: 'error', timeout: 60_000, retry: 1, integrity })
  if (!response.ok) throw new Error(`${url} returned ${response.status}`)
  return response.buffer()
}

async function upstream(path: string, digest?: string) {
  const integrity = digest && 'sha256-' + Buffer.from(digest, 'hex').toString('base64')
  return (await download(raw + path, integrity)).toString()
}

async function supplemental(name: string, license: string, author: string, readme: string) {
  const text = readme.match(/^(?:## License \(MIT\)|License \(MIT\)|\(The MIT License\))\r?\n[\s\S]+/m)
  if (license === 'MIT' && text) return text[0]
  if (license === 'ISC' && author) return shared('ISC')
  if (name === 'ansi-diff') return (await upstream(spdx + '/MIT.txt')).replace('Copyright (c) <year> <copyright holders>', '')
  if (name.startsWith('@pnpm/') && license === 'MIT') return upstream('pnpm/components/42ec0f7de39350f386760ea8d45ad2ae04c2d01c/LICENSE')
  if (name === '@sigstore/verify') return shared('sigstore-verify')
  if (name === '@yarnpkg/lockfile') return upstream('yarnpkg/yarn/v1.22.22/LICENSE')
  if (name.startsWith('@yarnpkg/') && license === 'BSD-2-Clause') return upstream('yarnpkg/berry/923f69827c77fe5cf4f6c28c0cab3c02a256abf0/LICENSE.md')
  if (name === 'spdx-exceptions') return [
    'SPDX exception identifiers from https://spdx.org/licenses/exceptions-index.html bundled as JavaScript data.',
    'https://creativecommons.org/licenses/by/3.0/',
    readme,
    await shared('CC-BY-3.0'),
  ].join('\n\n')
  if (name === 'spdx-license-ids') return 'https://spdx.org/licenses/\nhttps://creativecommons.org/publicdomain/zero/1.0/\n' + await shared('CC0-1.0')
  if (name === 'truncate-utf8-bytes') return upstream(spdx + '/WTFPL.txt')
  throw new Error(`No license text for ${name}`)
}

const licenseDifferences = new Map([
  ['@npmcli/redact@4.0.0', 'package.json ISC, LICENSE MIT'],
  ['@pnpm/config.nerf-dart@2.0.1', 'package.json MIT, LICENSE ISC'],
  ['semver-utils@1.1.4', 'package.json APACHEv2, LICENSE MIT OR Apache-2.0'],
])

function openpgpNotices(source: string) {
  const notices = new Set<string>()
  for (const [block] of source.matchAll(/^\/\*[\s\S]*?\*\/|^\/\/[^\n]*(?:\n\/\/[^\n]*)*/gm)) {
    if (!/Copyright|License|licensed/.test(block)) continue
    notices.add(block.replace(/(02110-1301  USA|USE OR OTHER DEALINGS IN THE SOFTWARE\.|fixed\/modified by Herbert Hanewinkel, www\.haneWIN\.de)\n\/\/[\s\S]*/, '$1'))
  }
  if (notices.size !== 17) throw new Error('Unexpected OpenPGP.js copyright and license declarations')
  return [...notices].join('\n\n')
}

async function materials(spec: string, integrity: string) {
  const [name, version] = spec.split(/@(?=[^@]+$)/)
  const archive = await download(`${registry}${name}/-/${name.split('/').at(-1)}-${version}.tgz`, integrity)
  if ('sha512-' + createHash('sha512').update(archive).digest('base64') !== integrity) throw new Error(`Integrity mismatch for ${spec}`)
  const notice = /(?:^|\/)(?:licen[cs]e(?:-mit)?|notice|copyrightnotice|copying)(?:\.(?:md|txt))?$/i
  const openpgpFile = 'package/dist/node/openpgp.mjs'
  const files = readTarGzipTextFiles(archive, path =>
    path === 'package/package.json' || /^package\/readme\.md$/i.test(path) || notice.test(path)
    || (name === 'openpgp' && path === openpgpFile), 128 * 1024 * 1024)
  const texts = new Set<string>()
  let readme = ''
  for (const [path, text] of files) {
    if (notice.test(path)) texts.add(text)
    if (/^package\/readme\.md$/i.test(path)) readme = text
  }
  const manifest = files.get('package/package.json')
  if (!manifest) throw new Error(`Missing manifest for ${spec}`)
  const pkg = JSON.parse(manifest)
  if (pkg.name !== name || pkg.version !== version) throw new Error(`Unexpected identity for ${spec}`)
  const license = pkg.license ?? pkg.licenses.map((item: { type: string }) => item.type).join(' OR ')
  if (!license) throw new Error(`Missing license for ${spec}`)
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name
  if (!texts.size) texts.add(await supplemental(name, license, author, readme))
  if (name === 'openpgp') {
    texts.add(await upstream(spdx + '/GPL-3.0-or-later.txt'))
    const openpgp = files.get(openpgpFile)
    if (!openpgp) throw new Error(`Missing ${openpgpFile} for ${spec}`)
    texts.add(openpgpNotices(openpgp))
  }
  const label = `${spec} (${licenseDifferences.get(spec) ?? license})${author ? ' — ' + author : ''}`
  return { label, text: [...texts].join('\n\n').replaceAll(/\r\n?/g, '\n').replaceAll(/[ \t]+$/gm, '').trim() }
}

const { header, version, license, bundle } = await pnpmBundle()
if (version !== '11.19.0') throw new Error('Review the pnpm source references and nested bundle versions before regenerating')
const marked = new Set<string>()
for (const [, scope, name, v] of bundle.toString().matchAll(/^\/\/ .*?\/links\/(@[\w-]*)\/([\w.-]+)\/([\w.-]+)\/[\da-f]{64}\/node_modules\//gm)) {
  marked.add(`${scope === '@' ? '' : scope + '/'}${name}@${v}`)
}
if (marked.size !== 454) throw new Error('Unexpected pnpm module inventory')
const locked = new Map<string, string>()
for (const doc of parseAllDocuments(await upstream('pnpm/pnpm/v11.19.0/pnpm-lock.yaml', '171f131661caac4bec41b35935c70ee36af3ca6fa7673d3febb45967164c6d1c'))) {
  if (doc.errors.length) throw doc.errors[0]
  const entries: Record<string, { resolution: { integrity: string } }> = doc.toJS().packages
  for (const [spec, pkg] of Object.entries(entries)) if (marked.has(spec)) locked.set(spec, pkg.resolution.integrity)
}
if (locked.size !== marked.size) throw new Error('Incomplete pnpm lock coverage')
const glob = JSON.parse(await upstream(globLock, '133977cced51921f8b0709b2c1c46ea03ea1760550bb0b8a3a656bc7297e9f5c'))
const nested = ['balanced-match', 'brace-expansion', 'lru-cache', 'minimatch', 'minipass', 'path-scurry'].map(name => {
  const pkg = glob.packages['node_modules/' + name]
  const spec = `${name}@${pkg.version}`
  locked.set(spec, pkg.integrity)
  return spec
})
const specs = [...locked.keys()].sort()
const notices = new Map<string, Awaited<ReturnType<typeof materials>>>()
await forEachReleaseItem(specs, async spec => { notices.set(spec, await materials(spec, locked.get(spec)!)) }, 8)
const groups = new Map<string, string[]>()
for (const spec of specs) {
  const { label, text } = notices.get(spec)!
  if (!text) throw new Error(`Empty license text for ${spec}`)
  groups.set(text, [...(groups.get(text) ?? []), label])
}
const sections = [
  `iCode Teams distributes pnpm's dist/pnpm.mjs. The pnpm bundle uses OpenPGP.js
(openpgp@6.3.1). The library and its use are covered by the GNU Lesser
General Public License version 3 or later. The LGPL and GPL texts appear
under openpgp below. The bundle also includes next-path under MPL-2.0.

Source and build materials
pnpm  ${source}
Build  ${source.replace('/tree/', '/blob/')}/pnpm11/pnpm/bundle.ts
Lock  ${source.replace('/tree/', '/blob/')}/pnpm-lock.yaml
OpenPGP.js  https://github.com/openpgpjs/openpgpjs/tree/2ac0048404b74a3595d503125b53f3b3d0486bec
next-path  https://github.com/sholladay/next-path/tree/ce2c1386836339bc473b76c9888947899ead8d56`,
  license.trim(),
  `Packages identified in pnpm.mjs, from ${registry}
The entries include these packages embedded in glob@13.0.6
${nested.join(', ')}
${raw}${globLock}`,
  ...[...groups].map(([text, labels]) => labels.join('\n') + '\n\n' + text),
]
await writeTextAtomic(join(import.meta.dirname, 'NOTICE'), formatPnpmNotice(header, sections.join('\n\n') + '\n'))
