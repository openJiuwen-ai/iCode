// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, open } from 'node:fs/promises'
import { clientPackageMaximumBytes, type ResourceFile } from '@icode-teams/internal-agent-domain/agent-resources'
import {
  skillCredentialRisk, assertSkillLocationUnchanged, inspectSkillLocation, readCheckedSkillFile, sameSkillLocation, verifySkillLocation, inspectSkillSource, skillFileEvidence, skillMaximumFiles, verifySkillSource,
  type SkillCredentialRisk, type SkillFileEvidence, type SkillSourceCheck, type SkillSourceInput,
} from '@icode-teams/plugin-sdk/node/skill-source'
import { skillPackageMaximumBytes } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { publishPreviewChunkBytes } from '../shared/local-resource-contract.js'
import { listSkillFiles, type SkillCandidate, type SkillListingBudget } from './skill-file-list.js'
import { describeSkillSelection, initialSkillSelection, type SkillSelectionModel, type SkillSelectionPurpose } from './skill-selection-model.js'

export type SkillCapture =
  | { kind: 'copy'; files: Array<SkillFileEvidence & { bytes: Buffer }> }
  | { kind: 'publish'; files: ResourceFile[] }

export interface SkillSelectionContext {
  purpose: SkillSelectionPurpose
  expiresAt: number
  assertCurrent: () => Promise<void>
  budget?: SkillListingBudget
}

async function previewChunk(candidate: SkillCandidate, offset: number, input: SkillSourceInput) {
  const { location } = candidate
  if (location.kind !== 'file') throw new Error('附件链接目标不存在：' + location.path)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > location.size) throw new Error('文件预览位置超出范围')
  await verifySkillLocation(location, input)
  const before = await lstat(location.realPath, { bigint: true })
  if (!before.isFile()) throw new Error('Skill 文件已变化：' + location.path)
  const handle = await open(location.realPath, 'r')
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || before.dev !== info.dev || before.ino !== info.ino) throw new Error('打开时文件已变化：' + location.path)
    const bytes = Buffer.alloc(Math.min(publishPreviewChunkBytes, location.size - offset))
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, offset + used)
      if (!bytesRead) throw new Error('预览时文件已变化：' + location.path)
      used += bytesRead
    }
    await verifySkillLocation(location, input)
    return { path: location.path, offset, totalBytes: location.size, content: bytes.toString('base64') }
  } finally { await handle.close() }
}

function selectionPurpose(purpose: SkillSelectionPurpose): SkillSelectionPurpose {
  if (purpose.kind === 'copy') return { kind: 'copy' }
  const { target, previous } = purpose
  if (purpose.kind !== 'publish' || !target || previous !== null &&
    (!previous?.version || !previous.files.some(file => file.path === 'SKILL.md'))) {
    throw new Error('发布目标或上版对照无效，请重新准备')
  }
  return { kind: 'publish', target, previous: previous && {
    version: previous.version,
    files: previous.files.map(({ path, sha256, executable }) => ({ path, sha256, executable })),
  } }
}

