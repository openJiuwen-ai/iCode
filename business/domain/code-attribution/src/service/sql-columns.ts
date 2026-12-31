// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const codeAttributionJsonColumns = new Set([
  'added_ranges', 'adopted_ranges', 'by_source', 'claims', 'contributors', 'evidence_identities',
  'local_similarity', 'participant_ids', 'ranges', 'reasons', 'samples',
  'sessions', 'threshold_grid',
])

export const codeAttributionBooleanColumns = new Set([
  'collapsed', 'diff_available', 'is_binary', 'is_merge', 'too_large',
])

export const codeAttributionDateColumns = new Set([
  'acquired_at', 'applied_at', 'at', 'authored_at', 'closed_at', 'committed_at',
  'computed_at', 'created_at', 'evidence_read_at', 'expires_at', 'fetched_at',
  'first_seen_at', 'last_attempt_at', 'last_fetch_at', 'last_scan_at', 'last_seen_at', 'merged_at',
  'newest_pending_at', 'next_scan_at', 'observed_at', 'oldest_pending_at', 'pr_updated_at', 'requested_at', 'scan_started_at',
  'seen_updated_at', 'superseded_at', 'ticket_expires_at', 'updated_at', 'verified_at',
  'window_start',
])
