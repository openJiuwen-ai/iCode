// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmArtifactRef } from '../../../contracts/artifacts.js'
import type { MainCandidate } from '../../../contracts/main-candidate.js'
export interface PublicationEvidenceRef { sha256: string; reference: NpmArtifactRef }
export function checkedPublicationEvidenceRef(value: unknown, registry: string): PublicationEvidenceRef
export function assertPublicationCheckEvidence(value: unknown, candidate: Pick<MainCandidate, 'sourceCommit' | 'checks'>): void
export function readPublicationEvidence(candidate: MainCandidate, read: (id: string, reference: NpmArtifactRef) => Promise<Buffer>):
  Promise<Record<'checks.json' | 'plan.json' | 'receipt.json' | 'source.tar.gz', Buffer>>

export function assertPublicationDocuments(files: Record<'checks.json' | 'plan.json' | 'receipt.json' | 'source.tar.gz', Buffer>, candidate: Omit<MainCandidate, 'id' | 'evidence'>): void
