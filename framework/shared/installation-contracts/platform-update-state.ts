// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency } from '../plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'

export interface DesiredComponent {
  id: string
  version: string
  rolloutId?: string
  release?: ReleaseManifest
}

export type UpdatePhase = 'available' | 'downloading' | 'verified' | 'ready' | 'switching' | 'health-check' | 'completed' | 'rolled-back' | 'failed'

export interface UpdateEvent {
  transactionId: string
  rolloutId?: string
  componentId: string
  fromVersion?: string
  toVersion: string
  phase: UpdatePhase
  progress?: number
  requiresRestart: boolean
  error?: string
}

export interface PlatformUpdateExecution {
  validationMode?: 'version'
  planId: string
  status: 'applying' | 'completed' | 'failed'
  items: Array<{ componentId: string; version: string; sha256: string; hostApi: string; attemptId: string;
    uiApi?: string; supportedUiApis?: string[];
    dependencies: ComponentDependency[];
    source?: { ref: string; commit: string }; previous?: { version: string; source?: { ref: string; commit: string } };
    phase: 'ready' | 'applying' | 'completed' | 'failed'; error?: string }>
}

export interface PlatformUpdateState {
  productVersion?: string
  restartTarget?: { id: string; phase: 'downloading' | 'prepared' | 'activating' | 'applied' | 'failed'; retryable?: boolean; error?: string }
  execution?: PlatformUpdateExecution
  planId: string
  executorPlanId?: string
  requiresConfirmation: boolean
  items: Array<{ componentId: string; version: string; source?: { ref: string; commit: string };
    previous?: { version: string; source?: { ref: string; commit: string } };
    phase: 'preparing' | 'ready' | 'applying' | 'completed' | 'failed'; error?: string }>
}
