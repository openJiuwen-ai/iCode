// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import { checkedReleaseCombination } from '../../../release/src/release-combination.js'
import { productMember } from '../../../release/contracts/product-release.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'

export interface ClientInstallationIdentity { productReleaseId: string; bootstrapVersion: string }

export function candidateClientInstallation(result: {
  requested: { channel: string }; catalogRevision: string; combination: ReleaseCombination
  installation?: { status: string; installationCombinationId: string; catalogRevision: string; products: { client?: ReleaseCombination } }
}): ClientInstallationIdentity | undefined {
  if (result.requested.channel !== 'test') return undefined
  const { installation, combination } = result
  if (installation?.status !== 'published' || installation.installationCombinationId !== combination.id
    || installation.catalogRevision !== result.catalogRevision || !installation.products?.client) throw new Error('missing or inconsistent TEST client installation receipt')
  const product = checkedReleaseCombination(installation.products.client)
  const bootstrap = product.product?.materials?.find(member => member.componentId === 'bootstrap')
  if (product.product?.role !== 'client' || !bootstrap?.version || !product.product.materials?.some(member => member.componentId === 'platform')
    || !isDeepStrictEqual(product.runtimes, combination.runtimes)) throw new Error('invalid TEST client installation materials')
  const members = combination.members.filter(member => productMember('client', member))
  if (members.length !== product.members.length || members.some(({ publicationBatch: _batch, ...member }) =>
    !isDeepStrictEqual(product.members.find(item => item.componentId === member.componentId), member))) throw new Error('TEST client product differs from the frozen combination')
  return { productReleaseId: product.id, bootstrapVersion: bootstrap.version }
}

export function publicationCombinationIds(proof: { combinationId: string; clientInstallation?: ClientInstallationIdentity }) {
  return proof.clientInstallation ? [proof.combinationId, proof.clientInstallation.productReleaseId] : [proof.combinationId]
}
