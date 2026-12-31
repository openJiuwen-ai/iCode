// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkContext, WorkSkillRequirement } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { ReleaseWorkMaterial, ReleaseJobKind } from '../../shared/releases/contract.js'

export const RELEASE_WORK_OBJECTIVES = {
  'plan-version': { purpose: 'release.version-planning', instruction: 'Arrange the version goal, task scope, impact, Owners, target time and readiness; propose plan changes with their adopted revisions.' },
  'prepare-release': { purpose: 'release.release-preparation', instruction: 'Check release readiness, task and result references, blockers and the external release procedure; record preparation without executing deployment.' },
  'track-release': { purpose: 'release.release-tracking', instruction: 'Track the exact published release and selected component upgrade evidence; preserve source, time window, missing data and follow-up issues.' },
  'verify-feature': { purpose: 'release.feature-verification', instruction: 'Verify the selected published feature behavior or usage with explicit manual evidence; keep upgrade observations separate and request its Owner confirmation.' },
} as const
export const releaseWorkObjective = (jobKind: ReleaseJobKind) => RELEASE_WORK_OBJECTIVES[jobKind]
export const releaseWorkPurpose = (jobKind: ReleaseJobKind) => releaseWorkObjective(jobKind).purpose

export function releaseWorkContext(material: ReleaseWorkMaterial, skills: WorkSkillRequirement[], jobKind: ReleaseJobKind): WorkContext {
  const reference = { componentId: 'team-collaboration', kind: 'release-version', id: `${material.projectId}/${material.versionId}`,
    revision: { kind: 'object-revision' as const, value: material.revision } }
  const objective = releaseWorkObjective(jobKind)
  return { summary: `[${jobKind}] ${objective.instruction}\n${material.summary}`, sources: [reference], basis: [], guidance: [{ componentId: `skill-${material.guidance.id}`, kind: 'business-guidance', id: material.guidance.id } ],
    reads: [{ componentId: 'team-collaboration', commandId: 'release-context', values: { input: JSON.stringify({ projectId: material.projectId, versionId: material.versionId, expectedVersionRevision: material.revision, guidance: material.guidance,
      ...(material.featureId ? { featureId: material.featureId } : {}), ...(material.releaseId ? { releaseId: material.releaseId } : {}) }) } }],
    returns: [], skills,
  }
}
