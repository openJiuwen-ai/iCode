// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { NpmArtifactRef } from '../../../contracts/artifacts.js'
export function checkedPublicationEvidenceRef(value: unknown, registry: string): { sha256: string; reference: NpmArtifactRef }
