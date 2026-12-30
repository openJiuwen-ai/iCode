// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SkillChoice, SkillSelectionModel, SkillSelectionPurpose } from '../shared/skill-file-contract.js'
export type { SkillChoice, SkillListingLimit, SkillSelectionModel, SkillSelectionPurpose } from '../shared/skill-file-contract.js'

function initialExclusion(path: string) {
  const parts = path.toLowerCase().split('/')
  const name = parts.pop()!
  if (parts.some(part => /^(?:test|tests|__tests__)$/.test(part))
    || /(?:\.(?:test|spec)\.[^.]+$|^test_.+\.py$|_test\.go$)/.test(name)) return 'test'
  if (parts.includes('logs') || name.endsWith('.log')) return 'log'
  if (parts.includes('data')) return 'data'
  if (/^(?:\.env(?:\..+)?|.+\.local\.json)$/.test(name) && !/^\.env\.(?:example|sample|template)$/.test(name)) return 'local-config'
}

export function skillChoiceReason(file: SkillChoice, purpose: SkillSelectionPurpose) {
  if (file.path === 'SKILL.md') return 'required'
  if (file.broken) return 'broken'
  if (file.external) return 'external'
  if (purpose.kind === 'copy') return
  if (purpose.previous === null) return initialExclusion(file.path) ?? (file.internalPath ? initialExclusion(file.internalPath) : undefined)
  if (!purpose.previous.files.some(previous => previous.path === file.path)) return 'not-in-previous'
}

export function initialSkillSelection(model: SkillSelectionModel) {
  return model.choices.filter(file => file.path === 'SKILL.md' || !skillChoiceReason(file, model.purpose)).map(file => file.path)
}

const below = (path: string, directory: string) => !directory || path.startsWith(directory + '/')

export function toggleSkillDirectory(model: SkillSelectionModel, paths: readonly string[], directory: string, checked: boolean) {
  if (checked && model.limits.some(limit => limit.path === directory || below(limit.path, directory))) {
    throw new Error('目录未列举完整，不能全选：' + directory)
  }
  const result = new Set(paths)
  for (const file of model.choices) {
    if (file.path === 'SKILL.md' || !below(file.path, directory)) continue
    if (!checked) result.delete(file.path)
    else if (!file.external && !file.broken) result.add(file.path)
  }
  return [...result]
}

export function describeSkillSelection(model: SkillSelectionModel, paths: readonly string[]) {
  const selected = new Set(paths), files = new Map(model.choices.map(file => [file.path, file]))
  if (selected.size !== paths.length || !selected.has('SKILL.md') || paths.some(path => !files.has(path))) {
    throw new Error('请选择清单中的文件并保留 SKILL.md，不可重复选择')
  }
  const directories = new Map<string, { count: number; selected: number; selectable: number }>()
  for (const choice of model.choices) {
    const { path } = choice
    for (let index = 0; index >= 0; index = path.indexOf('/', index + 1)) {
      const directory = path.slice(0, index)
      const value = directories.get(directory) ?? { count: 0, selected: 0, selectable: 0 }
      value.count++
      if (selected.has(path)) value.selected++
      if (!selected.has(path) && !choice.external && !choice.broken && path !== 'SKILL.md') value.selectable++
      directories.set(directory, value)
    }
  }
  const previous = model.purpose.kind === 'publish' ? model.purpose.previous : null
  return {
    count: selected.size,
    bytes: paths.reduce((size, path) => size + files.get(path)!.bytes, 0),
    blocked: paths.filter(path => files.get(path)!.broken),
    removed: previous ? previous.files.filter(file => !selected.has(file.path)).map(file => file.path) : [],
    references: model.references.filter(path => !selected.has(path) && !directories.has(path)).map(path => ({
      path, available: files.has(path), broken: files.get(path)?.broken === true,
    })),
    directories: [...directories].map(([path, value]) => ({
      path, checked: value.selected === value.count, indeterminate: value.selected > 0 && value.selected < value.count,
      canSelectAll: value.selectable > 0 && !model.limits.some(limit => limit.path === path || below(limit.path, path)),
    })),
  }
}

export type SkillTreeItem =
  | { kind: 'directory'; path: string; checked: boolean; indeterminate: boolean; canSelectAll: boolean; children: SkillTreeItem[] }
  | { kind: 'file'; path: string; checked: boolean; choice: SkillChoice; reason: ReturnType<typeof skillChoiceReason> }

export function skillSelectionTree(model: SkillSelectionModel, paths: readonly string[]): SkillTreeItem[] {
  const selected = new Set(paths), { directories } = describeSkillSelection(model, paths)
  const rows: SkillTreeItem[] = [], groups = new Map<string, SkillTreeItem[]>([['', rows]])
  function parent(path: string) {
    return groups.get(path.slice(0, Math.max(0, path.lastIndexOf('/'))))!
  }
  for (const directory of directories) {
    if (!directory.path) continue
    const children: SkillTreeItem[] = []
    parent(directory.path).push({ kind: 'directory', ...directory, children })
    groups.set(directory.path, children)
  }
  for (const choice of model.choices) {
    parent(choice.path).push({
      kind: 'file', path: choice.path, checked: selected.has(choice.path), choice, reason: skillChoiceReason(choice, model.purpose),
    })
  }
  return rows
}
