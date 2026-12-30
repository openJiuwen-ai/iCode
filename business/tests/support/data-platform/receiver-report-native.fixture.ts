// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const root = '/receiver-fixture/receiver-project'
const started = '2026-01-01T00:00:00.000Z'
const finished = '2026-01-01T00:00:01.000Z'
const timing = { started_at: started, finished_at: finished, duration_ms: 1000 }
const title = 'Read the example workspace notes.'
const callId = 'call_example_read'
const toolName = 'read_example_note'
const args = JSON.stringify({ file: 'note.txt' })
const result = JSON.stringify({ text: 'Example note' })
const toolProperties = { _chrys_operation_id: 'a'.repeat(32), _chrys_timing: timing }
const text = (value: string) => ({ type: 'text', text: value, additional_properties: {} })
const reasoning = (value: string) => ({ type: 'text_reasoning', text: value, additional_properties: { openai_reasoning_format: 'reasoning_content' } })
const message = (role: string, value: string, id: string) => ({
  type: 'message', role, contents: [text(value)], additional_properties: { _chrys_analytics_item_id: id.repeat(32) },
})
const group = (index: number, kind: string, tokenCount: number) => ({
  _group: { id: 'group_msg_' + index, kind, index, has_reasoning: kind === 'tool_call', token_count: tokenCount, token_estimator_v: 4 },
  _excluded: false,
})
const compressed = [{
  compressed_context_id: 'first-block', messages: [message('user', 'Start the example.', '1'), message('assistant', 'Ready.', '2')],
  summary_text: 'The example is ready.', marker_id: '', turn_range: [1, 1], created_at: started,
}]
const previous = [message('user', title, '3'), message('assistant', 'Workspace selected.', '4')]
const continuedMessages = [
  ...previous.map((entry, index) => ({ ...entry, additional_properties: { ...entry.additional_properties, ...group(index, index === 0 ? 'user' : 'assistant_text', 10) } })),
  {
    type: 'message', role: 'user', contents: [text('What is in note.txt?')],
    additional_properties: {
      _chrys_created_at: started, _chrys_timing: { ...timing, finished_at: started, duration_ms: 0 }, _chrys_analytics_item_id: '5'.repeat(32),
      _chrys_system_reminders: [
        { kind: 'turn', text: 'Work in the example project.' },
        { kind: 'catalog', name: 'runtime', text: 'Working directory: ' + root },
        { kind: 'catalog', name: 'skills', text: '<available_skills></available_skills>' },
      ], ...group(2, 'user', 20),
    },
  },
  {
    type: 'message', role: 'assistant', author_name: 'Example', message_id: '00000000-0000-4000-8000-000000000004',
    contents: [reasoning('Example tool call.'), {
      type: 'function_call', call_id: callId, name: toolName, arguments: args,
      additional_properties: {
        ...toolProperties, _chrys_tool_invocation_order: 0, _chrys_analytics_item_id: '6'.repeat(32), _chrys_tool_kind: 'mcp',
        _chrys_tool_context: { server_name: 'example', remote_name: toolName, normalized_name: toolName },
      },
    }],
    additional_properties: {
      _chrys_created_at: finished, _chrys_timing: timing, _chrys_analytics_item_id: '7'.repeat(32),
      _chrys_operation_id: 'b'.repeat(32), ...group(3, 'tool_call', 40), _batch_id: 1,
    },
  },
  {
    type: 'message', role: 'tool', contents: [{
      type: 'function_result', call_id: callId, result, items: [text(result)],
      additional_properties: {
        ...toolProperties, _chrys_analytics_item_id: '8'.repeat(32),
        _exec_stamp: { effective_args_digest: digest(args).slice(0, 16), effective_args: args, outcome: 'ok' },
      },
    }],
    additional_properties: { _chrys_analytics_item_id: '9'.repeat(32), ...group(3, 'tool_call', 15) },
  },
  {
    type: 'message', role: 'assistant', author_name: 'Example', message_id: '00000000-0000-4000-8000-000000000005',
    contents: [reasoning('Example result.'), text('The file contains “Example note”.')],
    additional_properties: { _chrys_created_at: finished, _chrys_timing: timing, _chrys_analytics_item_id: 'c'.repeat(32), _chrys_operation_id: 'd'.repeat(32) },
  },
  {
    type: 'message', role: 'assistant', contents: [text('')],
    additional_properties: { _chrys_kind: 'turn', _turn_id: 'turn_3', _turn: 3, _chrys_analytics_item_id: 'e'.repeat(32) },
  },
]
const initialHistory = { messages: previous, compressed_msgs: compressed, turn_counter: 2 }
const continuedHistory = {
  messages: continuedMessages, compressed_msgs: compressed, turn_counter: 3,
  chrys_trajectory: { turns: { '3': { turn_id: 'f'.repeat(32), started_sequence: 6 } } },
  total_session_tokens: 120, total_session_input_tokens: 90, total_session_output_tokens: 30, total_session_cache_hit_tokens: 20,
}

