// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DiscoveryAddition, DiscoveryChanges, DiscoverySettings, LocationResult, SkillHit, SkillLocation } from '../../shared/skill-discovery.js'

const kindOrder = { shared: 0, agent: 1, project: 2, custom: 3 }
const byName = new Intl.Collator('zh-CN', { numeric: true })
export const orderLocations = (a: SkillLocation, b: SkillLocation) => kindOrder[a.kind] - kindOrder[b.kind] || byName.compare(a.name, b.name) || byName.compare(a.path, b.path) || a.id.localeCompare(b.id)
export const matches = (search: string, ...values: string[]) => values.some(value => value.toLowerCase().includes(search.trim().toLowerCase()))
export const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
export const firstResourceTab = (resourceCount: number) => resourceCount === 0 ? 'discovery' : 'added'
export const initialLimit = (single: boolean, count: number) => single ? 20 : count === 6 ? 6 : 5
export type LocationDraft = { rows: SkillLocation[]; selected: Set<string> }
export function displayLocations(rows: SkillLocation[]) {
  const paths = rows.filter(row => row.kind === 'custom' && !row.alias).map(row => row.path.replaceAll('\\', '/').toLowerCase())
  return rows.map(row => {
    if (row.kind !== 'custom') return row
    if (row.alias) return { ...row, name: row.alias }
    const parts = row.path.split(/[\\/]/).filter(Boolean)
    let depth = /^skills?$/i.test(row.name) ? 2 : 1
    while (depth < parts.length && paths.filter(path => path.endsWith('/' + parts.slice(-depth).join('/').toLowerCase())).length > 1) depth++
    return { ...row, name: parts.slice(-depth).join(' / ') }
  })
}
export function draftFrom(settings: DiscoverySettings): LocationDraft {
  return { rows: [...settings.locations].sort(orderLocations), selected: new Set(settings.selected) }
}
export function draftChanges(draft: LocationDraft, settings: DiscoverySettings): DiscoveryChanges {
  const custom = draft.rows.filter(row => row.kind === 'custom')
  const aliases = Object.fromEntries(custom.flatMap(row => row.alias?.trim() ? [[row.id, row.alias.trim()]] : []))
  return { revision: settings.revision, priorSelected: settings.selected, selected: [...draft.selected].sort(), custom: custom.map(row => row.path).sort(), aliases }
}
export function groupSelection(rows: SkillLocation[], draft: LocationDraft) {
  const count = rows.filter(row => draft.selected.has(row.id)).length
  const available = rows.filter(row => !row.problem && !draft.selected.has(row.id))
  return {
    count, clear: !available.length, disabled: !available.length && !count,
    toggle() {
      const selected = new Set(draft.selected)
      if (available.length) for (const row of available) selected.add(row.id)
      else for (const row of rows) selected.delete(row.id)
      return { ...draft, selected }
    },
  }
}
export function joinCustom(draft: LocationDraft, row: SkillLocation) {
  const existing = draft.rows.find(item => item.kind === 'custom' && (item.id === row.id || item.physicalPath === row.physicalPath))
  const target = existing ?? row
  const overlap = draft.rows.some(item => item.kind !== 'custom' && item.physicalPath === row.physicalPath)
  const message = existing && draft.selected.has(target.id) ? '该位置已在列表中'
    : !existing && overlap ? '与已有位置路径相同，重复资源只显示一次' : ''
  return { id: target.id, message, draft: { rows: existing ? draft.rows : [row, ...draft.rows], selected: new Set(draft.selected).add(target.id) } }
}

export interface RowActivity {
  hit: SkillHit
  result: DiscoveryAddition | { state: 'adding' }
}
export function retainedActivities(activities: Map<string, RowActivity>, result: LocationResult) {
  const hits = new Map(result.directories.flatMap(dir => dir.hits.map(hit => [hit.candidateId, hit] as const)))
  return new Map([...activities].filter(([, row]) => {
    if (row.hit.locationId !== result.locationId) return true
    const hit = hits.get(row.hit.candidateId)
    if (!hit) return false
    if (row.result.state === 'added' || row.result.state === 'existing') return row.result.cardId === hit.cardId
    return !hit.cardId
  }))
}
export interface DiscoveryGroup {
  id: string
  location: SkillLocation
  directory: string
  total: number
  rows: SkillHit[]
}
export function groupResults(locations: SkillLocation[], results: Map<string, LocationResult>, recent: string[], activity: Map<string, RowActivity>, search: string, source: string) {
  const ordered = [...locations].sort(orderLocations)
  const preferred = ordered.filter(row => row.kind === 'custom' && recent.includes(row.id))
  const entries = new Map<string, SkillHit[]>()
  for (const location of [...preferred, ...ordered.filter(row => !preferred.includes(row))]) {
    const hits = results.get(location.id)?.directories.flatMap(dir => dir.hits) ?? []
    for (const hit of [...hits].sort((a, b) => Number(!!a.cardId) - Number(!!b.cardId) || byName.compare(a.name, b.name) || a.entry.localeCompare(b.entry))) {
      const existing = entries.get(hit.rootKey)
      if (existing) existing.push(hit)
      else entries.set(hit.rootKey, [hit])
    }
  }
  const groups = new Map<string, DiscoveryGroup>()
  for (const hits of entries.values()) {
    const state = activity.get(hits[0].rootKey)
    const pinned = hits.find(hit => hit.candidateId === state?.hit.candidateId)
    const hit = pinned ?? hits[0]
    const location = ordered.find(row => row.id === hit.locationId)!
    const id = JSON.stringify([location.id, hit.directory])
    let group = groups.get(id)
    if (!group) {
      group = { id, location, directory: hit.directory, total: 0, rows: [] }
      groups.set(id, group)
    }
    group.total++
    if ((source && source !== location.id) || !matches(search, hit.name)) continue
    group.rows.push(hit)
  }
  return [...groups.values()].filter(group => group.rows.length).sort((a, b) =>
    Number(recent.includes(b.location.id)) - Number(recent.includes(a.location.id)) ||
    orderLocations(a.location, b.location) || byName.compare(a.directory, b.directory))
}
export function resultProblem(result: LocationResult) {
  return result.directories.flatMap(dir => [...dir.problems, ...(dir.truncated ? ['仅显示部分结果，请选择更具体的目录'] : [])]).join('；')
}
