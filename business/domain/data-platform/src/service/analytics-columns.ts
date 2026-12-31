// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const analyticsJsonColumns = new Set([
  'ignored_entries', 'manifest', 'payload_ref', 'repository_identities', 'snapshot_ref', 'team_path',
])
export const analyticsBooleanColumns = new Set([
  'complete', 'detached', 'ignored_captured', 'ignored_truncated', 'is_mid_turn',
])
export const analyticsDateColumns = new Set([
  'applied_at', 'archived_at', 'body_checked_at', 'captured_at', 'created_at',
  'ended_at', 'observed_at', 'occurred_at', 'received_at', 'session_started_at',
  'started_at', 'ticket_expires_at', 'updated_at', 'verified_at',
])