function metadata(sessionId: string, profile: string) {
  return {
    schema_version: 1, kind: 'chat', app_version: '0.29.2', session_id: sessionId, primary_cwd: root,
    working_dirs: [root, root + '/repo-a', root + '/repo-b'], agent_profile: profile, model_profile_id: digest(profile).slice(0, 32),
    created_at: started, updated_at: started, title, custom_title: '', generated_title: '',
  }
}

function nativeSession(meta: ReturnType<typeof metadata>, file: string, checkpoint: string, resumed: boolean) {
  const profile = digest(meta.agent_profile)
  return JSON.stringify({
    meta: {
      ...meta, os_name: 'macos', arch: 'arm64', updated_at: finished,
      model_provider: 'example', model_api_style: 'chat_completions', model_id: resumed ? 'example-chat' : 'load-only',
      model_base_url: 'https://model.example/v1', model_profile_fingerprint: '', service_session_id: '', agent_display_name: '',
      agent_profile_id: profile.slice(0, 12), agent_profile_fingerprint: profile, message_count: 4,
      agent_profile_history: [], parent_session_id: '', ...(resumed ? { last_surface: 'acp' } : {}),
    },
    state: {
      ...continuedHistory,
      ...(resumed ? {
        last_usage: {
          input_token_count: 60, output_token_count: 20, total_token_count: 80, local_tokens: 60,
          calibration_ratio: 1, system_overhead_tokens: 10, cache_hit_tokens: 20,
        },
        context_calibration: {
          v: 2, system_overhead_tokens: 10, calibration_ratio: 1, model_profile_fingerprint: digest(meta.model_profile_id), agent_profile_fingerprint: profile,
        },
        last_words_catalog_pointer_record_count: 0,
      } : {}),
      chrys_mutations: { turns: resumed ? [{ turn_id: 3, mutations: [], detection_truncated: false }] : [], snapshots: {} },
      chrys_workspace_baseline: {
        version: 1, turn_id: 3, degraded: {}, root_limit_omitted: 0,
        roots: { [root]: {
          root, mode: 'scan', head: null, branch: null, scope: [],
          files: { [root + '/' + file]: { exists: true, mtime_ns: 1000000000, size: 12, mode: 256, statuses: [] } },
        } },
      },
    },
    session_checkpoint_id: checkpoint,
  }, null, 2)
}

function snapshot(raw: string, sessionId: string, checkpoint: string, turnCounter: number) {
  return {
    format: 'icode-session-json', schemaVersion: 1, sessionId, checkpoint, turnCounter, sha256: digest(raw), bytes: Buffer.byteLength(raw),
    completeness: 'saved-native-state', history: 'current-saved-branch',
  } as const
}

const initial = metadata('00000000-0000-4000-8000-000000000001', 'Author')
const first = metadata('00000000-0000-4000-8000-000000000002', 'FirstReceiver')
const second = metadata('00000000-0000-4000-8000-000000000003', 'SecondReceiver')
const initialCheckpoint = '1'.repeat(32)
const firstCheckpoint = '2'.repeat(32)
const original = JSON.stringify({ meta: initial, state: initialHistory, session_checkpoint_id: initialCheckpoint })
const continued = nativeSession(first, 'note.txt', firstCheckpoint, true)

export const receiverReportNativeFixture = {
  continued: {
    baseline: JSON.stringify({ meta: first, state: initialHistory, session_checkpoint_id: first.session_id }),
    source: continued,
    snapshot: snapshot(original, initial.session_id, initialCheckpoint, initialHistory.turn_counter),
    sourceIdentity: { snapshotId: 'fixed-offline-snapshot', streamId: 'source-stream', contributorId: 'source-user', deviceId: 'source-device' },
  },
  inherited: {
    baseline: JSON.stringify({ meta: second, state: continuedHistory, session_checkpoint_id: second.session_id }),
    source: nativeSession(second, 'received.txt', '3'.repeat(32), false),
    snapshot: snapshot(continued, first.session_id, firstCheckpoint, continuedHistory.turn_counter),
    sourceIdentity: { snapshotId: 'continued-snapshot', streamId: 'receiver-first-hop-stream', contributorId: 'first-hop-receiver', deviceId: 'first-hop-device' },
  },
} as const
