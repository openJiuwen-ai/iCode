// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { IncrementalPlan } from '../../../release/incremental-plan.js'
import { checkedReleaseCombination } from '../../../release/src/release-combination.js'
import type { ReleaseCombination, CombinationMember } from '../../../release/contracts/release-combination.js'
import { pinnedCommit } from './release-input.js'

export interface PublishedPhase {
  plan: IncrementalPlan
  combination: ReleaseCombination
}

const catalogDocuments = new Set(['platform', 'bootstrap'])

export function proveConsecutivePublications(
  baseline: PublishedPhase,
  target: PublishedPhase,
  componentIds: readonly string[] | { baseline: readonly string[]; target: readonly string[] },
  options?: { allowFullRebuild?: boolean },
) {
  const first = pinnedCommit(baseline.plan.sourceCommit), second = pinnedCommit(target.plan.sourceCommit)
  if (first === second) throw new Error('consecutive acceptance requires two different source commits')
  const inventories = Array.isArray(componentIds)
    ? { baseline: componentIds as readonly string[], target: componentIds as readonly string[] }
    : (componentIds as { baseline: readonly string[]; target: readonly string[] })
  const expectedByPhase = {
    baseline: [...inventories.baseline].sort(),
    target: [...inventories.target].sort(),
  }
  for (const [name, phase] of [['baseline', baseline], ['target', target]] as const) {
    const expected = expectedByPhase[name]
    if (!expected.length || new Set(expected).size !== expected.length) throw new Error('publication component inventory must be explicit and unique')
    checkedReleaseCombination(phase.combination)
    if (phase.combination.source.commit !== phase.plan.sourceCommit) throw new Error(`${name} combination source differs from its plan`)
    const selected = [...phase.plan.new, ...phase.plan.reuse]
    if (!isDeepStrictEqual(selected.map(item => item.componentId).sort(), expected)
      || !isDeepStrictEqual(phase.combination.members.map(item => item.componentId).sort(), expected)) {
      throw new Error(`${name} publication differs from the explicit complete component inventory`)
    }
    for (const item of selected) {
      if (!/^[a-f0-9]{64}$/.test(item.inputSha256)) throw new Error(`missing build input digest: ${item.componentId}@${item.version}`)
      const member = phase.combination.members.find(member => member.componentId === item.componentId)!
      if (member.version !== item.version) throw new Error(`published package identity differs from plan: ${item.componentId}@${item.version}`)
      if (catalogDocuments.has(member.componentId)) {
        if (member.npmArtifact || member.sha256 !== member.metadataSha256 || member.hostApi !== 'package-v1' || member.dependencies.length) {
          throw new Error(`invalid derived catalog identity: ${item.componentId}@${item.version}`)
        }
      } else if (!member.npmArtifact) throw new Error(`published package identity differs from plan: ${item.componentId}@${item.version}`)
    }
    for (const item of phase.plan.new) {
      const member = phase.combination.members.find(member => member.componentId === item.componentId)!
      if (member.source.commit !== phase.plan.sourceCommit) throw new Error(`new component has a foreign source: ${item.componentId}@${item.version}`)
    }
  }
  if (baseline.plan.baselineId || baseline.plan.reuse.length || baseline.combination.baselineId) throw new Error('first publication must establish an empty-registry baseline without reuse')
  if (target.plan.baselineId !== baseline.combination.id || target.combination.baselineId !== baseline.combination.id) throw new Error('second publication must use the first exact combination as baseline')
  if (!target.plan.new.length || (!target.plan.reuse.length && !options?.allowFullRebuild)) throw new Error('second publication must contain both newly built and genuinely reused components')
  let changedInput = expectedByPhase.baseline.some(id => !expectedByPhase.target.includes(id))
  const members = target.combination.members.map(member => {
    const item = [...target.plan.new, ...target.plan.reuse].find(item => item.componentId === member.componentId)!
    const prior = baseline.combination.members.find(prior => prior.componentId === member.componentId)
    const priorInput = baseline.plan.new.find(prior => prior.componentId === member.componentId)?.inputSha256 ?? null
    const reused = target.plan.reuse.includes(item)
    if (!prior) {
      if (reused) throw new Error(`added component cannot claim baseline reuse: ${member.componentId}@${member.version}`)
      if (!catalogDocuments.has(member.componentId)) changedInput = true
      return { disposition: 'new' as const, inputSha256: item.inputSha256, baselineInputSha256: null, ...member }
    }
    if (reused) {
      const { publicationBatch: _oldBatch, ...oldIdentity } = prior
      const { publicationBatch: _newBatch, ...newIdentity } = member
      if (!isDeepStrictEqual(oldIdentity, newIdentity) || item.inputSha256 !== priorInput || !item.reuse) {
        throw new Error(`reused component changed frozen identity or build inputs: ${member.componentId}@${member.version}`)
      }
      const { publicationBatch: _planBatch, ...planIdentity } = item.reuse
      if (!isDeepStrictEqual(planIdentity, oldIdentity)) throw new Error(`reuse proof differs from first publication: ${member.componentId}@${member.version}`)
    } else if (!catalogDocuments.has(member.componentId)) {
      if (options?.allowFullRebuild && priorInput !== null && item.inputSha256 === priorInput) {
        throw new Error(`unchanged component must be reused from baseline: ${member.componentId}@${member.version}`)
      }
      if (item.inputSha256 !== priorInput) changedInput = true
    }
    return { disposition: reused ? 'reuse' : 'new', inputSha256: item.inputSha256, baselineInputSha256: priorInput, ...member }
  })
  if (!changedInput) throw new Error('second publication has no controlled product build input change')
  return { schema: 1, baseline: { sourceCommit: first, combinationId: baseline.combination.id },
    target: { sourceCommit: second, combinationId: target.combination.id },
    componentIds: expectedByPhase.target, inventories: expectedByPhase, members }
}

