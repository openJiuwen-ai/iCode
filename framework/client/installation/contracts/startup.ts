// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type StartupPhase = 'checking' | 'downloading' | 'installing' | 'recovering' | 'starting' | 'ready'
export interface StartupProgress { phase: StartupPhase; targetId?: string }
export type StartupProgressListener = (progress: StartupProgress) => void
