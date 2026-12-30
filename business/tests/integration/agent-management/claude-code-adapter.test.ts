// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { packAgentAdapterClaudeCode } from '../../../domain/agent-adapter-claude-code/pack.js'
import { resolveClaudeLaunch } from '../../../domain/agent-adapter-claude-code/src/client/launch.js'
import { ClaudeCodeNativeSessions, encodeClaudeProjectCwd } from '../../../domain/agent-adapter-claude-code/src/client/native-sessions.js'
import { probeClaudeCode } from '../../../domain/agent-adapter-claude-code/src/client/runtime.js'
import { resolveTeamsAuthEnvironment } from '../../../domain/agent-adapter-claude-code/src/client/session-invocation.js'
import { claudeCodeConfigurationPort } from '../../../domain/agent-adapter-claude-code/src/client/ui/configuration-port.js'
import { resolveAgentManagementDataDir } from '../../../domain/agent-adapter-claude-code/src/client/work-launch.js'
import { preparationReader } from '../../../foundation/agent-execution/src/client/preparation-reader.js'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { checkedSessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { ClientPluginCaller } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const executionCaller: ClientPluginCaller = { componentId: 'agent-execution' }
const managementCaller: ClientPluginCaller = { componentId: 'agent-management' }

async function makeFakeClaudeCli(
  dir: string,
  options: { version?: string; recordFile?: string; failVersion?: boolean } = {},
): Promise<string> {
  const version = options.version ?? '2.1.12'
  const recordFile = options.recordFile ?? join(dir, 'invocations.jsonl')
  const bin = join(dir, 'claude')
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  ${options.failVersion ? 'process.stderr.write("broken claude binary\\n"); process.exit(7);' : `console.log(${JSON.stringify(`${version} (Claude Code)`)}); process.exit(0);`}
}

const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const mcpConfigPath = getFlag('--mcp-config');
let mcpConfig = null;
if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
  mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
}

const sessionId = getFlag('--session-id') || getFlag('--resume') || 'unknown-session';
let prompt = '';
try {
  prompt = fs.readFileSync(0, 'utf8');
} catch {
  prompt = '';
}

const record = {
  args,
  cwd: process.cwd(),
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || null,
  noProxy: process.env.NO_PROXY || process.env.no_proxy || null,
  mcpConfigPath: mcpConfigPath || null,
  mcpConfig,
  sessionId,
  prompt,
};
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(record) + '\\n');

function postJson(urlStr, token, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

(async () => {
  if (prompt.includes('__FAIL_SECRET__')) {
    process.stderr.write('ANTHROPIC_API_KEY=sk-ant-super-secret-value-12345 fatal auth error\\n');
    process.exit(2);
  }
  if (prompt.includes('__SLEEP__')) {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'sonnet' }));
    setTimeout(() => { process.exit(0); }, 30000);
    return;
  }

  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: getFlag('--model') || 'sonnet' }));

  if (mcpConfig && mcpConfig.mcpServers && mcpConfig.mcpServers.teams_fixed_context) {
    const srv = mcpConfig.mcpServers.teams_fixed_context;
    const token = String(srv.headers.Authorization || '').replace(/^Bearer\\s+/, '');
    if (!prompt.includes('__SKIP_CONFIRM__')) {
      const bindRes = await postJson(srv.url, token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_fixed_context', arguments: { operation: 'bind' } },
      });
      const bindData = JSON.parse(bindRes.result.content[0].text);
      const acks = {};
      for (const page of (bindData.pages || [])) {
        acks[page.materialId] = page.acknowledge;
      }
      await postJson(srv.url, token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_fixed_context', arguments: { operation: 'confirm', acknowledgements: acks } },
      });
    }
  }

  // Persist a minimal Claude Code JSONL transcript when running in -p mode
  const cfgDir = process.env.CLAUDE_CONFIG_DIR;
  if (cfgDir) {
    const encoded = process.cwd().replace(/[^A-Za-z0-9-]/g, '-');
    const projDir = path.join(cfgDir, 'projects', encoded);
    fs.mkdirSync(projDir, { recursive: true });
    const jsonlFile = path.join(projDir, sessionId + '.jsonl');
    const now = new Date().toISOString();
    fs.appendFileSync(jsonlFile, JSON.stringify({
      type: 'user',
      uuid: 'u-' + Date.now(),
      parentUuid: null,
      sessionId,
      cwd: process.cwd(),
      timestamp: now,
      message: { role: 'user', content: prompt },
    }) + '\\n');
    fs.appendFileSync(jsonlFile, JSON.stringify({
      type: 'assistant',
      uuid: 'a-' + Date.now(),
      parentUuid: 'u-' + Date.now(),
      sessionId,
      cwd: process.cwd(),
      timestamp: now,
      message: { role: 'assistant', model: getFlag('--model') || 'sonnet', content: [{ type: 'text', text: 'Reply: ' + prompt }] },
    }) + '\\n');
  }

  console.log(JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg-1',
      content: [
        { type: 'thinking', thinking: 'Checking context' },
        { type: 'text', text: 'Reply: ' + prompt },
      ],
    },
  }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    result: 'Reply: ' + prompt,
  }));
  process.exit(0);
})().catch(err => {
  process.stderr.write(String(err) + '\\n');
  process.exit(1);
});
`
  await writeFile(bin, script, { mode: 0o755 })
  await chmod(bin, 0o755)
  return bin
}

async function mountPackedClaudeAdapter(
  ctx: Context,
  root: string,
  env: NodeJS.ProcessEnv,
  options: { dataDir?: string; startTerminal?: typeof startLocalTerminal } = {},
) {
  const artifact = await packAgentAdapterClaudeCode('2.0.0-test', join(root, `claude-adapter-${randomUUID()}.json`))
  const modulePath = join(root, `claude-adapter-${randomUUID()}.mjs`)
  await writeFile(modulePath, artifact.files['business.js']!)
  const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
  const environment = new AgentEnvironment({
    platform: 'linux',
    inherited: () => env,
  })
  const dataDir = options.dataDir ?? join(root, 'plugin-data')
  const install = (context: Context) => factory(context, { dataDir }, environment, options.startTerminal)
  install.inject = ['observe']
  await ctx.plugin(install)
  return ctx.get('agent-adapter-claude-code') as {
    call(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<any>
  }
}

caseTest('Packaged Claude Code adapter supports discovery, version check, config CRUD, MCP application, and rejects unverified writes & managed skill dual-write', {
  category: 'unit',
  reason: 'Verifies real packed agent-adapter-claude-code bundle for probe/version gating, settings.json/claude.json/agents CRUD, read-only skills/hooks/plugins, secret masking, and configuration.application MCP apply/unapply with revision CAS.',
  timeout: 45_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-config-')))
  const observed = observedTestContext('claude-config-test')
  const ctx = observed.context
  try {
    const binDir = join(root, 'bin')
    const configRoot = join(root, 'claude-config')
    const workspaceDir = join(root, 'workspace')
    await mkdir(binDir, { recursive: true })
    await mkdir(join(configRoot, 'skills', 'demo-skill'), { recursive: true })
    await mkdir(join(configRoot, 'plugins', 'local-plugin'), { recursive: true })
    await mkdir(join(workspaceDir, '.claude', 'agents'), { recursive: true })

    const claudeBin = await makeFakeClaudeCli(binDir, { version: '2.1.12' })

    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({
      model: 'claude-sonnet-4-5',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.test',
        ANTHROPIC_API_KEY: 'sk-ant-top-secret-never-leak',
      },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre-bash' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo start' }] }],
      },
      enabledPlugins: {
        'claude-plugin-demo@official': true,
      },
    }, null, 2))

    await writeFile(join(configRoot, '.claude.json'), JSON.stringify({
      numStartups: 42,
      mcpServers: {
        existing: { type: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'] },
      },
    }, null, 2))

    await writeFile(join(workspaceDir, '.mcp.json'), JSON.stringify({
      mcpServers: {
        proj_mcp: {
          type: 'http',
          url: 'https://mcp.project.test/sse',
          headers: { Authorization: 'Bearer proj-mcp-secret-token', 'X-Safe': 'visible' },
        },
      },
    }, null, 2))
    await writeFile(join(workspaceDir, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Project reviewer\n---\nReview PRs.\n')

    await writeFile(join(configRoot, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill\n---\nInstructions\n')
    await symlink(join(configRoot, 'skills', 'demo-skill'), join(configRoot, 'skills', 'linked-skill'))

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ICODE_CLAUDE_COMMAND: claudeBin,
      CLAUDE_CONFIG_DIR: configRoot,
    }
    const service = await mountPackedClaudeAdapter(ctx, root, env)

    const description = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-claude-code')
    assert.equal(description.id, 'claude-code')
    assert.equal(description.toolType, 'claude-code')
    assert.equal(description.name, 'Claude Code')
    assert.equal(description.nativeSessions, true)
    assert.equal(description.workSessions, true)
    assert.equal(description.actions.some(action => action.startsWith('work.') || action.startsWith('context.')), false, 'internal work.*/context.* actions must not be published in adapter.describe().actions')

    assert.deepEqual(await service.call({ action: 'adapter.skill-discovery' }), { detected: true })

    const probe = await service.call({ action: 'adapter.probe' })
    assert.equal(probe.provider.detected, true)
    assert.equal(probe.provider.health, 'healthy')
    assert.equal(probe.provider.version, '2.1.12')
    assert.ok(probe.provider.capabilities.includes('agent.files'))

    const launch = (await service.call({ action: 'adapter.launch' })).invocation
    assert.equal(launch.command, claudeBin)
    assert.equal(launch.environment.CLAUDE_CONFIG_DIR, configRoot)

    const modelList = (await service.call({ action: 'configuration.list', category: 'model' })).configuration
    const secretItem = modelList.resources.model.find((item: { name: string }) => item.name === 'ANTHROPIC_API_KEY')
    assert.ok(secretItem, 'secret env key should be listed as present')
    assert.ok(!secretItem.description.includes('sk-ant-top-secret'), 'secret env value must never leak in summary')
    assert.equal(secretItem.readOnly, true)

    const modelFile = modelList.files[0]
    const modelDoc = (await service.call({ action: 'configuration.read', category: 'model', binding: modelList.binding, key: modelFile.key })).document
    const updatedSettings = JSON.parse(modelDoc.content)
    updatedSettings.model = 'claude-opus-4-1'
    const savedModel = await service.call({
      action: 'configuration.save',
      category: 'model',
      binding: modelList.binding,
      key: modelFile.key,
      content: JSON.stringify(updatedSettings, null, 2) + '\n',
      expectedRevision: modelDoc.revision,
    })
    assert.equal(savedModel.saved, true)
    await assert.rejects(
      service.call({
        action: 'configuration.save',
        category: 'model',
        binding: modelList.binding,
        key: modelFile.key,
        content: JSON.stringify(updatedSettings, null, 2) + '\n',
        expectedRevision: modelDoc.revision,
      }),
      /修订版本不匹配/,
    )

    const hookList = (await service.call({ action: 'configuration.list', category: 'hook' })).configuration
    assert.equal(hookList.hooks.length, 2)
    assert.ok(hookList.hooks.some((h: { event: string }) => h.event === 'PreToolUse'))
    assert.ok(hookList.hooks.some((h: { event: string }) => h.event === 'SessionStart'))

    const pluginList = (await service.call({ action: 'configuration.list', category: 'plugin' })).configuration
    assert.ok(pluginList.resources.plugin.some((p: { name: string }) => p.name === 'claude-plugin-demo@official'))
    assert.ok(pluginList.resources.plugin.some((p: { name: string }) => p.name === 'local-plugin'))
    const pluginSettingsFile = pluginList.files.find((f: { category: string }) => f.category === 'plugin')
    assert.ok(pluginSettingsFile)
    const pluginSettingsDoc = (await service.call({ action: 'configuration.read', category: 'plugin', binding: pluginList.binding, key: pluginSettingsFile.key })).document
    assert.equal(pluginSettingsDoc.content.includes('sk-ant-top-secret'), false, 'plugin view must redact sensitive settings.json env secrets')
    assert.ok(pluginSettingsDoc.content.includes('[REDACTED]'))

    const projectMcpList = (await service.call({ action: 'configuration.list', category: 'mcp', cwd: workspaceDir })).configuration
    const projectMcpFile = projectMcpList.files.find((f: { layer: string }) => f.layer === 'project')
    assert.ok(projectMcpFile)
    const projectMcpDoc = (await service.call({ action: 'configuration.read', category: 'mcp', binding: projectMcpList.binding, key: projectMcpFile.key, cwd: workspaceDir })).document
    assert.equal(projectMcpDoc.content.includes('proj-mcp-secret-token'), false, 'read-only project .mcp.json must redact sensitive headers')
    assert.ok(projectMcpDoc.content.includes('[REDACTED]'))
    assert.ok(projectMcpDoc.content.includes('"X-Safe": "visible"'))

    const configPort = claudeCodeConfigurationPort(cmd => service.call(cmd), { tool: 'claude-code', instance: 'claude-code', version: '2.1.12', scope: 'user' })
    await configPort.list('skill')
    const skillIssuesBefore = configPort.issues!('skill')
    assert.ok(skillIssuesBefore.some(d => (typeof d==='string'?d:d.message).includes('符号链接')), 'skill category should record symlink diagnostic')
    const modelResources = await configPort.list('model')
    assert.deepEqual(configPort.issues!('model'), [], 'model category should have independent empty diagnostics')
    assert.ok(configPort.issues!('skill').some(d => (typeof d==='string'?d:d.message).includes('符号链接')), 'listing model must not overwrite cached skill diagnostics')
    const defaultModelDoc = await configPort.read('model', modelResources[0]!)
    const modelDefinition = await configPort.definition!('model', defaultModelDoc, defaultModelDoc.content)
    assert.equal(modelDefinition.payload.kind, 'native')
    assert.equal((modelDefinition.payload as { content: string }).content.includes('sk-ant-top-secret'), false, 'model resource definition must redact sensitive env values')
    assert.ok((modelDefinition.payload as { content: string }).content.includes('[REDACTED]'))
    const settingsOnDisk = JSON.parse(await readFile(join(configRoot, 'settings.json'), 'utf8'))
    assert.equal(settingsOnDisk.env.ANTHROPIC_API_KEY, 'sk-ant-top-secret-never-leak', 'real secret on disk must remain intact after model save')

    const skillList = (await service.call({ action: 'configuration.list', category: 'skill' })).configuration
    assert.equal(skillList.resources.skill.length, 1)
    assert.equal(skillList.resources.skill[0].name, 'demo-skill')
    assert.equal(skillList.resources.skill[0].readOnly, true)
    assert.ok(skillList.diagnostics.some((d: string) => d.includes('符号链接')))

    const agentList = (await service.call({ action: 'configuration.list', category: 'agent', cwd: workspaceDir })).configuration
    assert.ok(agentList.resources.agent.some((a: { name: string; readOnly?: boolean }) => a.name === 'reviewer' && a.readOnly === true))
    const createdAgent = await service.call({
      action: 'configuration.create-agent',
      category: 'agent',
      binding: agentList.binding,
      name: 'architect',
      content: '---\nname: architect\ndescription: System architect\n---\nDesign carefully.\n',
    })
    assert.equal(createdAgent.saved, true)
    const agentListAfter = (await service.call({ action: 'configuration.list', category: 'agent' })).configuration
    assert.ok(agentListAfter.resources.agent.some((a: { name: string }) => a.name === 'architect'))
    const deletedAgent = await service.call({
      action: 'configuration.delete-agent',
      category: 'agent',
      binding: agentListAfter.binding,
      key: createdAgent.document.key,
      expectedRevision: createdAgent.document.revision,
    })
    assert.equal(deletedAgent.deleted, true)

    const installation = { id: 'claude-code', entry: claudeBin, version: '2.1.12' }
    const appDescribe = await service.call({
      command: { action: 'configuration.application', operation: 'describe' },
      installation,
    })
    assert.equal(appDescribe.toolType, 'claude-code')
    assert.ok(appDescribe.categories.includes('mcp'))

    await assert.rejects(
      service.call({
        command: {
          action: 'configuration.application',
          operation: 'draft',
          category: 'skill',
          resource: {
            id: 'res-skill',
            revision: 'rev1',
            category: 'skill',
            name: 'shared-skill',
            toolType: null,
            payload: { kind: 'skill', directory: '/tmp/shared-skill', contentDigest: 'a'.repeat(64), manifest: '' },
          },
        },
        installation,
      }),
      /~\/\.agents\/skills\//,
    )

    const draftMcp = await service.call({
      command: {
        action: 'configuration.application',
        operation: 'draft',
        category: 'mcp',
        resource: {
          id: 'res-mcp',
          revision: 'rev1',
          category: 'mcp',
          name: 'teams-docs',
          toolType: null,
          payload: { kind: 'mcp', transport: 'http', url: 'https://docs.example.test/mcp', headers: { 'X-Test': '1' } },
        },
      },
      installation,
    })
    await service.call({
      command: {
        action: 'configuration.application',
        operation: 'validate',
        category: 'mcp',
        document: draftMcp.document,
        content: draftMcp.document.content,
      },
      installation,
    })
    await service.call({
      command: {
        action: 'configuration.application',
        operation: 'save',
        category: 'mcp',
        document: draftMcp.document,
        content: draftMcp.document.content,
      },
      installation,
    })

    const claudeJsonAfterApply = JSON.parse(await readFile(join(configRoot, '.claude.json'), 'utf8'))
    assert.equal(claudeJsonAfterApply.numStartups, 42)
    assert.equal(claudeJsonAfterApply.mcpServers['teams-docs'].url, 'https://docs.example.test/mcp')

    const listedMcp = (await service.call({
      command: { action: 'configuration.application', operation: 'list', category: 'mcp' },
      installation,
    })).resources
    const appliedResource = listedMcp.find((item: { name: string }) => item.name === 'teams-docs')
    assert.ok(appliedResource)
    const removalPlan = await service.call({
      command: { action: 'configuration.application', operation: 'removal-plan', category: 'mcp', resource: appliedResource },
      installation,
    })
    assert.equal(typeof removalPlan.revision, 'string')
    const removed = await service.call({
      command: {
        action: 'configuration.application',
        operation: 'remove',
        category: 'mcp',
        resource: appliedResource,
        expectedRevision: removalPlan.revision,
      },
      installation,
    })
    assert.equal(removed.removed, true)
    const claudeJsonAfterRemove = JSON.parse(await readFile(join(configRoot, '.claude.json'), 'utf8'))
    assert.equal(claudeJsonAfterRemove.mcpServers['teams-docs'], undefined)
    assert.equal(claudeJsonAfterRemove.numStartups, 42)

    const oldBinDir = join(root, 'old-bin')
    await mkdir(oldBinDir, { recursive: true })
    const oldBin = await makeFakeClaudeCli(oldBinDir, { version: '0.9.5' })
    const oldCtx = observedTestContext('claude-old-version-test')
    try {
      const oldService = await mountPackedClaudeAdapter(oldCtx.context, root, {
        ...process.env,
        ICODE_CLAUDE_COMMAND: oldBin,
        CLAUDE_CONFIG_DIR: configRoot,
      })
      const oldList = (await oldService.call({ action: 'configuration.list', category: 'model' })).configuration
      assert.equal(oldList.readOnly, true)
      const oldRead = (await oldService.call({ action: 'configuration.read', category: 'model', binding: oldList.binding, key: oldList.files[0].key })).document
      await assert.rejects(
        oldService.call({
          action: 'configuration.save',
          category: 'model',
          binding: oldList.binding,
          key: oldList.files[0].key,
          content: oldRead.content,
          expectedRevision: oldRead.revision,
        }),
        /尚未完成验证|只读/,
      )
    } finally {
      await oldCtx.context.fiber.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Claude Code native sessions handle create, stream-json send/resume, list/history, cancel, and reject unsupported ops, symlinks, corrupt JSONL, and stderr secret leaks', {
  category: 'unit',
  reason: 'Exercises ClaudeCodeNativeSessions end-to-end against fake claude CLI including JSONL history loading, process-group cancellation, symlink rejection, corrupt JSONL rejection, and secret-free error handling.',
  timeout: 45_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-native-')))
  const observed = observedTestContext('claude-native-test')
  const ctx = observed.context
  try {
    const binDir = join(root, 'bin')
    const configRoot = join(root, 'claude-config')
    const workspaceDir = join(root, 'workspace')
    const recordFile = join(root, 'invocations.jsonl')
    await mkdir(binDir, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })

    const claudeBin = await makeFakeClaudeCli(binDir, { version: '2.1.12', recordFile })
    const service = await mountPackedClaudeAdapter(ctx, root, {
      ...process.env,
      ICODE_CLAUDE_COMMAND: claudeBin,
      CLAUDE_CONFIG_DIR: configRoot,
    })

    const probe = await service.call({ action: 'adapter.probe' })
    const installation = {
      id: 'claude-code',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      runtimeBindingDigest: probe.launch.binding,
      configRoot: probe.configRoot,
    }
    const callNative = (command: Record<string, unknown>) => service.call({ command, installation })

    await assert.rejects(
      service.call({ command: { action: 'native.capabilities' }, installation: { id: 'claude-code', entry: probe.entry, version: probe.provider.version, runtimeBindingDigest: probe.launch.binding } }),
      /instance binding changed/,
    )
    await assert.rejects(
      service.call({ command: { action: 'native.capabilities' }, installation: { id: 'claude-code', entry: probe.entry, target: probe.target, version: probe.provider.version } }),
      /instance binding changed/,
    )
    await assert.rejects(
      service.call({ command: { action: 'native.capabilities' }, installation: { ...installation, configRoot: join(root, 'other-config-root') } }),
      /instance binding changed/,
    )

    const { capabilities } = await callNative({ action: 'native.capabilities' })
    assert.equal(capabilities.operations.list, true)
    assert.equal(capabilities.operations.history, true)
    assert.equal(capabilities.operations.send, true)
    assert.equal(capabilities.operations.cancel, true)
    assert.equal(capabilities.operations.rename, false)
    assert.equal(capabilities.operations.delete, false)
    assert.equal(capabilities.operations.respond, false)
    assert.equal(capabilities.operations.changes, false)

    await assert.rejects(callNative({ action: 'native.rename', sessionId: randomUUID(), name: 'x' }), /无原生重命名/)
    await assert.rejects(callNative({ action: 'native.delete', sessionId: randomUUID() }), /无原生删除/)
    await assert.rejects(callNative({ action: 'native.respond', sessionId: randomUUID(), requestId: 'r1', response: { decision: 'allow' } }), /不支持实时权限审批/)
    await assert.rejects(callNative({ action: 'native.changes', sessionId: randomUUID() }), /不通过 Git 推断/)

    const created = await callNative({ action: 'native.create', cwd: workspaceDir, parameters: { model: 'sonnet' } })
    const sessionId = created.session.id as string
    assert.equal(created.connection, 'connected')

    await callNative({ action: 'native.send', sessionId, message: 'Hello Claude' })
    let snap = await callNative({ action: 'native.read', sessionId })
    for (let i = 0; i < 60 && snap.session.status === 'active'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      snap = await callNative({ action: 'native.read', sessionId })
    }
    assert.equal(snap.session.status, 'idle')
    const turn1AssistantItems = snap.items.filter((item: { kind: string; text: string }) => item.kind === 'assistant' && item.text.includes('Reply: Hello Claude'))
    assert.equal(turn1AssistantItems.length, 1, 'turn must produce exactly one assistant item without duplicating result event')
    assert.ok(snap.items.some((item: { kind: string; text: string }) => item.kind === 'reasoning' && item.text.includes('Checking context')))

    const largePrompt = 'Large-turn-' + 'x'.repeat(50 * 1024)
    await callNative({ action: 'native.send', sessionId, message: largePrompt })
    snap = await callNative({ action: 'native.read', sessionId })
    for (let i = 0; i < 60 && snap.session.status === 'active'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      snap = await callNative({ action: 'native.read', sessionId })
    }
    assert.equal(snap.session.status, 'idle')
    const recorded = (await readFile(recordFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(recorded[0].args.includes('--session-id'))
    assert.equal(recorded[0].args.includes('Hello Claude'), false, 'prompt must be passed via stdin rather than argv')
    assert.equal(recorded[0].prompt, 'Hello Claude')
    assert.ok(recorded[1].args.includes('--resume'))
    assert.equal(recorded[1].prompt.length, largePrompt.length, 'large prompt (> 64 KiB) must pass cleanly via stdin')

    const listed = await callNative({ action: 'native.list', cwd: workspaceDir })
    assert.ok(listed.sessions.some((s: { id: string }) => s.id === sessionId))
    const history = await callNative({ action: 'native.history', sessionId, cwd: workspaceDir })
    assert.ok(history.items.some((item: { kind: string; text: string }) => item.kind === 'user' && item.text === 'Hello Claude'))

    await callNative({ action: 'native.send', sessionId, message: '__FAIL_SECRET__' })
    snap = await callNative({ action: 'native.read', sessionId })
    for (let i = 0; i < 60 && snap.session.status === 'active'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      snap = await callNative({ action: 'native.read', sessionId })
    }
    assert.equal(snap.session.status, 'idle')
    assert.ok(snap.error && !snap.error.includes('sk-ant-super-secret'), 'raw stderr credentials must never leak')

    await callNative({ action: 'native.send', sessionId, message: '__SLEEP__' })
    await waitFor(
      async () => (await readFile(recordFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { prompt?: string }),
      entries => entries.some(entry => typeof entry.prompt === 'string' && entry.prompt.includes('__SLEEP__')),
      'fake claude cli received __SLEEP__ turn',
    )
    const cancelled = await callNative({ action: 'native.cancel', sessionId })
    assert.equal(cancelled.accepted, true)
    snap = await callNative({ action: 'native.read', sessionId })
    assert.equal(snap.session.status, 'idle')

    const afterCancelSend = await callNative({ action: 'native.send', sessionId, message: 'After cancel immediate send' })
    assert.equal(afterCancelSend.accepted, true)
    snap = await callNative({ action: 'native.read', sessionId })
    for (let i = 0; i < 60 && snap.session.status === 'active'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      snap = await callNative({ action: 'native.read', sessionId })
    }
    assert.equal(snap.session.status, 'idle')
    assert.ok(snap.items.some((item: { kind: string; text: string }) => item.kind === 'assistant' && item.text.includes('Reply: After cancel immediate send')))

    await writeFile(join(configRoot, 'settings.json'), '{broken-json')
    await assert.rejects(callNative({ action: 'native.options' }), /格式损坏/)
    await rm(join(configRoot, 'settings.json'), { force: true })

    const projDir = join(configRoot, 'projects', encodeClaudeProjectCwd(workspaceDir))
    const corruptId = randomUUID()
    await writeFile(join(projDir, `${corruptId}.jsonl`), '{"type":"user"}\n{corrupt-json\n')
    await assert.rejects(callNative({ action: 'native.history', sessionId: corruptId, cwd: workspaceDir }), /格式损坏/)

    const realTarget = join(root, 'outside.jsonl')
    await writeFile(realTarget, '{"type":"user","message":{"role":"user","content":"hi"}}\n')
    const symlinkId = randomUUID()
    await symlink(realTarget, join(projDir, `${symlinkId}.jsonl`))
    await assert.rejects(callNative({ action: 'native.history', sessionId: symlinkId, cwd: workspaceDir }), /符号链接/)

    const resumedDirect = new ClaudeCodeNativeSessions(claudeBin, configRoot, [], { ...process.env, CLAUDE_CONFIG_DIR: configRoot })
    try {
      const [r1, r2] = await Promise.all([
        resumedDirect.call({ action: 'native.resume', sessionId, cwd: workspaceDir }),
        resumedDirect.call({ action: 'native.resume', sessionId, cwd: workspaceDir }),
      ])
      assert.equal(r1.session.id, sessionId)
      assert.equal(r2.session.id, sessionId)
      assert.equal(r1.connection, 'connected')
    } finally {
      await resumedDirect.dispose()
    }

    const boundedNative = new ClaudeCodeNativeSessions(claudeBin, configRoot, [], { ...process.env, CLAUDE_CONFIG_DIR: configRoot })
    try {
      for (let i = 0; i < 100; i++) {
        await boundedNative.call({ action: 'native.create', cwd: workspaceDir })
      }
      await assert.rejects(
        boundedNative.call({ action: 'native.resume', sessionId, cwd: workspaceDir }),
        /native session limit reached/,
      )
    } finally {
      await boundedNative.dispose()
    }

    const overflowBin = join(binDir, 'claude-overflow.mjs')
    await writeFile(overflowBin, `#!/usr/bin/env node
