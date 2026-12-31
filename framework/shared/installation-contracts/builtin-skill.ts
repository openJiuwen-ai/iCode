// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'

export interface SkillComponentReference { release: ReleaseManifest }
export interface PreparedSkillComponent { componentId: string; version: string; sha256: string }
