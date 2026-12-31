// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Metafile } from 'esbuild'
import { writeTextAtomic } from '../../security/atomic-io.js'

const root = resolve(import.meta.dirname, '../../..')
const licenseText = (file: string) => readFile(join(import.meta.dirname, 'licenses', file), 'utf8')

export async function goRuntimeNotice(): Promise<string> {
  return 'Go 1.27.1 runtime and standard library (BSD-3-Clause)\n\n' + await licenseText('Go.txt')
}

async function upstreamTerms(dir: string, id: string): Promise<string> {
  switch (id) {
    case '@ant-design/icons-svg@4.6.0':
      return licenseText('ant-design-icons-svg.txt')
    case '@npmcli/agent@4.0.2':
      return licenseText('ISC.txt')
    case '@sigstore/verify@3.1.1':
      return licenseText('sigstore-verify.txt')
    case 'spdx-exceptions@2.5.0':
      return [
        'SPDX exception identifiers, bundled as JavaScript from the upstream JSON lists.',
        'https://spdx.org/licenses/exceptions-index.html',
        'https://creativecommons.org/licenses/by/3.0/',
        await readFile(join(dir, 'README.md'), 'utf8'),
        await licenseText('CC-BY-3.0.txt'),
      ].join('\n')
    case 'spdx-license-ids@3.0.23':
      return 'https://spdx.org/licenses/\nhttps://creativecommons.org/publicdomain/zero/1.0/\n' + await licenseText('CC0-1.0.txt')
    case 'pgpass@1.0.5':
    case 'pg-types@2.2.0':
    case 'is-mobile@5.0.0': {
      const readme = await readFile(join(dir, 'README.md'), 'utf8')
      const terms = readme.split(/^## license\s*$/im)[1]
      if (terms?.includes('Copyright') && terms.includes('Permission is hereby granted')) return terms
    }
  }
  throw new Error(`Missing license text for ${id}`)
}

export function bundleInputs(metafiles: Pick<Metafile, 'outputs'>[], workingDir: string) {
  const packages = new Map<string, Set<string>>()
  let icons = false
  for (const metafile of metafiles) {
    for (const output of Object.values(metafile.outputs)) {
      for (const [file, input] of Object.entries(output.inputs)) {
        if (!input.bytesInOutput) continue
        const path = resolve(workingDir, file).replaceAll('\\', '/')
        if (path.endsWith('/framework/client/ui/src/contracts/ui-icons.ts')) icons = true
        const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(path)
        if (!match) continue
        const files = packages.get(match[1]!) ?? new Set<string>()
        files.add(match[2]!)
        packages.set(match[1]!, files)
      }
    }
  }
  return { packages, icons }
}

export async function bundleNotices(metafiles: Pick<Metafile, 'outputs'>[], workingDir: string, bundledPackages: readonly string[] = []): Promise<string> {
  const { packages, icons } = bundleInputs(metafiles, workingDir)
  for (const dir of bundledPackages) if (!packages.has(dir)) packages.set(dir, new Set())
  const notices: string[] = []
  if (icons) {
    const notice = await readFile(join(root, 'NOTICE'), 'utf8')
    notices.push(notice.split('\nPart 2.')[0]!.trimEnd())
  }
  const groups = new Map<string, Set<string>>()
  const directories = new Set([...bundledPackages, ...[...packages.keys()].sort()])
  for (const dir of directories) {
    const files = packages.get(dir)!
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    const id = `${pkg.name}@${pkg.version}`
    if (!pkg.name || !pkg.version || typeof pkg.license !== 'string' || !pkg.license) throw new Error(`Invalid license metadata for ${dir}`)
    const names = (await readdir(dir)).filter(file => /^(?:licen[cs]e|notice|thirdpartynoticetext)(?:\.(?:txt|md))?$/i.test(file)).sort()
    const texts: string[] = []
    if (!names.some(file => /^licen[cs]e/i.test(file))) texts.push(await upstreamTerms(dir, id))
    for (const name of names) texts.push(await readFile(join(dir, name), 'utf8'))
    if (pkg.name === 'glob' && [...files].some(file => file.endsWith('/index.min.js'))) {
      texts.push(await licenseText(`glob-${pkg.version}.txt`))
    }
    if (pkg.name === 'css-tree' && files.has('dist/data.js')) {
      texts.push(`mdn-data@${pkg.dependencies['mdn-data']} (CC0-1.0) — Mozilla Developer Network\n\n` + await licenseText('CC0-1.0.txt'))
    }
    if (texts.some(text => !text.trim())) throw new Error(`Empty license text for ${id}`)
    const terms = [...new Set(texts.map(text => text.trim()))].join('\n\n')
    const labels = groups.get(terms) ?? new Set<string>()
    const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name
    const license = id === '@npmcli/redact@4.0.0' ? `package.json ${pkg.license}, LICENSE MIT` : pkg.license
    labels.add(`${id} (${license})${author ? ' — ' + author : ''}`)
    groups.set(terms, labels)
  }
  for (const [text, labels] of groups) notices.push([...labels].sort().join('\n') + '\n\n' + text)
  return notices.join('\n\n')
}

export async function javascriptWithNotices(source: string, metafile: Pick<Metafile, 'outputs'>, workingDir: string, extra: string[] = []): Promise<string> {
  const notice = await bundleNotices([metafile], workingDir)
  const sections = ['iCode Teams — Apache-2.0', await readFile(join(root, 'LICENSE'), 'utf8'), notice, ...extra]
  const lines = sections.filter(Boolean).join('\n\n').split(/\r\n|[\r\n\u2028\u2029]/)
  return source + '\n' + lines.map(line => '//! ' + line).join('\n') + '\n'
}

export async function writeJavascriptNotices(metafile: Metafile, extras: Record<string, string[]> = {}): Promise<void> {
  for (const file of Object.keys(extras)) {
    if (!file.endsWith('.js') || !Object.hasOwn(metafile.outputs, file)) throw new Error(`Missing notice target: ${file}`)
  }
  for (const [file, output] of Object.entries(metafile.outputs)) {
    if (!file.endsWith('.js')) continue
    const source = await readFile(file, 'utf8')
    const contents = await javascriptWithNotices(source, { outputs: { [file]: output } }, process.cwd(), extras[file])
    await writeTextAtomic(file, contents)
  }
}

export async function writePackageLicenses(dir: string, metafiles: Metafile[], bundledPackages: readonly string[] = []): Promise<void> {
  const notice = await bundleNotices(metafiles, process.cwd(), bundledPackages)
  await writeTextAtomic(join(dir, 'LICENSE'), await readFile(join(root, 'LICENSE'), 'utf8'))
  await writeTextAtomic(join(dir, 'NOTICE'), notice)
}
