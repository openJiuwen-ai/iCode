// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PlatformState { currentVersion: string; stagedVersion?: string; readyToRestart: boolean; recoveryError?: string; baseUpdate?: { planId: string; phase: 'preparing' | 'ready' | 'activating' | 'awaiting-daemon' | 'completed' | 'failed'; version: string; error?: string } }