process.stdout.on('error', () => process.exit(0))
const payload = 'A'.repeat(1200 * 1024) + '\\n' + JSON.stringify({ type: 'assistant', message: { id: 'after-overflow', content: [{ type: 'text', text: 'MUST_NOT_PROCESS' }] } }) + '\\n'
process.stdout.end(payload)
`)
    await chmod(overflowBin, 0o755)
    const overflowNative = new ClaudeCodeNativeSessions(process.execPath, configRoot, [overflowBin], { ...process.env, CLAUDE_CONFIG_DIR: configRoot })
    try {
      const createdOverflow = await overflowNative.call({ action: 'native.create', cwd: workspaceDir })
      const overflowSid = createdOverflow.session.id as string
      await overflowNative.call({ action: 'native.send', sessionId: overflowSid, message: 'trigger overflow' })
      let overSnap = await overflowNative.call({ action: 'native.read', sessionId: overflowSid })
      for (let i = 0; i < 60 && overSnap.session.status === 'active'; i++) {
        await new Promise(resolve => setTimeout(resolve, 25))
        overSnap = await overflowNative.call({ action: 'native.read', sessionId: overflowSid })
      }
      assert.equal(overSnap.session.status, 'idle')
      assert.match(String(overSnap.error ?? ''), /超过 1 MiB 上限/)
      assert.equal(
        overSnap.items.some((item: { text: string }) => item.text.includes('MUST_NOT_PROCESS')),
        false,
        'overflowed stream must not parse subsequent chunks',
      )
    } finally {
      await overflowNative.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Claude Code work.bootstrap restricted preparation uses --strict-mcp-config + --tools "", cleans up temp MCP config, and returns manual-required on headless Linux', {
  category: 'unit',
  reason: 'Verifies work.capabilities, context.capabilities, journaled work.bootstrap.{create,inspect,send,open,abort} with a real loopback preparationReader, strict CLI isolation flags, temp MCP cleanup, and headless Linux manual-required terminal handoff.',
  timeout: 45_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-work-')))
  const observed = observedTestContext('claude-work-test')
  const ctx = observed.context
  let reader: Awaited<ReturnType<typeof preparationReader>> | undefined
  try {
    const binDir = join(root, 'bin')
    const configRoot = join(root, 'claude-config')
    const workspaceDir = join(root, 'workspace')
    const recordFile = join(root, 'work-invocations.jsonl')
    await mkdir(binDir, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })
    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }, null, 2))

    const claudeBin = await makeFakeClaudeCli(binDir, { version: '2.1.12', recordFile })
    const headlessEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DISPLAY: '',
      WAYLAND_DISPLAY: '',
      ICODE_CLAUDE_COMMAND: claudeBin,
      CLAUDE_CONFIG_DIR: configRoot,
      NO_PROXY: 'corp.internal',
    }
    const service = await mountPackedClaudeAdapter(ctx, root, headlessEnv, {
      startTerminal: (invocation, options) => startLocalTerminal(invocation, {
        ...options, resolveEnvironment: async () => Object.fromEntries(Object.entries(headlessEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      }, 'linux'),
    })
    const probe = await service.call({ action: 'adapter.probe' })
    const installation = {
      id: 'claude-code',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      runtimeBindingDigest: probe.launch.binding,
    }
    const callExec = (command: Record<string, unknown>, callPlugin?: CallClientPlugin) =>
      service.call({ command, installation }, callPlugin, executionCaller)
    const callMgmt = (command: Record<string, unknown>, callPlugin?: CallClientPlugin) =>
      service.call({ command, installation }, callPlugin, managementCaller)

    const workCaps = await callMgmt({ action: 'work.capabilities', sharedSkills: true })
    assert.equal(workCaps.status, 'supported')
    assert.equal(workCaps.nativePreparation, true)
    assert.equal(workCaps.sharedSkills.status, 'available')

    const ctxCaps = await callExec({ action: 'context.capabilities' })
    assert.deepEqual(ctxCaps, {
      contextPackage: true,
      mechanism: 'business-cli',
      nativeImport: false,
      automaticLoading: false,
      confirmation: 'business-cli-read-confirmation',
      nativePreparation: true,
    })

    const preflight = await callExec({
      action: 'work.preflight',
      plan: {
        contractVersion: 1,
        cwd: workspaceDir,
        mode: 'new',
        configuration: { role: 'default', model: 'sonnet' },
        invocationContext: JSON.stringify({ requestId: 'req-1', componentId: 'team-collaboration' }),
        bootstrap: true,
      },
    })
    assert.equal(preflight.status, 'ready')

    let confirmed = false
    let bound = false
    reader = await preparationReader(async op => {
      if (op.operation === 'bind') {
        bound = true
        return {
          mode: 'inline',
          materials: [{ id: 'task-brief', bytes: 12, mediaType: 'text/plain', required: true }],
          pages: [{ materialId: 'task-brief', content: 'Task details', acknowledge: 'ack-token-1' }],
        }
      }
      if (op.operation === 'confirm') {
        assert.equal(op.acknowledgements?.['task-brief'], 'ack-token-1')
        confirmed = true
        return { context: 'loaded' }
      }
      throw new Error('Unexpected read op')
    }, { status: () => ({ requiresConfirmation: true, confirmed, bound, requiredMaterialIds: ['task-brief'] }) })

    const preparation = {
      key: hash(['prep-key-1']),
      digest: hash(['prep-digest-1']),
      cwd: workspaceDir,
      role: 'default',
      model: 'sonnet',
      proof: preflight.configurationProof,
    }

    const beforeCreate = await callExec({ action: 'work.bootstrap.inspect', preparation })
    assert.equal(beforeCreate.stage, 'not-created')

    const created = await callExec({
      action: 'work.bootstrap.create',
      preparation,
      reader: reader.endpoint,
    })
    assert.equal(created.stage, 'created')
    assert.equal(typeof created.sessionId, 'string')

    const verifiedPrep = await callExec({
      action: 'context.verify-preparation-session',
      native: { sessionId: created.sessionId, cwd: workspaceDir },
    })
    assert.deepEqual(verifiedPrep, { verified: true })
    const verifiedCtx = await callExec({
      action: 'context.verify-session',
      native: { sessionId: created.sessionId, cwd: workspaceDir },
    })
    assert.deepEqual(verifiedCtx, { verified: true })
    await assert.rejects(
      callExec({ action: 'context.verify-preparation-session', native: { sessionId: randomUUID(), cwd: workspaceDir } }),
      /Context reader requires/,
    )

    const sent = await callExec({
      action: 'work.bootstrap.send',
      preparation,
      prompt: '请核对固定业务上下文并确认',
    })
    assert.equal(sent.stage, 'prepared')
    assert.equal(sent.sessionId, created.sessionId)
    assert.equal(confirmed, true, 'fake claude must have confirmed via loopback MCP reader')

    const recorded = JSON.parse((await readFile(recordFile, 'utf8')).trim())
    assert.ok(recorded.args.includes('--strict-mcp-config'))
    assert.ok(recorded.args.includes('--mcp-config'))
    const toolsIdx = recorded.args.indexOf('--tools')
    assert.ok(toolsIdx >= 0 && recorded.args[toolsIdx + 1] === '', '--tools must be set to empty string')
    const allowedIdx = recorded.args.indexOf('--allowedTools')
    assert.ok(allowedIdx >= 0 && recorded.args[allowedIdx + 1] === 'mcp__teams_fixed_context__read_fixed_context')
    assert.ok(recorded.args.includes('--append-system-prompt'))
    assert.equal(recorded.args.includes('请核对固定业务上下文并确认'), false, 'preparation prompt must be sent via stdin')
    assert.equal(recorded.prompt, '请核对固定业务上下文并确认')
    assert.ok(recorded.noProxy.includes('127.0.0.1') && recorded.noProxy.includes('localhost') && recorded.noProxy.includes('corp.internal'))
    assert.deepEqual(Object.keys(recorded.mcpConfig.mcpServers), ['teams_fixed_context'])
    assert.equal(recorded.mcpConfig.mcpServers.teams_fixed_context.url, reader.endpoint.url)
    assert.equal(recorded.mcpConfig.mcpServers.teams_fixed_context.headers.Authorization, `Bearer ${reader.endpoint.token}`)

    await assert.rejects(lstat(recorded.mcpConfigPath), { code: 'ENOENT' })

    const opened = await callExec({
      action: 'work.bootstrap.open',
      preparation,
    })
    assert.equal(opened.stage, 'prepared', 'manual-required handoff must keep stage as prepared rather than opened')
    assert.equal(opened.sessionId, created.sessionId)
    assert.equal(opened.handoff.kind, 'manual-required')
    assert.ok(opened.handoff.instructions.includes('--resume'))
    assert.ok(opened.handoff.instructions.includes(created.sessionId))
    assert.ok(opened.handoff.message.includes('Claude Code'))
    const inspectedAfterManual = await callExec({ action: 'work.bootstrap.inspect', preparation })
    assert.equal(inspectedAfterManual.stage, 'prepared')

    const reviewed = await callExec({
      action: 'work.bootstrap.review',
      preparation,
    })
    assert.equal(reviewed.review, 'manual-required')
    assert.equal(reviewed.handoff.kind, 'manual-required')

    const directOpen = await callExec({
      action: 'work.bootstrap.direct-open',
      preparation: { ...preparation, sessionId: created.sessionId },
      invocation: {
        ICODE_TEAMS_CLI: claudeBin,
        ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ requestId: 'req-1', componentId: 'team-collaboration' }),
      },
    })
    assert.equal(directOpen.stage, 'prepared')
    assert.equal(directOpen.handoff.kind, 'manual-required')

    const singlePreview = await callMgmt({
      action: 'work.preview',
      native: { sessionId: created.sessionId, cwd: workspaceDir },
    })
    assert.equal(singlePreview.available, true)
    assert.equal(singlePreview.state, 'restorable')

    const batchPreview = await callMgmt({
      action: 'work.preview',
      natives: [
        { sessionId: created.sessionId, cwd: workspaceDir },
        { sessionId: randomUUID(), cwd: workspaceDir },
      ],
    })
    assert.equal(batchPreview.length, 2)
    assert.equal(batchPreview[0].available, true)
    assert.equal(batchPreview[1].available, false)

    const analysisDir = join(root,'analysis')
    await mkdir(analysisDir)
    await writeFile(analysisDir+'.ready','')
    const analysis = await callMgmt({action:'work.analysis.run',cwd:analysisDir,model:'sonnet',prompt:'inspect',review:'verify'})
    assert.equal(typeof analysis, 'string')
    const invocation = JSON.parse((await readFile(recordFile,'utf8')).trim().split('\n').at(-1)!)
    assert.deepEqual(invocation.args.slice(-14), [
      '--model','sonnet','--tools','Read,Grep,Glob','--allowedTools','Read,Grep,Glob',
      '--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--permission-mode','dontAsk','--output-format','text',
      'inspect\nverify',
    ])
    await assert.rejects(lstat(analysisDir+'.running'),{code:'ENOENT'})

    const aborted = await callExec({ action: 'work.bootstrap.abort', preparation })
    assert.equal(aborted.status, 'released')
  } finally {
    await reader?.close()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Claude Code adapter enforces P0/P1 security & reliability regressions: large cli.js shim, caller/installation gating, fail-closed configs, auth env, builtin skill integrity, and session identity', {
  category: 'unit',
  reason: 'Regression coverage for PR #1241 P0/P1 fixes: >100 KiB cli.js shebang readFirstLine, caller allowlist & installation binding checks, corrupt/large settings.json & .claude.json fail-closed handling, auth-management runtimeEnv propagation, terminal open stage & agent-management dataDir, builtin skill disk verification, and session cwd/source checks.',
  timeout: 45_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-regressions-')))
  const observed = observedTestContext('claude-regressions-test')
  const ctx = observed.context
  try {
    const npmDir = join(root, 'npm-global')
    const pkgDir = join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code')
    await mkdir(pkgDir, { recursive: true })
    const largeCliJs = join(pkgDir, 'cli.js')
    const padding = '// ' + 'a'.repeat(120 * 1024) + '\n'
    await writeFile(
      largeCliJs,
      `#!/usr/bin/env node\n${padding}if (process.argv.includes('--version')) { console.log('2.1.12 (Claude Code)'); process.exit(0); }\n`,
      { mode: 0o755 },
    )
    await chmod(largeCliJs, 0o755)
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code',
      version: '2.1.12',
      bin: { claude: 'cli.js' },
    }))
    const localNode = join(npmDir, 'node.exe')
    await writeFile(localNode, 'fake-node-binary')
    const cmdShimPath = join(npmDir, 'claude.cmd')
    const cmdShim = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
    ].join('\r\n') + '\r\n'
    await writeFile(cmdShimPath, cmdShim)

    const winResolved = await resolveClaudeLaunch(cmdShimPath, cmdShimPath, process.env, 'win32')
    assert.equal(winResolved.command, localNode)
    assert.deepEqual(winResolved.args, [largeCliJs])

    const symlinkBin = join(root, 'claude-symlink')
    await symlink(largeCliJs, symlinkBin)
    const symlinkProbe = await probeClaudeCode({ ...process.env, ICODE_CLAUDE_COMMAND: symlinkBin, CLAUDE_CONFIG_DIR: join(root, 'probe-cfg') })
    assert.equal(symlinkProbe.provider.health, 'healthy')
    assert.equal(symlinkProbe.provider.version, '2.1.12')
    assert.equal(symlinkProbe.target, largeCliJs)

    const binDir = join(root, 'bin')
    const configRoot = join(root, 'claude-config')
    const workspaceDir = join(root, 'workspace')
    const otherDir = join(root, 'other-workspace')
    const homeDir = join(root, 'home')
    const pluginDataDir = join(root, 'plugins', 'agent-adapter-claude-code', 'data')
    await mkdir(binDir, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(otherDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(pluginDataDir, { recursive: true })
    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }, null, 2))

    const claudeBin = await makeFakeClaudeCli(binDir, { version: '2.1.12' })
    const terminalCalls: Array<{ invocation: any; options: any }> = []
    const fakeStartTerminal: typeof startLocalTerminal = async (invocation, options) => {
      terminalCalls.push({ invocation, options })
      return { terminal: 'mock', message: 'Terminal started' }
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      ICODE_CLAUDE_COMMAND: claudeBin,
      CLAUDE_CONFIG_DIR: configRoot,
    }
    const service = await mountPackedClaudeAdapter(ctx, root, env, { dataDir: pluginDataDir, startTerminal: fakeStartTerminal })
    const probe = await service.call({ action: 'adapter.probe' })
    const installation = {
      id: 'claude-code',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      runtimeBindingDigest: probe.launch.binding,
    }

    await assert.rejects(
      service.call({ command: { action: 'work.preflight', plan: {} }, installation }),
      /restricted to the execution coordinator/,
    )
    await assert.rejects(
      service.call({ command: { action: 'work.preflight', plan: {} }, installation }, undefined, { componentId: 'untrusted-plugin' }),
      /restricted to the execution coordinator/,
    )
    await assert.rejects(
      service.call({ command: { action: 'work.start', plan: {} }, installation }, undefined, managementCaller),
      /restricted to the execution coordinator/,
    )
    await assert.rejects(
      service.call({ command: { action: 'context.capabilities' }, installation }, undefined, managementCaller),
      /restricted to the execution coordinator/,
    )
    await assert.rejects(
      service.call({ command: { action: 'work.invocation.adopt', native: {}, invocation: {} }, installation }, undefined, managementCaller),
      /restricted to the execution coordinator/,
    )
    await assert.rejects(
      service.call(
        { command: { action: 'work.defaults' }, installation: { ...installation, entry: '/forged/claude' } },
        undefined,
        managementCaller,
      ),
      /instance binding changed/,
    )
    await assert.rejects(
      service.call(
        { command: { action: 'work.defaults' }, installation: { ...installation, configRoot: join(root, 'forged-config-root') } },
        undefined,
        managementCaller,
      ),
      /instance binding changed/,
    )
    const defaultsOk = await service.call({ command: { action: 'work.defaults' }, installation }, undefined, managementCaller)
    assert.equal(defaultsOk.model, 'sonnet')

    for (const badModel of ['--dangerously-skip-permissions', '-m', 'claude sonnet', 'claude\n2', 'm'.repeat(129)]) {
      await assert.rejects(
        service.call(
          {
            command: {
              action: 'work.preflight',
              plan: {
                contractVersion: 1,
                cwd: workspaceDir,
                mode: 'new',
                configuration: { role: 'default', model: badModel },
                invocationContext: JSON.stringify({ requestId: 'req-bad-model', componentId: 'team-collaboration' }),
              },
            },
            installation,
          },
          undefined,
          executionCaller,
        ),
        /Invalid Claude Code model identifier/,
      )
    }
    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.preflight',
            plan: {
              contractVersion: 1,
              cwd: workspaceDir,
              mode: 'new',
              sessionId: 'not-a-uuid',
              configuration: { role: 'default', model: 'sonnet' },
              invocationContext: JSON.stringify({ requestId: 'req-bad-sid', componentId: 'team-collaboration' }),
            },
          },
          installation,
        },
        undefined,
        executionCaller,
      ),
      /Invalid Claude Code session identity/,
    )
    const presetNewUuid = randomUUID()
    for (const action of ['work.preflight', 'work.start'] as const) {
      await assert.rejects(
        service.call(
          {
            command: {
              action,
              plan: {
                contractVersion: 1,
                cwd: workspaceDir,
                mode: 'new',
                sessionId: presetNewUuid,
                configuration: { role: 'default', model: 'sonnet' },
                invocationContext: JSON.stringify({ requestId: 'req-new-sid', componentId: 'team-collaboration' }),
              },
            },
            installation,
          },
          undefined,
          executionCaller,
        ),
        /不允许指定已有 sessionId/,
      )
    }
    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.session.resume',
            native: { adapterId: 'claude-code', instanceId: 'wrong-instance', environment: 'local', sessionId: randomUUID(), cwd: workspaceDir },
          },
          installation,
        },
        undefined,
        managementCaller,
      ),
      /Invalid reported Claude Code native session/,
    )

    const corruptSettingsText = '{corrupt-settings-json'
    const corruptMcpText = '{corrupt-claude-json'
    await writeFile(join(configRoot, 'settings.json'), corruptSettingsText)
    await writeFile(join(configRoot, '.claude.json'), corruptMcpText)

    const corruptModelList = (await service.call({ action: 'configuration.list', category: 'model' })).configuration
    assert.equal(corruptModelList.files[0].readOnly, true)
    assert.equal(corruptModelList.files[0].newFile, undefined)
    assert.ok(corruptModelList.files[0].readOnlyReason.includes('只读保护'))
    assert.ok(corruptModelList.diagnostics.length > 0)
    const corruptModelDoc = (await service.call({ action: 'configuration.read', category: 'model', binding: corruptModelList.binding, key: corruptModelList.files[0].key })).document
    assert.equal(corruptModelDoc.readOnly, true)
    await assert.rejects(
      service.call({
        action: 'configuration.save',
        category: 'model',
        binding: corruptModelList.binding,
        key: corruptModelDoc.key,
        content: '{"model":"opus"}\n',
        expectedRevision: corruptModelDoc.revision,
      }),
      /只读保护|只读/,
    )
    assert.equal(await readFile(join(configRoot, 'settings.json'), 'utf8'), corruptSettingsText, 'corrupt settings.json must never be overwritten')

    const corruptMcpList = (await service.call({ action: 'configuration.list', category: 'mcp' })).configuration
    assert.equal(corruptMcpList.files[0].readOnly, true)
    assert.equal(corruptMcpList.files[0].newFile, undefined)
    assert.ok(corruptMcpList.files[0].readOnlyReason.includes('只读保护'))
    const corruptMcpDoc = (await service.call({ action: 'configuration.read', category: 'mcp', binding: corruptMcpList.binding, key: corruptMcpList.files[0].key })).document
    await assert.rejects(
      service.call({
        action: 'configuration.save',
        category: 'mcp',
        binding: corruptMcpList.binding,
        key: corruptMcpDoc.key,
        content: '{"mcpServers":{}}\n',
        expectedRevision: corruptMcpDoc.revision,
      }),
      /只读保护|只读/,
    )
    assert.equal(await readFile(join(configRoot, '.claude.json'), 'utf8'), corruptMcpText, 'corrupt .claude.json must never be overwritten')

    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }, null, 2))
    const largeClaudeJson = JSON.stringify({
      projects: { '/big/history': { notes: 'h'.repeat(320 * 1024) } },
      mcpServers: { demo: { type: 'stdio', command: 'npx', args: ['-y', 'demo'] } },
    }, null, 2) + '\n'
    await writeFile(join(configRoot, '.claude.json'), largeClaudeJson)
    const largeMcpList = (await service.call({ action: 'configuration.list', category: 'mcp' })).configuration
    assert.equal(largeMcpList.files[0].readOnly, undefined)
    assert.ok(largeMcpList.resources.mcp.some((item: { name: string }) => item.name === 'demo'))

    assert.deepEqual(await resolveTeamsAuthEnvironment(undefined), {})
    assert.deepEqual(
      await resolveTeamsAuthEnvironment(async () => { throw new Error('bundle auth-management is not loaded') }),
      {},
    )
    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => { throw Object.assign(new Error('did not declare dependency auth-management'), { code: 'UNDECLARED_DEPENDENCY' }) }),
      /did not declare dependency/,
    )
    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => { throw new Error('keyring locked') }),
      /keyring locked/,
    )

    const authCallPlugin: CallClientPlugin = async (componentId, command) => {
      if (componentId === 'auth-management' && (command as { action?: string }).action === 'resolve-env') {
        return { env: { ICODE_TEAMS_AUTH_TOKEN: 'tok-abc-123' } }
      }
      if (componentId === 'account-access' && (command as { action?: string }).action === 'request-identity') {
        return { contractVersion: 1, subject: 'user-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
      }
      throw new Error(`Unexpected plugin call: ${componentId}`)
    }

    const missingPin = {
      componentId: 'skill-demo-builtin',
      name: 'demo-builtin',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      contentSha256: 'b'.repeat(64),
      directory: join(homeDir, '.agents', 'skills', 'demo-builtin'),
      files: [{ path: 'SKILL.md', sha256: 'b'.repeat(64), executable: false }],
    }
    const missingSkillPreflight = await service.call(
      {
        command: {
          action: 'work.preflight',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'new',
            configuration: { role: 'default', model: 'sonnet' },
            invocationContext: JSON.stringify({ requestId: 'req-skill', componentId: 'team-collaboration' }),
            builtinSkills: [missingPin],
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(missingSkillPreflight.status, 'skill-unavailable')
    assert.equal(missingSkillPreflight.code, 'skill-unavailable')

    const realSkillSrc = join(root, 'real-skill-src')
    await mkdir(realSkillSrc, { recursive: true })
    await writeFile(join(realSkillSrc, 'SKILL.md'), '# Fake skill\n')
    await mkdir(join(homeDir, '.agents', 'skills'), { recursive: true })
    await symlink(realSkillSrc, join(homeDir, '.agents', 'skills', 'demo-builtin'))
    const symlinkSkillPreflight = await service.call(
      {
        command: {
          action: 'work.preflight',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'new',
            configuration: { role: 'default', model: 'sonnet' },
            invocationContext: JSON.stringify({ requestId: 'req-skill-sym', componentId: 'team-collaboration' }),
            builtinSkills: [missingPin],
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(symlinkSkillPreflight.status, 'skill-unavailable')

    assert.equal(
      resolveAgentManagementDataDir(pluginDataDir),
      join(root, 'plugins', 'agent-management', 'data'),
    )
    const started = await service.call(
      {
        command: {
          action: 'work.start',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'new',
            configuration: { role: 'default', model: 'sonnet' },
            invocationContext: JSON.stringify({ requestId: 'req-auth-1', componentId: 'team-collaboration' }),
            cliCommand: claudeBin,
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(started.status, 'requested')
    assert.equal(terminalCalls.length, 1)
    assert.equal(terminalCalls[0]!.invocation.environment.ICODE_TEAMS_AUTH_TOKEN, 'tok-abc-123')
    assert.equal(terminalCalls[0]!.options.dataDir, join(root, 'plugins', 'agent-management', 'data'))

    const sessionUuid = randomUUID()
    const projDir = join(configRoot, 'projects', encodeClaudeProjectCwd(workspaceDir))
    await mkdir(projDir, { recursive: true })
    await writeFile(
      join(projDir, `${sessionUuid}.jsonl`),
      JSON.stringify({ type: 'user', uuid: 'u1', sessionId: sessionUuid, cwd: workspaceDir, message: { role: 'user', content: 'hi' } }) + '\n',
    )
    const mismatchPreview = await service.call(
      { command: { action: 'work.preview', native: { sessionId: sessionUuid, cwd: otherDir } }, installation },
      authCallPlugin,
      managementCaller,
    )
    assert.equal(mismatchPreview.available, false)
    assert.match(mismatchPreview.reason, /目录与记录不一致/)

    await assert.rejects(
      service.call(
        { command: { action: 'work.session.configuration', native: { sessionId: sessionUuid, cwd: otherDir } }, installation },
        authCallPlugin,
        managementCaller,
      ),
      /目录与原记录不一致/,
    )

    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.invocation.adopt',
            native: { sessionId: sessionUuid, cwd: workspaceDir },
            invocation: {
              ICODE_TEAMS_CLI: claudeBin,
              ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-adopt', componentId: 'team-collaboration' }),
            },
          },
          installation,
        },
        authCallPlugin,
        executionCaller,
      ),
      /requires ICODE_TEAMS_INVOCATION_CONTEXT/,
    )

    const makeClaudeAdoptContext = (overrides: { subject?: string; projectId?: string; requestId?: string; sessionId?: string } = {}) => JSON.stringify({
      contractVersion: 1,
      componentId: 'team-collaboration',
      scope: { projectId: overrides.projectId ?? 'proj-1' },
      authority: { subject: overrides.subject ?? 'user-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) },
      source: {
        sessionId: overrides.sessionId ?? sessionUuid,
        cwd: workspaceDir,
        owner: { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' },
      },
      locator: { requestId: overrides.requestId ?? 'req-adopt', componentId: 'team-collaboration' },
    })

    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.invocation.adopt',
            native: { sessionId: sessionUuid, cwd: workspaceDir },
            invocation: {
              ICODE_TEAMS_CLI: claudeBin,
              ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-adopt', componentId: 'team-collaboration' }),
              ICODE_TEAMS_INVOCATION_CONTEXT: makeClaudeAdoptContext({ subject: 'different-user' }),
            },
          },
          installation,
        },
        authCallPlugin,
        executionCaller,
      ),
      /account or service changed/,
    )

    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.invocation.adopt',
            native: { sessionId: sessionUuid, cwd: workspaceDir },
            invocation: {
              ICODE_TEAMS_CLI: claudeBin,
              ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-adopt', componentId: 'team-collaboration' }),
              ICODE_TEAMS_INVOCATION_CONTEXT: makeClaudeAdoptContext({ sessionId: randomUUID() }),
            },
          },
          installation,
        },
        authCallPlugin,
        executionCaller,
      ),
      /belongs to a different Claude Code native session/,
    )

    const adoptUuid = randomUUID()
    await writeFile(
      join(projDir, `${adoptUuid}.jsonl`),
      JSON.stringify({ type: 'user', uuid: 'u-adopt', sessionId: adoptUuid, cwd: workspaceDir, message: { role: 'user', content: 'hi' } }) + '\n',
    )
    const validAdoptInv = {
      ICODE_TEAMS_CLI: claudeBin,
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-adopt-ok', componentId: 'team-collaboration' }),
      ICODE_TEAMS_INVOCATION_CONTEXT: makeClaudeAdoptContext({ sessionId: adoptUuid, requestId: 'req-adopt-ok' }),
    }
    const adoptedOk = await service.call(
      { command: { action: 'work.invocation.adopt', native: { sessionId: adoptUuid, cwd: workspaceDir }, invocation: validAdoptInv }, installation },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(adoptedOk.adopted, true)
    const adoptedIdempotent = await service.call(
      { command: { action: 'work.invocation.adopt', native: { sessionId: adoptUuid, cwd: workspaceDir }, invocation: validAdoptInv }, installation },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(adoptedIdempotent.adopted, true)
    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.invocation.adopt',
            native: { sessionId: adoptUuid, cwd: workspaceDir },
            invocation: {
              ICODE_TEAMS_CLI: claudeBin,
              ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-adopt-conflict', componentId: 'team-collaboration' }),
              ICODE_TEAMS_INVOCATION_CONTEXT: makeClaudeAdoptContext({ sessionId: adoptUuid, requestId: 'req-adopt-conflict' }),
            },
          },
          installation,
        },
        authCallPlugin,
        executionCaller,
      ),
      /exact original locator|different original work scope/,
    )
    await assert.rejects(
      service.call(
        {
          command: {
            action: 'work.invocation.adopt',
            native: { sessionId: adoptUuid, cwd: workspaceDir },
            invocation: {
              ICODE_TEAMS_CLI: claudeBin,
              ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-adopt-ok', componentId: 'team-collaboration' }),
              ICODE_TEAMS_INVOCATION_CONTEXT: makeClaudeAdoptContext({ sessionId: adoptUuid, requestId: 'req-adopt-ok', projectId: 'proj-other' }),
            },
          },
          installation,
        },
        authCallPlugin,
        executionCaller,
      ),
      /different original work scope/,
    )

    const preflightForDirect = await service.call(
      {
        command: {
          action: 'work.preflight',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'resume',
            sessionId: sessionUuid,
            configuration: { role: 'default', model: 'sonnet' },
            invocationContext: JSON.stringify({ requestId: 'req-direct', componentId: 'team-collaboration' }),
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    const directOpened = await service.call(
      {
        command: {
          action: 'work.bootstrap.direct-open',
          preparation: {
            key: hash(['direct-key']),
            digest: hash(['direct-digest']),
            cwd: workspaceDir,
            role: 'default',
            model: 'sonnet',
            sessionId: sessionUuid,
            proof: preflightForDirect.configurationProof,
          },
          invocation: {
            ICODE_TEAMS_CLI: claudeBin,
            ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ requestId: 'req-direct', componentId: 'team-collaboration' }),
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(directOpened.stage, 'opened')
    assert.equal(directOpened.handoff.kind, 'terminal-requested')
    assert.equal(terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_AUTH_TOKEN, 'tok-abc-123')
    assert.ok(terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_CONTEXT_PACKAGE.includes('req-direct'))

    await service.call(
      {
        command: {
          action: 'work.bootstrap.direct-open',
          preparation: {
            key: hash(['direct-key-2']),
            digest: hash(['direct-digest-2']),
            cwd: workspaceDir,
            role: 'default',
            model: 'sonnet',
            sessionId: sessionUuid,
            proof: preflightForDirect.configurationProof,
          },
          invocation: {
            ICODE_TEAMS_CLI: claudeBin,
            ICODE_TEAMS_CONTEXT_PACKAGE: JSON.stringify({ requestId: 'req-direct-override', componentId: 'team-collaboration' }),
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.ok(
      terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_CONTEXT_PACKAGE.includes('req-direct'),
      'openTerminalForSession must inject bound effectiveInvocationEnv rather than raw override invocation',
    )
    assert.equal(
      terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_CONTEXT_PACKAGE.includes('req-direct-override'),
      false,
    )

    const reviewPrep = {
      key: hash(['review-key']),
      digest: hash(['review-digest']),
      cwd: workspaceDir,
      role: 'default',
      model: 'sonnet',
      sessionId: sessionUuid,
      proof: preflightForDirect.configurationProof,
    }
    await service.call({ command: { action: 'work.bootstrap.create', preparation: reviewPrep }, installation }, authCallPlugin, executionCaller)
    const reviewJournalFile = join(pluginDataDir, 'claude-code-preparations', hash(reviewPrep.key) + '.json')
    await writeFile(reviewJournalFile, JSON.stringify({
      schemaVersion: 1,
      requestDigest: reviewPrep.digest,
      stage: 'prepared',
      sessionId: sessionUuid,
    }))
    const reviewOpened = await service.call(
      { command: { action: 'work.bootstrap.review', preparation: reviewPrep }, installation },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(reviewOpened.review, 'opened')
    assert.ok(
      terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_CONTEXT_PACKAGE.includes('req-direct'),
      'openTerminalForSession without invocation must fall back to persisted session binding',
    )

    const sessionUuid2 = randomUUID()
    await writeFile(
      join(configRoot, 'projects', encodeClaudeProjectCwd(workspaceDir), `${sessionUuid2}.jsonl`),
      JSON.stringify({ type: 'user', sessionId: sessionUuid2, cwd: workspaceDir, message: { role: 'user', content: 'hi2' } }) + '\n',
    )
    const claudeStartRes = await service.call(
      {
        command: {
          action: 'work.start',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'resume',
            sessionId: sessionUuid2,
            configuration: { role: 'default', model: 'sonnet' },
            configurationProof: preflightForDirect.configurationProof,
            cliCommand: claudeBin,
            invocationContext: JSON.stringify({ requestId: 'req-original-bound', componentId: 'team-collaboration' }),
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(claudeStartRes.status, 'requested')
    assert.equal(claudeStartRes.terminalStatus, 'started')
    assert.equal(claudeStartRes.handoff.kind, 'terminal-requested')
    assert.ok(terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_WORK_CONTEXT.includes('req-original-bound'))

    const claudeResume2 = await service.call(
      {
        command: {
          action: 'work.start',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'resume',
            sessionId: sessionUuid2,
            configuration: { role: 'default', model: 'sonnet' },
            configurationProof: preflightForDirect.configurationProof,
            cliCommand: claudeBin,
            invocationContext: JSON.stringify({ requestId: 'req-second-overwrite', componentId: 'team-collaboration' }),
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(claudeResume2.terminalStatus, 'started')
    assert.ok(
      terminalCalls.at(-1)!.invocation.environment.ICODE_TEAMS_WORK_CONTEXT.includes('req-original-bound'),
      'resume must inject original persisted effectiveInvocationEnv, not overwrite with new invocationContext',
    )

    const callsBeforeDrift = terminalCalls.length
    const claudeDrifted = await service.call(
      {
        command: {
          action: 'work.start',
          plan: {
            contractVersion: 1,
            cwd: workspaceDir,
            mode: 'resume',
            sessionId: sessionUuid2,
            configuration: { role: 'default', model: 'sonnet' },
            configurationProof: { roleFingerprint: 'drifted', modelFingerprint: 'drifted' },
            cliCommand: claudeBin,
            invocationContext: JSON.stringify({ requestId: 'req-drift', componentId: 'team-collaboration' }),
          },
        },
        installation,
      },
      authCallPlugin,
      executionCaller,
    )
    assert.equal(claudeDrifted.status, 'blocked')
    assert.equal(claudeDrifted.code, 'configuration-unavailable')
    assert.equal(terminalCalls.length, callsBeforeDrift, 'drifted configurationProof must not start terminal')

    const cancelFirstTurnBin = join(binDir, 'claude-cancel-first-turn.mjs')
    const firstTurnArgsLog = join(root, 'first-turn-args.jsonl')
    await writeFile(cancelFirstTurnBin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.19 (Claude Code)'); process.exit(0) }
appendFileSync(${JSON.stringify(firstTurnArgsLog)}, JSON.stringify(args) + '\\n')
const chunks = []
process.stdin.on('data', c => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8')
  const sessionId = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : args[args.indexOf('--resume') + 1]
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'sonnet' }))
  if (prompt.includes('CANCEL_FIRST')) {
    process.on('SIGTERM', () => {
      console.log(JSON.stringify({ type: 'assistant', message: { id: 'late-after-cancel', content: [{ type: 'text', text: 'SHOULD_BE_IGNORED' }] } }))
      process.exit(0)
    })
    setTimeout(() => {}, 30000)
    return
  }
  console.log(JSON.stringify({ type: 'assistant', message: { id: 'ok-msg', content: [{ type: 'text', text: 'SECOND_OK' }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'SECOND_OK' }))
})
`)
    await chmod(cancelFirstTurnBin, 0o755)
    const cancelNative = new ClaudeCodeNativeSessions(
      process.execPath,
      configRoot,
      [cancelFirstTurnBin],
      { ...process.env, HOME: homeDir, CLAUDE_CONFIG_DIR: configRoot },
    )
    try {
      const created = await cancelNative.call({ action: 'native.create', cwd: workspaceDir })
      const sid = created.session.id as string
      await cancelNative.call({ action: 'native.send', sessionId: sid, message: 'CANCEL_FIRST' })
      for (let i = 0; i < 40; i++) {
        const logged = await readFile(firstTurnArgsLog, 'utf8').catch(() => '')
        if (logged.trim().length > 0) break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      await new Promise(resolve => setTimeout(resolve, 50))
      await cancelNative.call({ action: 'native.cancel', sessionId: sid })
      const afterCancelSnap = await cancelNative.call({ action: 'native.read', sessionId: sid })
      assert.equal(afterCancelSnap.items.some((item: { text: string }) => item.text.includes('SHOULD_BE_IGNORED')), false, 'trailing stdout emitted after cancel must be ignored')
      assert.equal(afterCancelSnap.error, '会话回合已取消')

      await cancelNative.call({ action: 'native.send', sessionId: sid, message: 'RETRY_FIRST' })
      for (let i = 0; i < 50; i++) {
        const s = await cancelNative.call({ action: 'native.read', sessionId: sid })
        if (s.session.status === 'idle') break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      const invocations = (await readFile(firstTurnArgsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
      assert.equal(invocations.length, 2)
      assert.ok(invocations[1]!.includes('--session-id'), 'second send after cancelled first turn must still use --session-id, not --resume')
      assert.ok(!invocations[1]!.includes('--resume'))
    } finally {
      await cancelNative.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Packaged Claude Code adapter supports session capture, 512 MiB streaming export, snapshot codec with message.id token dedupe, and verified minimal-chain native import', {
  category: 'unit',
  reason: 'Verifies Claude Code session.capture.list, streaming session.export.*, session.snapshot.{inspect,verify,read-messages,extract} with Anthropic multi-block usage deduplication, and fail-closed session.import.* with thinking stripping, parentUuid relinking, atomic provenance, and zero-LLM resume probe.',
  timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-session-unify-')))
  const observed = observedTestContext('claude-session-unify')
  const ctx = observed.context
  try {
    const binDir = join(root, 'bin')
    const homeDir = join(root, 'home')
    const configRoot = join(root, 'claude-config')
    const sourceWorkspace = join(root, 'source-workspace')
    const targetWorkspace = join(root, 'target-workspace')
    const dataDir = join(root, 'plugins', 'agent-adapter-claude-code', 'data')
    await mkdir(binDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    await mkdir(sourceWorkspace, { recursive: true })
    await mkdir(targetWorkspace, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }))

    const probeLogFile = join(root, 'resume-probe.jsonl')
    const failProbeFlagFile = join(root, 'fail-probe.flag')
    const claudeBin = join(binDir, 'claude')
    await writeFile(claudeBin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.337 (Claude Code)');
  process.exit(0);
}
const getFlag = name => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
let stdinText = '';
try { stdinText = fs.readFileSync(0, 'utf8'); } catch { stdinText = ''; }
const resumeId = getFlag('--resume');
const cfgDir = process.env.CLAUDE_CONFIG_DIR || '';
const encoded = process.cwd().replace(/[^A-Za-z0-9-]/g, '-');
const projDir = path.join(cfgDir, 'projects', encoded);
const transcriptExists = resumeId ? fs.existsSync(path.join(projDir, resumeId + '.jsonl')) : false;
const provenanceExists = resumeId ? fs.existsSync(path.join(projDir, '.teams-import-' + resumeId + '.json')) : false;
fs.appendFileSync(${JSON.stringify(probeLogFile)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  claudeConfigDir: cfgDir,
  stdinText,
  resumeId,
  transcriptExists,
  provenanceExists,
}) + '\\n');
if (fs.existsSync(${JSON.stringify(failProbeFlagFile)})) {
  process.stderr.write('simulated resume probe rejection\\n');
  process.exit(1);
}
if (!transcriptExists || !provenanceExists || stdinText !== '') {
  process.stderr.write('missing transcript, provenance, or unexpected stdin\\n');
  process.exit(3);
}
process.exit(0);
`, { mode: 0o755 })
    await chmod(claudeBin, 0o755)

    let terminalMode: 'manual' | 'resumed' = 'manual'
    const terminalRequests: Array<{ command: string; args: string[]; cwd: string }> = []
    const mockStartTerminal: typeof startLocalTerminal = async (invocation, opts) => {
      terminalRequests.push({ command: invocation.command, args: invocation.args, cwd: opts.cwd })
      if (terminalMode === 'manual') {
        return {
          message: 'Headless environment requires manual resume',
          instructions: `cd ${opts.cwd} && claude ${invocation.args.join(' ')}`,
        }
      }
      return { message: 'Opened terminal' }
    }

    const env = {
      ...process.env,
      HOME: homeDir,
      ICODE_CLAUDE_COMMAND: claudeBin,
      CLAUDE_CONFIG_DIR: configRoot,
    }
    const adapter = await mountPackedClaudeAdapter(ctx, root, env, { dataDir, startTerminal: mockStartTerminal })

    const described = checkedAdapterDescription(await adapter.call({ action: 'adapter.describe' }), 'agent-adapter-claude-code')
    assert.deepEqual(described.snapshotFormats, ['claude-session-jsonl'])
    assert.deepEqual(described.sessionCapabilities, {
      capture: true,
      export: true,
      import: true,
      sessionIdFormat: 'uuid',
      canonicalToolId: 'claude-code',
      sessionEnvVars: ['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'],
    })
    for (const action of [
      'session.capture.list',
      'session.snapshot.inspect',
      'session.snapshot.verify',
      'session.snapshot.read-messages',
      'session.snapshot.extract',
    ]) {
      assert.ok(described.actions.includes(action), `adapter.describe missing action ${action}`)
    }

    const probe = await adapter.call({ action: 'adapter.probe' })
    assert.equal(probe.provider.health, 'healthy')
    const installation = {
      id: 'claude-code',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
      checkedAt: new Date().toISOString(),
    }
    const owner = { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' as const }

    await assert.rejects(
      adapter.call({ command: { action: 'session.capture.list', owner }, installation }, undefined, executionCaller),
      /requires agent-management/,
    )
    await assert.rejects(
      adapter.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, executionCaller),
      /requires agent-management/,
    )
    await assert.rejects(
      adapter.call({ command: { action: 'session.snapshot.inspect', owner, filePath: join(root, 'x.jsonl') } }, undefined, executionCaller),
      /requires agent-management/,
    )
    await assert.rejects(
      adapter.call({ command: { action: 'session.import.capabilities' }, installation }, undefined, managementCaller),
      /requires its execution coordinator/,
    )

    const emptyCapture = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(emptyCapture, { items: [] })

    const sourceSlug = encodeClaudeProjectCwd(sourceWorkspace)
    const projectDir = join(configRoot, 'projects', sourceSlug)
    await mkdir(projectDir, { recursive: true })

    const sessionId1 = '11111111-1111-4111-8111-111111111111'
    const sessionId2 = '22222222-2222-4222-8222-222222222222'
    const symlinkSessionId = '33333333-3333-4333-8333-333333333333'

    const bigPadding = 'x'.repeat(280 * 1024)
    const sharedUsage = {
      input_tokens: 100,
      cache_creation_input_tokens: 50,
      cache_read_input_tokens: 20,
      output_tokens: 30,
    }
    const transcript1Lines = [
      JSON.stringify({ type: 'attachment', uuid: 'att-1', parentUuid: null, sessionId: sessionId1, cwd: sourceWorkspace, timestamp: '2026-04-01T10:00:00.000Z', data: 'noise' }),
      JSON.stringify({ type: 'prompt_snapshot', uuid: 'ps-1', parentUuid: 'att-1', sessionId: sessionId1, cwd: sourceWorkspace, timestamp: '2026-04-01T10:00:00.500Z' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'Refactor auth handler', sessionId: sessionId1 }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        parentUuid: 'ps-1',
        sessionId: sessionId1,
        cwd: sourceWorkspace,
        version: '2.1.337',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: { role: 'user', content: `Please update auth handler\n${bigPadding}` },
      }),
      JSON.stringify({ type: 'progress', uuid: 'prog-1', parentUuid: 'u-1', sessionId: sessionId1, cwd: sourceWorkspace, timestamp: '2026-04-01T10:00:01.500Z' }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1-think',
        parentUuid: 'prog-1',
        apiBlockIndex: 0,
        sessionId: sessionId1,
        cwd: sourceWorkspace,
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          id: 'msg_01dedupe',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: sharedUsage,
          content: [{ type: 'thinking', thinking: 'Secret internal reasoning', signature: 'stale-sig-123' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1-tool',
        parentUuid: 'a-1-think',
        apiBlockIndex: 1,
        sessionId: sessionId1,
        cwd: sourceWorkspace,
        timestamp: '2026-04-01T10:00:02.500Z',
        message: {
          id: 'msg_01dedupe',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: sharedUsage,
          content: [
            { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: join(sourceWorkspace, 'src/auth.ts'), old_string: 'a', new_string: 'b' } },
            { type: 'tool_use', id: 'tu-2', name: 'Write', input: { file_path: join(sourceWorkspace, 'src/new.ts'), content: 'export {}' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1-text',
        parentUuid: 'a-1-tool',
        apiBlockIndex: 2,
        sessionId: sessionId1,
        cwd: sourceWorkspace,
        timestamp: '2026-04-01T10:00:03.000Z',
        message: {
          id: 'msg_01dedupe',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          stop_reason: 'tool_use',
          usage: sharedUsage,
          content: [
            { type: 'redacted_thinking', data: 'opaque-redacted' },
            { type: 'text', text: 'I updated auth.ts and created new.ts.' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-1-tool-res',
        parentUuid: 'a-1-text',
        sessionId: sessionId1,
        cwd: sourceWorkspace,
        timestamp: '2026-04-01T10:00:04.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'Edit succeeded' },
            { type: 'tool_result', tool_use_id: 'tu-2', content: 'Write succeeded' },
          ],
        },
      }),
      JSON.stringify({ type: 'system', uuid: 'sys-1', parentUuid: 'u-1-tool-res', sessionId: sessionId1, cwd: sourceWorkspace, timestamp: '2026-04-01T10:00:04.500Z' }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-2-final',
        parentUuid: 'sys-1',
        sessionId: sessionId1,
        cwd: sourceWorkspace,
        timestamp: '2026-04-01T10:00:05.000Z',
        message: {
          id: 'msg_02final',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 40, output_tokens: 10 },
          content: [{ type: 'text', text: 'All tests pass.' }],
        },
      }),
      JSON.stringify({ type: 'file-history-snapshot', uuid: 'fhs-1', parentUuid: 'a-2-final', sessionId: sessionId1 }),
    ]
    const session1File = join(projectDir, `${sessionId1}.jsonl`)
    await writeFile(session1File, transcript1Lines.join('\n') + '\n')

    const session2File = join(projectDir, `${sessionId2}.jsonl`)
    await writeFile(session2File, [
      JSON.stringify({ type: 'user', uuid: 's2-u1', parentUuid: null, sessionId: sessionId2, cwd: sourceWorkspace, timestamp: '2026-04-01T09:00:00.000Z', message: { role: 'user', content: 'Older session' } }),
      JSON.stringify({ type: 'assistant', uuid: 's2-a1', parentUuid: 's2-u1', sessionId: sessionId2, cwd: sourceWorkspace, timestamp: '2026-04-01T09:00:01.000Z', message: { id: 'msg_s2', role: 'assistant', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: 'Done.' }] } }),
    ].join('\n') + '\n')

    await writeFile(join(projectDir, 'agent-sub1.jsonl'), JSON.stringify({ type: 'user', sessionId: 'agent-sub1', cwd: sourceWorkspace }) + '\n')
    await writeFile(join(projectDir, '.teams-import-44444444-4444-4444-8444-444444444444.json'), JSON.stringify({ kind: 'claude-code-session-import' }))
    await symlink(session2File, join(projectDir, `${symlinkSessionId}.jsonl`))

    await utimes(session2File, new Date(1_710_000_001_000), new Date(1_710_000_001_000))
    await utimes(session1File, new Date(1_710_000_005_000), new Date(1_710_000_005_000))

    const listedAll = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(listedAll.items.length, 2, 'must skip subagent, provenance, and symlink files')
    assert.equal(listedAll.items[0].sessionId, sessionId1)
    assert.equal(listedAll.items[1].sessionId, sessionId2)
    assert.equal(listedAll.items[0].cwd, sourceWorkspace)
    assert.equal(listedAll.items[0].watermark.split(':').slice(0, 2).join(':'), `${listedAll.items[0].updatedAtMs}:${listedAll.items[0].sizeBytes}`)

    const page1 = await adapter.call(
      { command: { action: 'session.capture.list', owner, limit: 1 }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(page1.items.length, 1)
    assert.equal(page1.items[0].sessionId, sessionId1)
    assert.ok(page1.nextCursor)
    const page2 = await adapter.call(
      { command: { action: 'session.capture.list', owner, limit: 1, cursor: page1.nextCursor }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(page2.items.length, 1)
    assert.equal(page2.items[0].sessionId, sessionId2)
    assert.equal(page2.nextCursor, undefined)

    const afterFilter = await adapter.call(
      { command: { action: 'session.capture.list', owner, modifiedAfterMs: 1_710_000_002_000 }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(afterFilter.items.map((x: { sessionId: string }) => x.sessionId), [sessionId1])

    const targetFilter = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [sessionId2] }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(targetFilter.items.map((x: { sessionId: string }) => x.sessionId), [sessionId2])

    const exportCaps = await adapter.call(
      { command: { action: 'session.export.capabilities' }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(exportCaps.format, 'claude-session-jsonl')
    assert.equal(exportCaps.schemaVersion, 1)
    assert.deepEqual(exportCaps.modes, ['full-stream'])
    assert.equal(exportCaps.nativeImport, true)
    assert.equal(exportCaps.maxSourceBytes, 536_870_912)
    assert.equal(exportCaps.source.sessionsRoot, join(configRoot, 'projects'))
    assert.deepEqual(exportCaps.source.nativeOwner, owner)

    const opened = await adapter.call(
      { command: { action: 'session.export.open', sessionId: sessionId1, mode: 'full-stream', expectedOwner: owner }, installation },
      undefined,
      managementCaller,
    )
    assert.ok(opened.handle)
    const chunks: Buffer[] = []
    let offset = 0
    let pagesRead = 0
    let exportMeta: any
    for (;;) {
      const page = await adapter.call(
        { command: { action: 'session.export.read', handle: opened.handle, offset } },
        undefined,
        managementCaller,
      )
      pagesRead += 1
      const buf = Buffer.from(page.data, 'base64')
      chunks.push(buf)
      offset = page.nextOffset
      if (page.done) {
        exportMeta = page.metadata
        break
      }
    }
    await adapter.call(
      { command: { action: 'session.export.close', handle: opened.handle } },
      undefined,
      managementCaller,
    )
    assert.ok(pagesRead >= 2, 'file > 256 KiB must stream across multiple pages')
    const exportedBytes = Buffer.concat(chunks)
    const expectedSha = createHash('sha256').update(exportedBytes).digest('hex')
    assert.equal(exportMeta.format, 'claude-session-jsonl')
    assert.equal(exportMeta.schemaVersion, 1)
    assert.equal(exportMeta.sessionId, sessionId1)
    assert.equal(exportMeta.sha256, expectedSha)
    assert.equal(exportMeta.bytes, exportedBytes.byteLength)
    assert.equal(exportMeta.completeness, 'saved-native-state')
    assert.equal(exportMeta.history, 'current-saved-branch')

    const materializedPath = join(root, 'materialized-claude.jsonl')
    await writeFile(materializedPath, exportedBytes)

    const inspected = await adapter.call(
      { command: { action: 'session.snapshot.inspect', owner, filePath: materializedPath } },
      undefined,
      managementCaller,
    )
    assert.equal(inspected.compatible, true)
    assert.equal(inspected.format, 'claude-session-jsonl')
    assert.equal(inspected.sessionId, sessionId1)
    assert.equal(inspected.cwd, sourceWorkspace)
    assert.equal(inspected.title, 'Refactor auth handler')
    assert.equal(inspected.checkpoint, exportMeta.checkpoint)
    assert.equal(inspected.turnCounter, exportMeta.turnCounter)

    const verified = await adapter.call(
      {
        command: {
          action: 'session.snapshot.verify',
          format: 'claude-session-jsonl',
          filePath: materializedPath,
          expected: {
            sha256: exportMeta.sha256,
            bytes: exportMeta.bytes,
            sessionId: sessionId1,
            schemaVersion: 1,
            checkpoint: exportMeta.checkpoint,
            cwd: sourceWorkspace,
          },
        },
      },
      undefined,
      managementCaller,
    )
    assert.deepEqual(verified, { ok: true })
    await assert.rejects(
      adapter.call(
        {
          command: {
            action: 'session.snapshot.verify',
            format: 'claude-session-jsonl',
            filePath: materializedPath,
            expected: {
              sha256: '0'.repeat(64),
              bytes: exportMeta.bytes,
              sessionId: sessionId1,
              schemaVersion: 1,
              checkpoint: exportMeta.checkpoint,
              cwd: sourceWorkspace,
            },
          },
        },
        undefined,
        managementCaller,
      ),
      /digest-mismatch/,
    )

    const readMsgs = await adapter.call(
      { command: { action: 'session.snapshot.read-messages', format: 'claude-session-jsonl', filePath: materializedPath, offset: 0, limit: 10 } },
      undefined,
      managementCaller,
    )
    assert.equal(readMsgs.total, 4)
    assert.equal(readMsgs.messages[0].role, 'user')
    assert.equal(readMsgs.messages[1].role, 'assistant')
    assert.ok(readMsgs.messages[1].content.includes('I updated auth.ts and created new.ts.'))
    assert.ok(!readMsgs.messages[1].content.includes('Secret internal reasoning'))
    assert.equal(readMsgs.messages[2].role, 'tool')
    assert.equal(readMsgs.messages[3].role, 'assistant')
    assert.equal(readMsgs.messages[3].content, 'All tests pass.')

    const extracted = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: materializedPath, maxEvents: 2, maxTurns: 1 } },
      undefined,
      managementCaller,
    )
    assert.equal(extracted.index.agentTool, 'claude-code')
    assert.equal(extracted.index.sourceFormat, 'claude-session-jsonl/v1')
    assert.equal(extracted.index.sessionId, sessionId1)
    assert.equal(extracted.index.modelId, 'claude-sonnet-4-5')
    assert.equal(extracted.index.title, 'Refactor auth handler')
    assert.equal(extracted.index.totalTokens, 250, 'must deduplicate message.usage across multi-block JSONL lines sharing message.id')
    assert.equal(extracted.cwd, sourceWorkspace)
    assert.deepEqual(
      extracted.domainTurnsPage.touchedFiles.sort(),
      [join(sourceWorkspace, 'src/auth.ts'), join(sourceWorkspace, 'src/new.ts')].sort(),
    )
    assert.equal(extracted.eventsPage.events.length, 2)
    assert.ok(extracted.eventsPage.nextCursor !== undefined)
    assert.equal(extracted.domainTurnsPage.turns.length, 1)
    assert.ok(extracted.domainTurnsPage.nextCursor !== undefined)

    let allEvents = [...extracted.eventsPage.events]
    let nextEv = extracted.eventsPage.nextCursor
    while (nextEv !== undefined) {
      const nextPage = await adapter.call(
        { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: materializedPath, eventCursor: nextEv, maxEvents: 10 } },
        undefined,
        managementCaller,
      )
      allEvents = allEvents.concat(nextPage.eventsPage.events)
      nextEv = nextPage.eventsPage.nextCursor
    }
    const eventTokenSum = allEvents.reduce((sum, ev) => sum + (ev.inputTokens ?? 0) + (ev.outputTokens ?? 0), 0)
    assert.equal(eventTokenSum, 250)

    const importCaps = await adapter.call(
      { command: { action: 'session.import.capabilities' }, installation },
      undefined,
      executionCaller,
    )
    assert.equal(importCaps.supported, true)
    assert.equal(importCaps.format, 'claude-session-jsonl')
    assert.equal(importCaps.verification, 'claude-code-resume-probe')

    const authority = { subject: 'user-1', serviceBinding: 'https://teams.example.test/', deviceId: 'dev-recipient' }
    const makeJob = (requestId: string, action: 'session.import.prepare' | 'session.import.get' | 'session.import.load' | 'session.import.open') => ({
      key: hash(['claude-import', requestId]),
      authority,
      command: action === 'session.import.prepare'
        ? {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
            owner,
            plan: {
              snapshot: { path: materializedPath, metadata: exportMeta },
              source: {
                snapshotId: 'snap-1',
                streamId: 'stream-1',
                contributorId: 'alice',
                deviceId: 'dev-source',
                cwd: sourceWorkspace,
              },
              mapping: [{ sourceRoot: sourceWorkspace, targetRoot: targetWorkspace }],
              configuration: { role: 'default', model: 'sonnet' },
            },
          }
        : {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          },
    })

    const waitForStage = async (requestId: string, doneStages: string[]) => {
      for (let i = 0; i < 100; i++) {
        const receipt = await adapter.call(
          { command: { action: 'session.import.get', job: makeJob(requestId, 'session.import.get') }, installation },
          undefined,
          executionCaller,
        )
        if (receipt && doneStages.includes(receipt.stage)) return receipt
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for Claude import stage ${doneStages.join('/')}`)
    }

    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeJob('req-claude-1', 'session.import.prepare') }, installation },
      undefined,
      executionCaller,
    )
    const prepared = await waitForStage('req-claude-1', ['prepared', 'failed'])
    assert.equal(prepared.stage, 'prepared', prepared.diagnostic)
    const newSessionId = prepared.native.sessionId as string
    assert.notEqual(newSessionId, sessionId1)
    assert.equal(prepared.native.cwd, targetWorkspace)

    await adapter.call(
      { command: { action: 'session.import.load', job: makeJob('req-claude-1', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const loaded = await waitForStage('req-claude-1', ['loaded', 'failed'])
    assert.equal(loaded.stage, 'loaded', loaded.diagnostic)
    assert.equal(loaded.loadedEvidence.kind, 'claude-code-resume-probe')
    assert.equal(loaded.loadedEvidence.cwd, targetWorkspace)

    const targetProjectDir = join(configRoot, 'projects', encodeClaudeProjectCwd(targetWorkspace))
    const importedJsonlPath = join(targetProjectDir, `${newSessionId}.jsonl`)
    const provenancePath = join(targetProjectDir, `.teams-import-${newSessionId}.json`)

    const importedBytes = await readFile(importedJsonlPath)
    assert.equal(loaded.loadedEvidence.historySha256, createHash('sha256').update(importedBytes).digest('hex'))
    const importedRows = importedBytes.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>)
    assert.ok(importedRows.length >= 4)
    const seenUuids = new Set<string>()
    for (const row of importedRows) {
      assert.ok(row.type === 'user' || row.type === 'assistant', `unexpected record type in minimal chain: ${row.type}`)
      assert.equal(row.sessionId, newSessionId)
      assert.equal(row.cwd, targetWorkspace)
      if (row.parentUuid !== null) {
        assert.ok(seenUuids.has(row.parentUuid), `dangling parentUuid ${row.parentUuid}`)
      }
      seenUuids.add(row.uuid)
      if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
        for (const block of row.message.content) {
          assert.notEqual(block.type, 'thinking', 'thinking block must be stripped')
          assert.notEqual(block.type, 'redacted_thinking', 'redacted_thinking block must be stripped')
        }
      }
    }
    const provenanceRecord = JSON.parse(await readFile(provenancePath, 'utf8'))
    assert.equal(provenanceRecord.contractVersion, 1)
    assert.equal(provenanceRecord.importedBytes, importedBytes.byteLength)
    assert.equal(provenanceRecord.importedSha256, createHash('sha256').update(importedBytes).digest('hex'))
    assert.equal(typeof provenanceRecord.importedMtimeMs, 'number')
    const provenance = checkedSessionImportProvenance(provenanceRecord.provenance, newSessionId)
    assert.equal(provenance.kind, 'claude-code-session-import')
    assert.equal(provenance.inherited.usage.totalTokens, 250)

    const captureAfterImport = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [newSessionId] }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(captureAfterImport.items, [], 'freshly imported Claude session must be suppressed from capture.list')

    const probeRecords = (await readFile(probeLogFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(probeRecords.length, 1)
    assert.ok(probeRecords[0].args.includes('--no-session-persistence'))
    assert.ok(probeRecords[0].args.includes('--resume'))
    assert.equal(probeRecords[0].resumeId, newSessionId)
    assert.equal(probeRecords[0].stdinText, '')
    assert.equal(probeRecords[0].transcriptExists, true)
    assert.equal(probeRecords[0].provenanceExists, true)

    const manualOpened = await adapter.call(
      { command: { action: 'session.import.open', job: makeJob('req-claude-1', 'session.import.open') }, installation },
      undefined,
      executionCaller,
    )
    assert.equal(manualOpened.stage, 'loaded')
    assert.equal(manualOpened.terminal.status, 'manual-required')
    assert.ok(manualOpened.terminal.instructions.includes(`--resume ${newSessionId}`))

    terminalMode = 'resumed'
    const resumedOpened = await adapter.call(
      { command: { action: 'session.import.open', job: makeJob('req-claude-1', 'session.import.open') }, installation },
      undefined,
      executionCaller,
    )
    assert.equal(resumedOpened.stage, 'opened')
    assert.equal(resumedOpened.terminal.status, 'resumed')
    assert.equal(terminalRequests.at(-1)?.cwd, targetWorkspace)

    await writeFile(failProbeFlagFile, '1')
    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeJob('req-claude-fail', 'session.import.prepare') }, installation },
      undefined,
      executionCaller,
    )
    const preparedFail = await waitForStage('req-claude-fail', ['prepared', 'failed'])
    assert.equal(preparedFail.stage, 'prepared')
    const failSessionId = preparedFail.native.sessionId as string

    await adapter.call(
      { command: { action: 'session.import.load', job: makeJob('req-claude-fail', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const failedLoad = await waitForStage('req-claude-fail', ['loaded', 'failed'])
    assert.equal(failedLoad.stage, 'failed')
    assert.match(failedLoad.diagnostic, /exitCode=1/)
    await assert.rejects(lstat(join(targetProjectDir, `${failSessionId}.jsonl`)), { code: 'ENOENT' })
    await assert.rejects(lstat(join(targetProjectDir, `.teams-import-${failSessionId}.json`)), { code: 'ENOENT' })
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Claude Code adapter P1 hardening: asymmetric pagination, echo-upload suppression, cross-platform paths, max token dedup, safe main-branch rewrite, and O_NOFOLLOW/rollback guards', {
  category: 'unit',
  reason: 'Regression coverage for Claude Code P1 #4/#6/#10/#11: skipEvents/skipTurns & single-page error counts, echo-upload suppression + post-import unblock + fail-closed corrupt/symlink provenance, Windows C:\\ cwd on POSIX, streaming multi-chunk final/max token dedup, sidechain/compact_boundary/dead-branch/orphan exclusion & tool_use/tool_result pairing, and symlink/O_NOFOLLOW/ownership/rollback cleanup.',
  timeout: 60_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-p1-hardening-')))
  const observed = observedTestContext('claude-p1-hardening')
  const ctx = observed.context
  try {
    const binDir = join(root, 'bin')
    const homeDir = join(root, 'home')
    const configRoot = join(root, 'claude-config')
    const targetWorkspace = join(root, 'target-workspace')
    const dataDir = join(root, 'plugins', 'agent-adapter-claude-code', 'data')
    await mkdir(binDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    await mkdir(targetWorkspace, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(configRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }))

    const failProbeFlagFile = join(root, 'fail-probe.flag')
    const claudeBin = join(binDir, 'claude')
    await writeFile(claudeBin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.337 (Claude Code)');
  process.exit(0);
}
if (fs.existsSync(${JSON.stringify(failProbeFlagFile)})) {
  process.stderr.write('simulated resume probe failure\\n');
  process.exit(1);
}
const idx = args.indexOf('--resume');
const resumeId = idx >= 0 ? args[idx + 1] : undefined;
const cfgDir = process.env.CLAUDE_CONFIG_DIR || '';
const encoded = process.cwd().replace(/[^A-Za-z0-9-]/g, '-');
const projDir = path.join(cfgDir, 'projects', encoded);
if (!resumeId || !fs.existsSync(path.join(projDir, resumeId + '.jsonl')) || !fs.existsSync(path.join(projDir, '.teams-import-' + resumeId + '.json'))) {
  process.exit(3);
}
process.exit(0);
`, { mode: 0o755 })
    await chmod(claudeBin, 0o755)

    const adapter = await mountPackedClaudeAdapter(ctx, root, {
      ...process.env,
      HOME: homeDir,
      ICODE_CLAUDE_COMMAND: claudeBin,
      CLAUDE_CONFIG_DIR: configRoot,
    }, { dataDir })

    const probe = await adapter.call({ action: 'adapter.probe' })
    const installation = {
      id: 'claude-code',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
      checkedAt: new Date().toISOString(),
    }
    const owner = { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' as const }
    const authority = { subject: 'user-1', serviceBinding: 'https://teams.example.test/', deviceId: 'dev-recipient' }

    const makeImportJob = (
      requestId: string,
      action: 'session.import.prepare' | 'session.import.get' | 'session.import.load',
      plan?: Record<string, unknown>,
    ) => ({
      key: hash(['claude-p1-import', requestId]),
      authority,
      command: action === 'session.import.prepare'
        ? {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
            owner,
            plan,
          }
        : {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          },
    })

    const waitImportStage = async (requestId: string, doneStages: string[]) => {
      for (let i = 0; i < 100; i++) {
        const receipt = await adapter.call(
          { command: { action: 'session.import.get', job: makeImportJob(requestId, 'session.import.get') }, installation },
          undefined,
          executionCaller,
        )
        if (receipt && doneStages.includes(receipt.stage)) return receipt
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for import ${requestId}`)
    }

    const winSessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const winCwd = 'C:\\Users\\dev\\repo'
    const winSnapshotLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'w-u1',
        parentUuid: null,
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:00.000Z',
        message: { role: 'user', content: 'Analyze Windows build' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'w-a1-c1',
        parentUuid: 'w-u1',
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:01.000Z',
        message: {
          id: 'msg_stream_win',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 20, output_tokens: 5 },
          content: [{ type: 'thinking', thinking: 'Planning...' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'w-a1-c2',
        parentUuid: 'w-a1-c1',
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:02.000Z',
        message: {
          id: 'msg_stream_win',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 20, output_tokens: 45 },
          content: [{ type: 'tool_use', id: 'tu-win-1', name: 'Edit', input: { file_path: 'C:\\Users\\dev\\repo\\app.ts' } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'w-a1-c3',
        parentUuid: 'w-a1-c2',
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:03.000Z',
        message: {
          id: 'msg_stream_win',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          stop_reason: 'tool_use',
          usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 20, output_tokens: 120 },
          content: [{ type: 'text', text: 'Updated app.ts' }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'w-u1-res',
        parentUuid: 'w-a1-c3',
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:04.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-win-1', content: 'OK' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'w-u2',
        parentUuid: 'w-u1-res',
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:05.000Z',
        message: { role: 'user', content: 'Second turn' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'w-a2',
        parentUuid: 'w-u2',
        sessionId: winSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T10:00:06.000Z',
        message: {
          id: 'msg_win_2',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 30, output_tokens: 10 },
          content: [{ type: 'text', text: 'Done on Windows.' }],
        },
      }),
    ]
    const winSnapshotPath = join(root, 'win-snapshot.jsonl')
    const winBytes = Buffer.from(winSnapshotLines.join('\n') + '\n', 'utf8')
    await writeFile(winSnapshotPath, winBytes)
    const winSha = createHash('sha256').update(winBytes).digest('hex')

    const winInspected = await adapter.call(
      { command: { action: 'session.snapshot.inspect', owner, filePath: winSnapshotPath } },
      undefined,
      managementCaller,
    )
    assert.equal(winInspected.compatible, true, 'Windows C:\\ cwd snapshot must pass inspect on POSIX')
    assert.equal(winInspected.cwd, winCwd)
    assert.equal(winInspected.sessionId, winSessionId)

    const winVerified = await adapter.call(
      {
        command: {
          action: 'session.snapshot.verify',
          format: 'claude-session-jsonl',
          filePath: winSnapshotPath,
          expected: {
            sha256: winSha,
            bytes: winBytes.byteLength,
            sessionId: winSessionId,
            schemaVersion: 1,
            checkpoint: winSha.slice(0, 32),
            cwd: winCwd,
          },
        },
      },
      undefined,
      managementCaller,
    )
    assert.deepEqual(winVerified, { ok: true })
    await assert.rejects(
      adapter.call(
        {
          command: {
            action: 'session.snapshot.verify',
            format: 'claude-session-jsonl',
            filePath: winSnapshotPath,
            expected: {
              sha256: winSha,
              bytes: winBytes.byteLength,
              sessionId: winSessionId,
              schemaVersion: 1,
              checkpoint: winSha.slice(0, 32),
              cwd: 'D:\\Other\\Path',
            },
          },
        },
        undefined,
        managementCaller,
      ),
      /digest-mismatch/,
    )

    const winExtracted = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: winSnapshotPath } },
      undefined,
      managementCaller,
    )
    assert.equal(winExtracted.cwd, winCwd, 'Windows cwd must be preserved in extract')
    assert.equal(winExtracted.index.totalTokens, 330, 'streaming multi-chunk message.id must use final/max output_tokens')
    const winEventTokenSum = winExtracted.eventsPage.events.reduce(
      (sum: number, ev: { inputTokens?: number; outputTokens?: number }) => sum + (ev.inputTokens ?? 0) + (ev.outputTokens ?? 0),
      0,
    )
    assert.equal(winEventTokenSum, 330)

    const skipEventsRes = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: winSnapshotPath, skipEvents: true, maxTurns: 1 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(skipEventsRes.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal(skipEventsRes.domainTurnsPage.turns.length, 1)
    assert.ok(skipEventsRes.domainTurnsPage.nextCursor !== undefined)

    const skipTurnsRes = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: winSnapshotPath, skipTurns: true, maxEvents: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(skipTurnsRes.domainTurnsPage, { turns: [], touchedFiles: [] })
    assert.equal(skipTurnsRes.eventsPage.events.length, 2)
    assert.ok(skipTurnsRes.eventsPage.nextCursor !== undefined)

    const implicitSkipEvents = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: winSnapshotPath, turnCursor: 1, maxTurns: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(implicitSkipEvents.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.ok(implicitSkipEvents.domainTurnsPage.turns.length >= 1)

    const implicitSkipTurns = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'claude-session-jsonl', filePath: winSnapshotPath, eventCursor: 2, maxEvents: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(implicitSkipTurns.domainTurnsPage, { turns: [], touchedFiles: [] })
    assert.equal(implicitSkipTurns.eventsPage.unparsedCount, 0)
    assert.equal(implicitSkipTurns.eventsPage.gapCount, 0)
    assert.ok(implicitSkipTurns.eventsPage.events.length >= 1)

    const complexSessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const complexLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'pre-u1',
        parentUuid: null,
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:00:00.000Z',
        message: { role: 'user', content: 'Archived pre-compact question' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'pre-a1',
        parentUuid: 'pre-u1',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:00:01.000Z',
        message: { id: 'msg_pre_archived', role: 'assistant', usage: { input_tokens: 999, output_tokens: 999 }, content: [{ type: 'text', text: 'Archived pre-compact reply' }] },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        parentUuid: null,
        logicalParentUuid: 'pre-a1',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:30:00.000Z',
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'post-u1',
        parentUuid: 'cb-1',
        isCompactSummary: true,
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:30:01.000Z',
        message: { role: 'user', content: 'Compacted summary context' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'dead-a1',
        parentUuid: 'post-u1',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:30:02.000Z',
        message: {
          id: 'msg_dead',
          role: 'assistant',
          usage: { input_tokens: 500, output_tokens: 500 },
          content: [{ type: 'tool_use', id: 'tu-dead-unpaired', name: 'Bash', input: { command: 'echo dead' } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'post-a1-think',
        parentUuid: 'post-u1',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:31:00.000Z',
        message: {
          id: 'msg_post_1',
          role: 'assistant',
          usage: { input_tokens: 100, output_tokens: 10 },
          content: [{ type: 'thinking', thinking: 'strip me' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'post-a1-tool',
        parentUuid: 'post-a1-think',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:31:01.000Z',
        message: {
          id: 'msg_post_1',
          role: 'assistant',
          usage: { input_tokens: 100, output_tokens: 80 },
          content: [{ type: 'tool_use', id: 'tu-main-1', name: 'Edit', input: { file_path: 'C:\\Users\\dev\\repo\\main.ts' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'post-u1-res',
        parentUuid: 'post-a1-tool',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:31:02.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-main-1', content: 'ok' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'post-a2',
        parentUuid: 'post-u1-res',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:31:03.000Z',
        message: {
          id: 'msg_post_2',
          role: 'assistant',
          stop_reason: 'end_turn',
          usage: { input_tokens: 20, output_tokens: 15 },
          content: [{ type: 'text', text: 'Active main answer' }],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'side-u1',
        parentUuid: 'post-a2',
        isSidechain: true,
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:32:00.000Z',
        message: { role: 'user', content: 'Sidechain subagent prompt' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'side-a1',
        parentUuid: 'side-u1',
        isSidechain: true,
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:32:01.000Z',
        message: { id: 'msg_side', role: 'assistant', usage: { input_tokens: 777, output_tokens: 777 }, content: [{ type: 'text', text: 'Sidechain subagent reply' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'orphan-u1',
        parentUuid: 'missing-nonexistent-parent',
        sessionId: complexSessionId,
        cwd: winCwd,
        timestamp: '2026-04-02T09:33:00.000Z',
        message: { role: 'user', content: 'Orphaned message' },
      }),
    ]
    const complexPath = join(root, 'complex-branch.jsonl')
    const complexBytes = Buffer.from(complexLines.join('\n') + '\n', 'utf8')
    await writeFile(complexPath, complexBytes)
    const complexSha = createHash('sha256').update(complexBytes).digest('hex')

    const complexPlan = {
      snapshot: {
        path: complexPath,
        metadata: {
          format: 'claude-session-jsonl',
          schemaVersion: 1,
          sessionId: complexSessionId,
          checkpoint: complexSha.slice(0, 32),
          sha256: complexSha,
          bytes: complexBytes.byteLength,
          turnCounter: 3,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
      },
      source: {
        snapshotId: 'snap-complex',
        streamId: 'stream-complex',
        contributorId: 'bob',
        deviceId: 'dev-win',
        cwd: winCwd,
      },
      mapping: [{ sourceRoot: winCwd, targetRoot: targetWorkspace }],
      configuration: { role: 'default', model: 'sonnet' },
    }

    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeImportJob('req-complex', 'session.import.prepare', complexPlan) }, installation },
      undefined,
      executionCaller,
    )
    const complexPrepared = await waitImportStage('req-complex', ['prepared', 'failed'])
    assert.equal(complexPrepared.stage, 'prepared', complexPrepared.diagnostic)
    const importedComplexId = complexPrepared.native.sessionId as string

    await adapter.call(
      { command: { action: 'session.import.load', job: makeImportJob('req-complex', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const complexLoaded = await waitImportStage('req-complex', ['loaded', 'failed'])
    assert.equal(complexLoaded.stage, 'loaded', complexLoaded.diagnostic)

    const targetProjDir = join(configRoot, 'projects', encodeClaudeProjectCwd(targetWorkspace))
    const importedComplexFile = join(targetProjDir, `${importedComplexId}.jsonl`)
    const importedComplexProvFile = join(targetProjDir, `.teams-import-${importedComplexId}.json`)
    const rewrittenRows = (await readFile(importedComplexFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, any>)

    assert.deepEqual(
      rewrittenRows.map(r => r.uuid),
      ['post-u1', 'post-a1-tool', 'post-u1-res', 'post-a2'],
      'must keep ONLY active post-compact main chain, excluding pre-compact, dead branch, sidechain, and orphan records',
    )
    assert.equal(rewrittenRows[0].parentUuid, null)
    assert.equal(rewrittenRows[1].parentUuid, 'post-u1')
    assert.equal(rewrittenRows[2].parentUuid, 'post-a1-tool')
    assert.equal(rewrittenRows[3].parentUuid, 'post-u1-res')
    for (const row of rewrittenRows) {
      assert.equal(row.isSidechain, undefined)
      assert.equal(row.logicalParentUuid, undefined)
      assert.equal(row.cwd, targetWorkspace)
      assert.equal(row.sessionId, importedComplexId)
    }

    const complexProvRecord = JSON.parse(await readFile(importedComplexProvFile, 'utf8'))
    assert.equal(complexProvRecord.provenance.inherited.usage.inputTokens, 120)
    assert.equal(complexProvRecord.provenance.inherited.usage.outputTokens, 95)
    assert.equal(complexProvRecord.provenance.inherited.usage.totalTokens, 215)

    const brokenPairingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const brokenPairingBytes = Buffer.from([
      JSON.stringify({ type: 'user', uuid: 'bp-u1', parentUuid: null, sessionId: brokenPairingId, cwd: winCwd, message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'user', uuid: 'bp-u2', parentUuid: 'bp-u1', sessionId: brokenPairingId, cwd: winCwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-nonexistent', content: 'orphan result' }] } }),
    ].join('\n') + '\n', 'utf8')
    const brokenPairingPath = join(root, 'broken-pairing.jsonl')
    await writeFile(brokenPairingPath, brokenPairingBytes)
    const brokenPairingSha = createHash('sha256').update(brokenPairingBytes).digest('hex')
    await adapter.call(
      {
        command: {
          action: 'session.import.prepare',
          job: makeImportJob('req-broken-pairing', 'session.import.prepare', {
            ...complexPlan,
            snapshot: {
              path: brokenPairingPath,
              metadata: {
                ...complexPlan.snapshot.metadata,
                sessionId: brokenPairingId,
                checkpoint: brokenPairingSha.slice(0, 32),
                sha256: brokenPairingSha,
                bytes: brokenPairingBytes.byteLength,
                turnCounter: 1,
              },
            },
          }),
        },
        installation,
      },
      undefined,
      executionCaller,
    )
    const brokenPrepared = await waitImportStage('req-broken-pairing', ['prepared', 'failed'])
    assert.equal(brokenPrepared.stage, 'failed')
    assert.match(brokenPrepared.diagnostic, /orphaned tool_result/)

    const suppressedFresh = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [importedComplexId] }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(suppressedFresh.items, [], 'freshly imported session must be suppressed')

    await writeFile(
      importedComplexFile,
      (await readFile(importedComplexFile, 'utf8'))
        + JSON.stringify({ type: 'progress', uuid: 'prog-after', parentUuid: 'post-a2', sessionId: importedComplexId, cwd: targetWorkspace }) + '\n',
    )
    const suppressedNoise = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [importedComplexId] }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(suppressedNoise.items, [], 'metadata-only append without real user turn must remain suppressed')

    await writeFile(
      importedComplexFile,
      (await readFile(importedComplexFile, 'utf8'))
        + JSON.stringify({ type: 'user', uuid: 'post-u3', parentUuid: 'post-a2', sessionId: importedComplexId, cwd: targetWorkspace, message: { role: 'user', content: 'New local follow-up' } }) + '\n'
        + JSON.stringify({ type: 'assistant', uuid: 'post-a3', parentUuid: 'post-u3', sessionId: importedComplexId, cwd: targetWorkspace, message: { id: 'msg_local_1', role: 'assistant', content: [{ type: 'text', text: 'Local reply' }] } }) + '\n',
    )
    const unblockedAfterTurn = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [importedComplexId] }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(unblockedAfterTurn.items.length, 1, 'real post-import user+assistant turn must unblock capture')
    assert.equal(unblockedAfterTurn.items[0].sessionId, importedComplexId)

    const inflightProvBackup = await readFile(importedComplexProvFile, 'utf8')
    await writeFile(importedComplexProvFile, JSON.stringify({
      ...complexProvRecord,
      importedBytes: null,
      importedMtimeMs: null,
      importedSha256: null,
    }, null, 2))
    const suppressedInflight = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [importedComplexId] }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(suppressedInflight.items, [], 'in-flight/unfinalized provenance must suppress capture')

    await writeFile(importedComplexProvFile, '{corrupt-provenance')
    await assert.rejects(
      adapter.call(
        { command: { action: 'session.capture.list', owner, targetSessionIds: [importedComplexId] }, installation },
        undefined,
        managementCaller,
      ),
      /Corrupt Claude Code import provenance/,
    )

    const realProvTarget = join(root, 'external-prov.json')
    await writeFile(realProvTarget, inflightProvBackup)
    await rm(importedComplexProvFile, { force: true })
    await symlink(realProvTarget, importedComplexProvFile)
    await assert.rejects(
      adapter.call(
        { command: { action: 'session.capture.list', owner, targetSessionIds: [importedComplexId] }, installation },
        undefined,
        managementCaller,
      ),
      /ELOOP|unsafe-path/,
    )
    await rm(importedComplexProvFile, { force: true })
    await writeFile(importedComplexProvFile, inflightProvBackup)

    const symlinkSnapshotPath = join(root, 'symlink-snapshot.jsonl')
    await symlink(complexPath, symlinkSnapshotPath)
    await adapter.call(
      {
        command: {
          action: 'session.import.prepare',
          job: makeImportJob('req-symlink-src', 'session.import.prepare', {
            ...complexPlan,
            snapshot: { ...complexPlan.snapshot, path: symlinkSnapshotPath },
          }),
        },
        installation,
      },
      undefined,
      executionCaller,
    )
    const symlinkSrcPrepared = await waitImportStage('req-symlink-src', ['prepared', 'failed'])
    assert.equal(symlinkSrcPrepared.stage, 'failed')
    assert.match(symlinkSrcPrepared.diagnostic, /ELOOP|symlink/i)

    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeImportJob('req-dangling-target', 'session.import.prepare', complexPlan) }, installation },
      undefined,
      executionCaller,
    )
    const danglingPrepared = await waitImportStage('req-dangling-target', ['prepared', 'failed'])
    assert.equal(danglingPrepared.stage, 'prepared')
    const danglingSid = danglingPrepared.native.sessionId as string
    const danglingTargetPath = join(targetProjDir, `${danglingSid}.jsonl`)
    const danglingProvPath = join(targetProjDir, `.teams-import-${danglingSid}.json`)
    await symlink(join(root, 'does-not-exist.jsonl'), danglingTargetPath)
    await adapter.call(
      { command: { action: 'session.import.load', job: makeImportJob('req-dangling-target', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const danglingLoaded = await waitImportStage('req-dangling-target', ['loaded', 'failed'])
    assert.equal(danglingLoaded.stage, 'failed')
    assert.match(danglingLoaded.diagnostic, /unsafe-path/)
    await assert.rejects(lstat(danglingProvPath), { code: 'ENOENT' })
    await rm(danglingTargetPath, { force: true })

    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeImportJob('req-rollback-prov', 'session.import.prepare', complexPlan) }, installation },
      undefined,
      executionCaller,
    )
    const rollbackPrepared = await waitImportStage('req-rollback-prov', ['prepared', 'failed'])
    assert.equal(rollbackPrepared.stage, 'prepared')
    const rollbackSid = rollbackPrepared.native.sessionId as string
    const rollbackKey = hash(['claude-p1-import', 'req-rollback-prov'])
    const stagedSnapshotPath = join(dataDir, 'claude-code-native-imports', `${rollbackKey}.snapshot`)
    const rollbackTargetPath = join(targetProjDir, `${rollbackSid}.jsonl`)
    const rollbackProvPath = join(targetProjDir, `.teams-import-${rollbackSid}.json`)
    await writeFile(rollbackTargetPath, await readFile(stagedSnapshotPath))
    await writeFile(failProbeFlagFile, '1')
    await adapter.call(
      { command: { action: 'session.import.load', job: makeImportJob('req-rollback-prov', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const rollbackLoaded = await waitImportStage('req-rollback-prov', ['loaded', 'failed'])
    assert.equal(rollbackLoaded.stage, 'failed')
    assert.match(rollbackLoaded.diagnostic, /exitCode=1/)
    await assert.rejects(lstat(rollbackProvPath), { code: 'ENOENT' }, 'provenance must be cleaned up on load failure even when createdTargetFile is false')
    await rm(failProbeFlagFile, { force: true })
    await rm(rollbackTargetPath, { force: true })

    const symlinkCfgRoot = join(root, 'claude-symlink-cfg')
    const outsideProjects = join(root, 'outside-projects')
    await mkdir(symlinkCfgRoot, { recursive: true })
    await mkdir(outsideProjects, { recursive: true })
    await writeFile(join(symlinkCfgRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }))
    await symlink(outsideProjects, join(symlinkCfgRoot, 'projects'))
    const symCtx = observedTestContext('claude-symlink-projects')
    try {
      const symAdapter = await mountPackedClaudeAdapter(symCtx.context, root, {
        ...process.env,
        HOME: homeDir,
        ICODE_CLAUDE_COMMAND: claudeBin,
        CLAUDE_CONFIG_DIR: symlinkCfgRoot,
      }, { dataDir: join(root, 'sym-data') })
      const symProbe = await symAdapter.call({ action: 'adapter.probe' })
      const symInstallation = {
        id: 'claude-code',
        kind: 'cli',
        entry: symProbe.entry,
        target: symProbe.target,
        version: symProbe.provider.version,
        configRoot: symProbe.configRoot,
        runtimeBindingDigest: symProbe.launch.binding,
        status: 'ready',
        checkedAt: new Date().toISOString(),
      }
      await symAdapter.call(
        { command: { action: 'session.import.prepare', job: makeImportJob('req-sym-proj', 'session.import.prepare', complexPlan) }, installation: symInstallation },
        undefined,
        executionCaller,
      )
      for (let i = 0; i < 100; i++) {
        const r = await symAdapter.call(
          { command: { action: 'session.import.get', job: makeImportJob('req-sym-proj', 'session.import.get') }, installation: symInstallation },
          undefined,
          executionCaller,
        )
        if (r && ['prepared', 'failed'].includes(r.stage)) {
          assert.equal(r.stage, 'prepared', r.diagnostic)
          break
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      await symAdapter.call(
        { command: { action: 'session.import.load', job: makeImportJob('req-sym-proj', 'session.import.load') }, installation: symInstallation },
        undefined,
        executionCaller,
      )
      let symLoaded: any
      for (let i = 0; i < 100; i++) {
        const r = await symAdapter.call(
          { command: { action: 'session.import.get', job: makeImportJob('req-sym-proj', 'session.import.get') }, installation: symInstallation },
          undefined,
          executionCaller,
        )
        if (r && ['loaded', 'failed'].includes(r.stage)) {
          symLoaded = r
          break
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(symLoaded?.stage, 'failed')
      assert.match(symLoaded?.diagnostic ?? '', /unsafe-path/)
    } finally {
      await symCtx.context.fiber.dispose()
    }

    const { listClaudeCaptureSessions, writeClaudeImportProvenance } = await import('../../../domain/agent-adapter-claude-code/src/client/session-capture.js')
    const liveConfigRoot = join(root, 'live-tail-config')
    const liveProjectDir = join(liveConfigRoot, 'projects', '-tmp-live-tail')
    await mkdir(liveProjectDir, { recursive: true, mode: 0o700 })
    const importedMidWriteId = '88888888-8888-4888-8888-888888888888'
    const healthySiblingId = '99999999-9999-4999-8999-999999999999'
    const importedBase = `${JSON.stringify({ type: 'user', uuid: 'u0', sessionId: importedMidWriteId, cwd: targetWorkspace, message: { role: 'user', content: 'imported' } })}\n`
    const importedBaseSha = createHash('sha256').update(importedBase).digest('hex')
    const importedPath = join(liveProjectDir, `${importedMidWriteId}.jsonl`)
    await writeFile(importedPath, importedBase, { mode: 0o600 })
    await writeClaudeImportProvenance(
      join(liveProjectDir, `.teams-import-${importedMidWriteId}.json`),
      {
        contractVersion: 1,
        kind: 'claude-code-session-import',
        nativeSessionId: importedMidWriteId,
        source: { snapshotId: 'snap-mw', streamId: 'stream-mw', contributorId: 'alice', deviceId: 'dev-a' },
        snapshot: {
          format: 'claude-session-jsonl',
          schemaVersion: 1,
          sessionId: '77777777-7777-4777-8777-777777777777',
          checkpoint: `sha256:${importedBaseSha}`,
          sha256: importedBaseSha,
          bytes: Buffer.byteLength(importedBase),
          turnCounter: 1,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
        recipient: { subject: 'bob', deviceId: 'dev-b', serviceBindingId: `sha256:${'a'.repeat(64)}` },
        inherited: {
          turnCounter: 1,
          usage: { totalTokens: 2, inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 },
          trajectory: { turnCount: 1, maxTurnNumber: 1, maxStartedSequence: 0, eventsCopied: false },
        },
      },
      { importedBytes: Buffer.byteLength(importedBase), importedMtimeMs: Math.trunc(Date.now()), importedSha256: importedBaseSha },
    )
    await writeFile(importedPath, Buffer.concat([Buffer.from(importedBase, 'utf8'), Buffer.from('{"type":"user","partial":'), Buffer.from([0xc3])]), { mode: 0o600 })
    await writeFile(
      join(liveProjectDir, `${healthySiblingId}.jsonl`),
      `${JSON.stringify({ type: 'user', uuid: 's1', sessionId: healthySiblingId, cwd: targetWorkspace, message: { role: 'user', content: 'healthy sibling' } })}\n`,
      { mode: 0o600 },
    )
    const listedWithMidWrite = await listClaudeCaptureSessions(liveConfigRoot, { action: 'session.capture.list', owner })
    assert.deepEqual(
      listedWithMidWrite.items.map(item => item.sessionId),
      [healthySiblingId],
      'mid-write truncated imported tail must stay suppressed without aborting capture for healthy Claude Code sessions',
    )

    const freshCfgRoot = join(root, 'concurrent-fresh-config')
    await mkdir(freshCfgRoot, { recursive: true, mode: 0o700 })
    await writeFile(join(freshCfgRoot, 'settings.json'), JSON.stringify({ model: 'sonnet' }))
    const freshCtx = observedTestContext('claude-concurrent-mkdir')
    try {
      const freshAdapter = await mountPackedClaudeAdapter(freshCtx.context, root, {
        ...process.env,
        HOME: homeDir,
        ICODE_CLAUDE_COMMAND: claudeBin,
        CLAUDE_CONFIG_DIR: freshCfgRoot,
      }, { dataDir: join(root, 'fresh-data') })
      const freshProbe = await freshAdapter.call({ action: 'adapter.probe' })
      const freshInstallation = {
        id: 'claude-code',
        kind: 'cli',
        entry: freshProbe.entry,
        target: freshProbe.target,
        version: freshProbe.provider.version,
        configRoot: freshProbe.configRoot,
        runtimeBindingDigest: freshProbe.launch.binding,
        status: 'ready',
        checkedAt: new Date().toISOString(),
      }
      const reqA = 'req-concurrent-a'
      const reqB = 'req-concurrent-b'
      await Promise.all([
        freshAdapter.call({ command: { action: 'session.import.prepare', job: makeImportJob(reqA, 'session.import.prepare', complexPlan) }, installation: freshInstallation }, undefined, executionCaller),
        freshAdapter.call({ command: { action: 'session.import.prepare', job: makeImportJob(reqB, 'session.import.prepare', complexPlan) }, installation: freshInstallation }, undefined, executionCaller),
      ])
      const waitFreshStage = async (reqId: string, stages: string[]) => {
        for (let i = 0; i < 120; i++) {
          const r = await freshAdapter.call({ command: { action: 'session.import.get', job: makeImportJob(reqId, 'session.import.get') }, installation: freshInstallation }, undefined, executionCaller)
          if (r && stages.includes(r.stage)) return r
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        throw new Error(`Timed out waiting for ${reqId} -> ${stages.join('/')}`)
      }
      const [prepA, prepB] = await Promise.all([
        waitFreshStage(reqA, ['prepared', 'failed']),
        waitFreshStage(reqB, ['prepared', 'failed']),
      ])
      assert.equal(prepA.stage, 'prepared', prepA.diagnostic)
      assert.equal(prepB.stage, 'prepared', prepB.diagnostic)
      await Promise.all([
        freshAdapter.call({ command: { action: 'session.import.load', job: makeImportJob(reqA, 'session.import.load') }, installation: freshInstallation }, undefined, executionCaller),
        freshAdapter.call({ command: { action: 'session.import.load', job: makeImportJob(reqB, 'session.import.load') }, installation: freshInstallation }, undefined, executionCaller),
      ])
      const [loadA, loadB] = await Promise.all([
        waitFreshStage(reqA, ['loaded', 'failed']),
        waitFreshStage(reqB, ['loaded', 'failed']),
      ])
      assert.equal(loadA.stage, 'loaded', loadA.diagnostic)
      assert.equal(loadB.stage, 'loaded', loadB.diagnostic)
    } finally {
      await freshCtx.context.fiber.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Claude Code snapshot inspect and extract filter injected wrapper tags when deriving firstUserTitle', {
  category: 'unit',
  reason: 'Verifies inspectClaudeSnapshot and extractClaudeSnapshot skip Claude Code injected command/system wrapper messages and strip leading wrapper tags before real user prompts.',
}, async () => {
  const { inspectClaudeSnapshot, extractClaudeSnapshot } = await import('../../../domain/agent-adapter-claude-code/src/client/session-snapshot.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-claude-title-filter-')))
  try {
    const sid1 = '11111111-1111-4111-8111-111111111111'
    const file1 = join(root, `${sid1}.jsonl`)
    const lines1 = [
      {
        type: 'user',
        uuid: 'u-1',
        sessionId: sid1,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T10:00:00.000Z',
        message: { role: 'user', content: '<local-command-caveat>Caveat: local command output below</local-command-caveat>' },
      },
      {
        type: 'user',
        uuid: 'u-2',
        sessionId: sid1,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T10:00:01.000Z',
        message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' },
      },
      {
        type: 'user',
        uuid: 'u-3',
        sessionId: sid1,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T10:00:02.000Z',
        message: { role: 'user', content: '<local-command-stdout>Cleared</local-command-stdout>' },
      },
      {
        type: 'user',
        uuid: 'u-4',
        sessionId: sid1,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T10:00:03.000Z',
        message: { role: 'user', content: '<task-notification><task-id>t-1</task-id></task-notification>' },
      },
      {
        type: 'user',
        uuid: 'u-5',
        sessionId: sid1,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T10:00:04.000Z',
        message: { role: 'user', content: '<system-reminder>Internal context\nLine 2</system-reminder>\n\nFix OAuth callback timeout\nExtra details' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        sessionId: sid1,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T10:00:05.000Z',
        message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'Investigating.' }] },
      },
    ]
    await writeFile(file1, lines1.map(line => JSON.stringify(line)).join('\n') + '\n')
    const inspected1 = await inspectClaudeSnapshot(file1)
    const extracted1 = await extractClaudeSnapshot(file1)
    assert.equal(inspected1.title, 'Fix OAuth callback timeout')
    assert.equal(extracted1.index.title, 'Fix OAuth callback timeout')

    const sid2 = '22222222-2222-4222-8222-222222222222'
    const file2 = join(root, `${sid2}.jsonl`)
    const lines2 = [
      {
        type: 'user',
        uuid: 'u-1',
        sessionId: sid2,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T11:00:00.000Z',
        message: { role: 'user', content: '<local-command-caveat>unclosed injected block' },
      },
      {
        type: 'user',
        uuid: 'u-2',
        sessionId: sid2,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T11:00:01.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>Injected block only</system-reminder>' },
            { type: 'text', text: '<command-args>--flag</command-args>\nRefactor session scanner' },
          ],
        },
      },
    ]
    await writeFile(file2, lines2.map(line => JSON.stringify(line)).join('\n') + '\n')
    assert.equal((await inspectClaudeSnapshot(file2)).title, 'Refactor session scanner')
    assert.equal((await extractClaudeSnapshot(file2)).index.title, 'Refactor session scanner')

    const sid3 = '33333333-3333-4333-8333-333333333333'
    const file3 = join(root, `${sid3}.jsonl`)
    const lines3 = [
      {
        type: 'user',
        uuid: 'u-1',
        sessionId: sid3,
        cwd: '/workspace/app',
        timestamp: '2026-05-01T12:00:00.000Z',
        message: { role: 'user', content: '<system-reminder>Only reminder</system-reminder>' },
      },
    ]
    await writeFile(file3, lines3.map(line => JSON.stringify(line)).join('\n') + '\n')
    assert.equal((await inspectClaudeSnapshot(file3)).title, undefined)
    assert.equal((await extractClaudeSnapshot(file3)).index.title, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
