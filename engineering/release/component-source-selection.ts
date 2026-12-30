// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'

const sourceSuffix = /\.(?:[cm]?[jt]sx?|py|sh|ps1|css)$/
export function isPublicationSource(path: string): boolean {
  return sourceSuffix.test(path) && !/(?:^|\/)(?:tests?|__tests__|fixtures?|docs?|examples?)(?:\/|$)/.test(path)
    && !/\.(?:test|spec)\.[^/]+$/.test(path)
}

export function sourceComponentSelection(paths: string[], components: Record<string, { sourceRoots: string[] }>) {
  for (const [id, component] of Object.entries(components)) {
    if (!Array.isArray(component.sourceRoots) || component.sourceRoots.some(root => typeof root !== 'string' || !root
      || root.startsWith('/') || root.includes('\\') || root.split('/').some(part => part === '..' || part === '.') || /\s/.test(root))) throw new Error(`invalid source ownership: ${id}`)
  }
  const selected = new Set<string>(), unownedSources: string[] = [], ambiguousSources: string[] = []
  for (const path of paths.filter(isPublicationSource)) {
    const matches = Object.entries(components).flatMap(([id, component]) => component.sourceRoots
      .filter(root => path === root || root.endsWith('/') && path.startsWith(root)).map(root => ({ id, length: root.length })))
    const longest = Math.max(0, ...matches.map(match => match.length))
    const owners = [...new Set(matches.filter(match => match.length === longest).map(match => match.id))]
    if (owners.length === 1) selected.add(owners[0]!)
    else (owners.length ? ambiguousSources : unownedSources).push(path)
  }
  return { components: [...selected].sort(), unownedSources, ambiguousSources }
}

export function fixedTestSourceSelection(sourceCommit: string, mainCommit?: string,
  git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim()) {
  mainCommit ??= git(['rev-parse', 'refs/remotes/origin/main'])
  if (![sourceCommit, mainCommit].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error('fixed TEST source and main commits required')
  const baseCommit = git(['merge-base', mainCommit, sourceCommit])
  if (!/^[a-f0-9]{40}$/.test(baseCommit)) throw new Error('TEST merge base is invalid')
  const paths = git(['diff', '--name-only', '--no-renames', '-z', baseCommit, sourceCommit, '--']).split('\0').filter(Boolean)
  const inventory = JSON.parse(git(['show', `${sourceCommit}:engineering/release/release-components.json`]))
  return { mainCommit, baseCommit, ...sourceComponentSelection(paths, inventory.components) }
}