export function provePublishedCandidates(baseline: PublishedPhase, target: PublishedPhase, inventories: { baseline: readonly string[]; target: readonly string[] }) {
  const first = pinnedCommit(baseline.plan.sourceCommit), second = pinnedCommit(target.plan.sourceCommit)
  if (first === second) throw new Error('candidate upgrade acceptance requires two different source commits')
  for (const [name, phase] of [['baseline', baseline], ['target', target]] as const) {
    const expected = [...inventories[name]].sort()
    if (!expected.length || new Set(expected).size !== expected.length) throw new Error('candidate inventory must be explicit and unique')
    checkedReleaseCombination(phase.combination)
    const selected = phase.plan.existingCombinationId ? phase.plan.verificationMembers ?? [] : [...phase.plan.new, ...phase.plan.reuse]
    if (!isDeepStrictEqual(selected.map(m => m.componentId).sort(), expected)
      || !isDeepStrictEqual(phase.combination.members.map(m => m.componentId).sort(), expected)) throw new Error('candidate differs from its complete source inventory')
    if (phase.plan.existingCombinationId && phase.plan.existingCombinationId !== phase.combination.id
      || !phase.plan.existingCombinationId && phase.combination.source.commit !== phase.plan.sourceCommit) throw new Error('candidate publication source or combination differs')
    for (const member of phase.combination.members) {
      const planned = selected.find(m => m.componentId === member.componentId)!
      if (member.version !== planned.version) throw new Error('candidate planned version differs from published bytes')
      if (!catalogDocuments.has(member.componentId) && !member.npmArtifact) throw new Error('candidate member has no immutable package reference')
      const proof = phase.plan.existingCombinationId ? planned : phase.plan.reuse.find(m => m.componentId === member.componentId)?.reuse
      if (proof) {
        const { publicationBatch: _old, ...old } = proof as CombinationMember
        const { publicationBatch: _next, ...next } = member
        if (!isDeepStrictEqual(old, next)) throw new Error('candidate reuse identity differs from its receipt')
      } else if (member.source.commit !== phase.plan.sourceCommit) throw new Error('new candidate member has a foreign source')
    }
  }
  return { schema: 1, kind: 'published-candidate-pair', baseline: { sourceCommit: first, combinationId: baseline.combination.id },
    target: { sourceCommit: second, combinationId: target.combination.id }, inventories, members: target.combination.members }
}