export async function prepareSkillSelection(input: SkillSourceInput, source: SkillSourceCheck, context: SkillSelectionContext) {
  const purpose = selectionPurpose(context.purpose)
  const budget = context.budget ?? { depth: 8, entries: 500 }
  const checkLifetime = () => {
    input.signal?.throwIfAborted()
    if (!Number.isFinite(context.expiresAt) || Date.now() >= context.expiresAt) throw new Error('文件选择已过期，请重新准备')
  }
  const checkContext = async () => {
    checkLifetime()
    await context.assertCurrent()
    checkLifetime()
  }
  await checkContext()
  const operationId = randomUUID()
  let checked = structuredClone(source)
  let listing = await listSkillFiles(input, checked, budget)
  await checkContext()
  const model = (files = listing, source = checked): SkillSelectionModel => ({
    choices: files.candidates.map(item => item.choice), limits: files.limits, references: source.references, purpose,
  })
  const candidateFor = (path: string) => {
    const candidate = listing.candidates.find(item => item.choice.path === path)
    if (!candidate) throw new Error('文件不在本次候选清单中')
    return candidate
  }
  const verifyAncestors = async (candidate: SkillCandidate) => {
    for (const directory of candidate.ancestors) await verifySkillLocation(directory, input)
  }
  async function preview(path: string, offset: number) {
    await checkContext()
    const candidate = candidateFor(path)
    await verifyAncestors(candidate)
    const result = await previewChunk(candidate, offset, input)
    await verifyAncestors(candidate)
    await checkContext()
    return result
  }

  let revision = 0
  let reviewed: { key: string; paths: Set<string> } | undefined

  async function readSelection(paths: readonly string[], capture: boolean, request: number, files = listing, activeCheck = checked) {
    await checkContext()
    const summary = describeSkillSelection(model(files, activeCheck), paths)
    if (summary.blocked.length) throw new Error('无法读取，请修复链接后重试，或取消勾选：' + summary.blocked.join('、'))
    if (summary.count > skillMaximumFiles || summary.bytes > skillPackageMaximumBytes) throw new Error('所选文件超过 128 项或 1 GiB 限制')
    const selected = new Set(paths)
    const candidates = files.candidates.filter(item => selected.has(item.choice.path))
    if (purpose.kind === 'publish' && candidates.reduce((total, item) => total + Math.ceil(item.choice.bytes / 3) * 4, 0) > clientPackageMaximumBytes) {
      throw new Error('所选文件编码后超过发布包大小限制')
    }
    const evidence: SkillFileEvidence[] = []
    const output: SkillCapture = purpose.kind === 'copy' ? { kind: 'copy', files: [] } : { kind: 'publish', files: [] }
    const risks: SkillCredentialRisk[] = purpose.kind === 'publish' ? activeCheck.risks.filter(item => item.path === 'SKILL.md') : []
    let remaining = skillPackageMaximumBytes
    for (const candidate of candidates) {
      if (request !== revision) throw new Error('文件选择已变化，请重新核对')
      const { choice, location } = candidate
      await verifyAncestors(candidate)
      const file = await readCheckedSkillFile(location, remaining, input)
      remaining -= file.bytes.length
      const item = skillFileEvidence(choice.path, file)
      const baseline = activeCheck.snapshot.entries.find(entry => entry.path === choice.path)
      if (baseline && baseline.kind !== 'attachment-link' && (baseline.sha256 !== item.sha256 || baseline.executable !== item.executable)) {
        throw new Error('Skill 文件已变化，请重新核对：' + choice.path)
      }
      if (purpose.kind === 'publish' || choice.external) {
        const risk = skillCredentialRisk(choice.path, file.bytes)
        if (risk && !risks.some(entry => entry.path === risk.path && entry.ruleId === risk.ruleId)) risks.push(risk)
      }
      evidence.push(item)
      if (capture) {
        if (output.kind === 'copy') output.files.push({ ...item, bytes: file.bytes })
        else output.files.push({ path: item.path, content: file.bytes.toString('base64'), sha256: item.sha256, ...(item.executable ? { executable: true } : {}) })
      }
    }
    const directories = files.limits.length ? files.directories : new Set(candidates.flatMap(candidate => candidate.ancestors))
    if (capture) {
      await verifySkillSource(input, activeCheck)
      for (const candidate of candidates) await verifySkillLocation(candidate.location, input)
    }
    for (const directory of directories) await verifySkillLocation(directory, input)
    await checkContext()
    if (request !== revision) throw new Error('文件选择已变化，请重新核对')
    const key = createHash('sha256').update(JSON.stringify([operationId, request, activeCheck.key, evidence, risks])).digest('hex')
    const previous = purpose.kind === 'publish' ? purpose.previous : null
    const changes = evidence.map(item => {
      const prior = previous?.files.find(file => file.path === item.path)
      return { path: item.path, change: !prior ? 'added' : prior.sha256 === item.sha256 && !!prior.executable === !!item.executable ? 'unchanged' : 'modified' }
    })
    return { review: { ...summary, key, changes, evidence, risks }, output }
  }

  async function review(paths: readonly string[]) {
    reviewed = undefined
    const selected = [...paths], request = ++revision
    const { review } = await readSelection(selected, false, request)
    if (request !== revision) throw new Error('文件选择已变化，请重新核对')
    reviewed = { key: review.key, paths: new Set(selected) }
    return review
  }
  async function capture(paths: readonly string[], key: string, confirmCredentials = false) {
    const current = reviewed
    if (!key || key !== current?.key) throw new Error('请先核对当前选择的文件')
    if (current.paths.size !== paths.length || paths.some(path => !current.paths.has(path))) throw new Error('文件选择已变化，请重新核对')
    const result = await readSelection([...paths], true, revision)
    if (reviewed !== current || result.review.key !== key) throw new Error('文件选择或内容已变化，请重新核对')
    if (result.review.risks.length) {
      if (purpose.kind === 'publish') throw new Error('所选文件含疑似敏感凭据，禁止发布：' + result.review.risks.map(risk => risk.path).join('、'))
      if (confirmCredentials !== true) throw new Error('选入的外部文件含疑似敏感凭据，请确认是否继续')
    }
    return result.output
  }

  async function retry(path: string, selection: readonly string[]) {
    const paths = [...selection], request = ++revision
    reviewed = undefined
    await checkContext()
    const broken = candidateFor(path)
    if (!broken.choice.broken || !paths.includes(path)) throw new Error('请先勾选需重试的断链附件')
    describeSkillSelection(model(), paths)
    await verifyAncestors(broken)
    const old = broken.location
    const repairedTarget = await inspectSkillLocation(old.entryPath, path, input)
    if (!sameSkillLocation(repairedTarget.realPath, old.realPath) || JSON.stringify(repairedTarget.links) !== JSON.stringify(old.links)) {
      throw new Error('附件链接已改指，请重新核对：' + path)
    }
    if (repairedTarget.kind === 'missing') throw new Error('无法读取，请修复链接后重试，或取消勾选：' + path)
    const current = await inspectSkillSource({ ...input, expectedRealRoot: checked.snapshot.realRoot })
    const without = (value: SkillSourceCheck) => JSON.stringify({ ...value.snapshot, entries: value.snapshot.entries.filter(file => file.path !== path) })
    if (without(current) !== without(checked)) throw new Error('Skill 来源已变化，请重新核对')
    const next = await listSkillFiles(input, current, budget)
    const repaired = next.candidates.find(item => item.choice.path === path)
    const replacement = repaired?.location ?? next.directories.find(item => item.path === path)
    if (!replacement) throw new Error('未能核对恢复的附件：' + path)
    assertSkillLocationUnchanged(repairedTarget, replacement)
    for (const other of paths) {
      if (other === path) continue
      const candidate = next.candidates.find(item => item.choice.path === other)
      if (!candidate) throw new Error('其他已选文件不可用：' + other)
      const previous = candidateFor(other)
      if (candidate.ancestors.length !== previous.ancestors.length) throw new Error('其他已选文件目录已变化：' + other)
      previous.ancestors.forEach((parent, i) => assertSkillLocationUnchanged(parent, candidate.ancestors[i]))
      assertSkillLocationUnchanged(previous.location, candidate.location)
    }
    await checkContext()
    if (request !== revision) throw new Error('文件选择已变化，请重新核对')
    const selected = repaired ? [...paths] : paths.filter(item => item !== path)
    const result = await readSelection(selected, false, request, next, current)
    if (request !== revision) throw new Error('文件选择已变化，请重新核对')
    checked = current
    listing = next
    reviewed = { key: result.review.key, paths: new Set(selected) }
    return { selected, review: result.review }
  }

  return { operationId, get model() { return structuredClone(model()) }, initial: initialSkillSelection(model()), preview, retry, review, capture }
}
