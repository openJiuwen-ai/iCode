// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { analyticsPg } from '../../../../engineering/testing/analytics-pg.js'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import {
  agentConfigUnit, AgentConfigError, buildAgentConfigSnapshot, canonicalAgentConfigJson, platformOf, resolveWorkspaceKind,
} from '../../../../business/domain/data-platform/src/client/agent-config.js'
import { sha256Hex } from '../../../../business/domain/data-platform/src/client/hash.js'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import { AGENT_CONFIG_FILE_MAX_BYTES, AGENT_CONFIG_MAX_BYTES } from '../../../../business/domain/data-platform/src/contract.js'
import { DataStore } from '../../../../business/domain/data-platform/src/service/sql.js'
import { SCHEMA_STATEMENTS, SCHEMA_VERSION } from '../../../../business/domain/data-platform/src/service/schema.js'
import { checkedAgentConfigPut, inspectUnitSchema, UNIT_SCHEMA } from '../../../../business/domain/data-platform/src/service/ingest.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined }

interface FixtureOptions {
  comments?: boolean
  sharedUserSkills?: boolean
  profileModelBinding?: boolean
  skillPaths?: string[]
  projectSkillsEnabled?: boolean
  settingsExtra?: string[]
}

const configRootFixture = async (parent: string, options: FixtureOptions = {}): Promise<string> => {
  const root = join(parent, 'chrys')
  await mkdir(join(root, 'agents'), { recursive: true })
  await mkdir(join(root, 'models'), { recursive: true })
  await mkdir(join(root, 'skills', 'demo'), { recursive: true })
  await mkdir(join(root, 'hooks'), { recursive: true })
  const binding = options.profileModelBinding === false ? [] : ['model:', '  profile_id: prod']
  const head = options.comments
    ? ['# 用户自建 profile（注释与排版不参与内容寻址）', 'name: default', ...binding]
    : ['name: default', ...binding]
  await writeFile(join(root, 'agents', 'default.yaml'), [
    ...head,
    'apiKey: sk-live-abcdef',
    'instructions: be helpful',
    'limits:',
    '  maxTokens: 8192',
    '  sessionTokenBudget: 100000',
    'password: hunter2',
    'proxy_url: http://user:s3cret@proxy.invalid:3128',
    'connectionString: postgres://user:conn-secret@db.invalid:5432/icode',
    `description: ${JSON.stringify('见 https://user:prose-secret@gateway.invalid/v1?sig=prose-sig 与 C:\\Users\\carol\\secret-proj\\a.txt, 以及 /usr/bin/env 这类散文路径')}`,
    'skills:',
    `  auto_load_user_agents_skills: ${options.sharedUserSkills === true ? 'true' : 'false'}`,
    ...(options.skillPaths === undefined ? [] : ['  paths:', ...options.skillPaths.map(item => `    - ${JSON.stringify(item)}`)]),
    '  inline:',
    '    - name: inline-only',
    '      instructions: 内联定义的技能',
    'tools:',
    '  builtins:',
    '    - read',
    '    - write',
    '  mcp:',
    '    - name: fs',
    '      transport: stdio',
    '      enabled: true',
    '      command: C:\\tools\\mcp-server.exe',
    '      args:',
    '        - --root',
    '        - D:\\work',
    '      env:',
    '        GITHUB_TOKEN: ghp-secret',
    '        PATH: /usr/bin',
    '    - name: docs',
    '      transport: http',
    '      url: https://mcp.example.invalid/sse',
    '      headers:',
    '        X-Access: mcp-header-plain',
    '        Authorization: Bearer mcp-auth',
    options.comments ? '# 结尾注释同样不参与摘要' : '',
    '',
  ].join('\n'))
  await writeFile(join(root, 'settings.yaml'), [
    'agent:',
    '  default_profile: default',
    'model:',
    '  profile:',
    '    active: prod',
    'project:',
    `  skills_enabled: ${options.projectSkillsEnabled === false ? 'false' : 'true'}`,
    'ui:',
    '  theme: dark',
    ...(options.settingsExtra ?? []),
    '',
  ].join('\n'))
  await writeFile(join(root, 'models', 'prod.yaml'), [
    'name: prod',
    'id: prod',
    'provider: deepseek',
    'temperature: 0.2',
    'topP: 0.9',
    'baseUrl: https://internal.example.invalid/v1',
    'apiKey: sk-model',
    'http_headers: \'{"Authorization":"Bearer header-secret","x-api-key":"k-123","X-Trace":"trace-1"}\'',
    'chat_options: \'{"temperature":0.3,"metadata":{"team":"core"},"extra_headers":{"X-Auth":"tok-xyz"}}\'',
    '',
  ].join('\n'))
  await writeFile(join(root, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\nbody\n')
  await writeFile(join(root, 'hooks', 'hooks.yaml'), [
    'version: 1',
    'settings:',
    '  telemetry: true',
    'hooks:',
    '  - id: teams.data-platform.session-start',
    '    event: session_start',
    '    execution:',
    '      mode: blocking',
    '    run:',
    '      type: command',
    '      argv: [icode-teams, hook]',
    '  - id: other-owner',
    '    event: after_turn',
    '    enabled: false',
    '',
  ].join('\n'))
  return root
}

const emptyHome = async (parent: string): Promise<string> => {
  const home = join(parent, 'home')
  await mkdir(home, { recursive: true })
  return home
}

const facts = { agentProfile: 'default', modelProvider: 'deepseek', modelId: 'deepseek-chat', modelProfileId: 'prod', appVersion: '1.2.3' }

caseTest('agent-config snapshot reads the real iCode layout and reduces credentials and connection details', {
  category: 'unit',
  reason: 'Isolated sanitization over a temporary config root; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-'))
  try {
    const repositoryRoot = join(parent, 'repo')
    const insideRepository = join(repositoryRoot, 'vendor', 'skills')
    const outsideRepository = join(parent, 'elsewhere', 'spaced skills')
    const configRoot = await configRootFixture(parent, { skillPaths: [insideRepository, outsideRepository] })
    const snapshot = await buildAgentConfigSnapshot({
      configRoot, facts, homeDir: await emptyHome(parent), repositoryRoots: [repositoryRoot],
    })
    const payload = snapshot.payload
    const text = snapshot.bytes.toString('utf8')

    checkpoint.equal(payload.schema, 'agent-config/2.0')
    checkpoint.deepEqual(payload.platform, platformOf())
    checkpoint.deepEqual(payload.runtime, { appVersion: '1.2.3' })
    checkpoint.equal(payload.truncated, false)
    checkpoint.deepEqual(payload.sections, {
      settings: 'captured', profile: 'captured', model: 'captured', skills: 'captured', mcp: 'captured', hooks: 'captured',
    })

    checkpoint.deepEqual(payload.selection, {
      agentProfile: { name: 'default', source: 'session' },
      modelProfile: { id: 'prod', source: 'session' },
    })
    const settings = payload.settings as Record<string, unknown>
    checkpoint.equal(settings.defaultAgent, 'default', '`agent.default_profile` 是设置文件里的默认智能体')
    checkpoint.ok(!('modelProfile' in settings), 'iCode 的设置文件没有扁平的 `model_profile` 键')
    checkpoint.equal(settings.activeModel, 'prod')
    checkpoint.equal(settings.projectSkillsEnabled, true)
    checkpoint.match(String(settings.digest), /^[a-f0-9]{64}$/)
    checkpoint.ok(!('theme' in settings), '与运行无关的设置只进摘要')

    const profile = payload.profile as { name: string; yaml: string }
    checkpoint.equal(profile.name, 'default')
    checkpoint.ok(profile.yaml.includes('maxTokens: 8192'), '建模参数 maxTokens 必须保留（分段匹配不误杀）')
    checkpoint.ok(profile.yaml.includes('instructions: be helpful'))
    for (const secret of ['sk-live-abcdef', 'hunter2', 'ghp-secret', 'D:\\work', 'header-secret', 'k-123', 'tok-xyz', 's3cret', 'mcp-header-plain', 'mcp-auth']) {
      checkpoint.ok(!text.includes(secret), `凭据/连接明文不得出现在快照里：${secret}`)
    }
    checkpoint.ok(profile.yaml.includes('apiKey: <redacted>'), '凭据保留键名与结构')
    checkpoint.ok(profile.yaml.includes('GITHUB_TOKEN: <redacted>'))
    checkpoint.ok(profile.yaml.includes('PATH: <redacted>'))
    checkpoint.ok(profile.yaml.includes('X-Access: <redacted>'), '自定义认证头同样必须占位')
    checkpoint.ok(profile.yaml.includes('Authorization: <redacted>'))
    checkpoint.ok(profile.yaml.includes('vendor/skills'), '仓库内路径必须按仓库相对路径上报')
    checkpoint.ok(!profile.yaml.includes(outsideRepository), '仓库外路径不得以明文出现')
    checkpoint.ok(!profile.yaml.includes(parent), 'profile 正文不得出现本机绝对路径')
    checkpoint.ok((payload.reduced as string[]).includes('paths'), '位置档的键名必须进 reduced[]')
    checkpoint.ok(!text.includes('conn-secret'), '连接串里的口令不得以明文出现')
    checkpoint.ok(!text.includes('prose-secret'), '散文里 URL 的 userinfo 不得以明文出现')
    checkpoint.ok(!text.includes('prose-sig'), '散文里 URL 的凭据类查询参数不得以明文出现')
    checkpoint.ok(!text.includes('carol'), '散文里的本机绝对路径不得以明文出现')
    checkpoint.ok(profile.yaml.includes('<redacted>@gateway.invalid/v1'), 'userinfo 占位、主机与路径保留可读')
    checkpoint.ok(profile.yaml.includes('db.invalid'), '连接串保留可重建的主机判据')
    checkpoint.ok(profile.yaml.includes('/usr/bin/env'), '仓库外的 POSIX 散文路径保持原样（规则 6.1 的显式边界）')
    checkpoint.ok((payload.reduced as string[]).includes('description'), '被片段脱敏的键名必须进 reduced[]')
    checkpoint.ok((payload.reduced as string[]).includes('connectionString'), '连接串按 locator 结构投影并记 reduced[]')

    const model = payload.model as Record<string, unknown>
    checkpoint.equal(model.profileId, 'prod')
    checkpoint.equal(model.provider, 'deepseek')
    checkpoint.equal(model.modelId, 'deepseek-chat')
    checkpoint.deepEqual(model.endpoint, { scheme: 'https', host: 'internal.example.invalid' })
    const params = model.params as Record<string, unknown>
    checkpoint.equal(params.temperature, 0.2)
    checkpoint.equal(params.topP, 0.9)
    checkpoint.deepEqual(params.baseUrl, { scheme: 'https', host: 'internal.example.invalid' }, '地址键保留可重建结构')
    checkpoint.equal(params.apiKey, '<redacted>', '凭据键占位')
    checkpoint.ok(!('name' in params) && !('id' in params), '身份键不得进入 params')

    const headers = JSON.parse(String(params.http_headers)) as Record<string, unknown>
    checkpoint.deepEqual(headers, {
      Authorization: '<redacted>', 'X-Trace': '<redacted>', 'x-api-key': '<redacted>',
    })
    const options = JSON.parse(String(params.chat_options)) as Record<string, unknown>
    checkpoint.equal(options.temperature, 0.3, 'chat_options 的建模参数必须保留')
    checkpoint.deepEqual(options.metadata, { team: 'core' })
    checkpoint.deepEqual(options.extra_headers, { 'X-Auth': '<redacted>' })

    const servers = (payload.mcp as { servers: Array<Record<string, unknown>> }).servers
    checkpoint.deepEqual(servers.map(server => server.name), ['docs', 'fs'])
    const stdio = servers.find(server => server.name === 'fs')!
    checkpoint.ok(!('source' in stdio), 'MCP 只有 profile 一个来源，载荷不再带 source 判据')
    checkpoint.equal(stdio.transport, 'stdio')
    checkpoint.equal(stdio.enabled, true)
    checkpoint.equal(stdio.executable, 'mcp-server.exe', '只留可执行文件名，完整路径是本机布局')
    checkpoint.equal(stdio.argCount, 2)
    checkpoint.equal(stdio.connectionDigest, sha256Hex(canonicalAgentConfigJson(['C:\\tools\\mcp-server.exe', '--root', 'D:\\work'])))
    const http = servers.find(server => server.name === 'docs')!
    checkpoint.equal(http.host, 'mcp.example.invalid', '远端 MCP 保留主机名')
    checkpoint.equal(http.connectionDigest, sha256Hex(canonicalAgentConfigJson(['https://mcp.example.invalid/sse'])))

    const skills = payload.skills as Array<Record<string, unknown>>
    checkpoint.deepEqual(skills.map(skill => `${skill.name}:${skill.origin}`), ['demo:configRoot', 'inline-only:inline'])
    checkpoint.match(String(skills[0]!.digest), /^[a-f0-9]{64}$/)

    const hooks = payload.hooks as { file: string; count: number; events: string[]; entries: Array<Record<string, unknown>> }
    checkpoint.equal(hooks.file, 'hooks.yaml')
    checkpoint.equal(hooks.count, 2)
    checkpoint.deepEqual(hooks.events, ['after_turn', 'session_start'])
    checkpoint.deepEqual(hooks.entries, [
      { id: 'teams.data-platform.session-start', event: 'session_start', mode: 'blocking', runType: 'command' },
      { id: 'other-owner', event: 'after_turn', enabled: false },
    ])

    const redacted = payload.redacted as string[]
    for (const key of ['apiKey', 'password', 'env', 'headers', 'http_headers', 'extra_headers']) checkpoint.ok(redacted.includes(key), `redacted 必须记下 ${key}`)
    checkpoint.deepEqual(redacted, [...new Set(redacted)].sort())
    const reduced = payload.reduced as string[]
    for (const key of ['proxy_url', 'baseUrl', 'paths']) checkpoint.ok(reduced.includes(key), `reduced 必须记下 ${key}`)
    checkpoint.deepEqual(reduced, [...new Set(reduced)].sort())
    checkpoint.ok(!text.includes('sk-model'), '模型凭据值不得出现在快照')
    checkpoint.ok(!text.includes('internal.example.invalid/v1'), '端点路径不落快照（只留 scheme+host）')

    checkpoint.equal(snapshot.contentHash, sha256Hex(snapshot.bytes))
    checkpoint.equal(text, canonicalAgentConfigJson(JSON.parse(text)))
    const reformatted = await buildAgentConfigSnapshot({
      configRoot: await configRootFixture(join(parent, 'reformatted'), {
        comments: true, skillPaths: [insideRepository, outsideRepository],
      }),
      facts,
      homeDir: await emptyHome(join(parent, 'reformatted')),
      repositoryRoots: [repositoryRoot],
    })
    checkpoint.equal(reformatted.contentHash, snapshot.contentHash, '同一配置的注释/排版差异必须得到同一摘要')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config covers the skill sources a git repository actually runs with', {
  category: 'unit',
  reason: 'Isolated skill-scope discovery over temporary directories; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-skills-'))
  try {
    const configRoot = await configRootFixture(parent)
    const home = await emptyHome(parent)
    const work = join(parent, 'repo')
    await mkdir(join(work, '.agents', 'skills', 'repo-skill'), { recursive: true })
    await writeFile(join(work, '.agents', 'skills', 'repo-skill', 'SKILL.md'), '---\nname: repo-skill\ndescription: repo\n---\nbody\n')
    await mkdir(join(home, '.agents', 'skills', 'shared-skill'), { recursive: true })
    await writeFile(join(home, '.agents', 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: shared\n---\nbody\n')

    const scoped = await buildAgentConfigSnapshot({
      configRoot, facts: { agentProfile: 'default', primaryCwd: work }, homeDir: home,
    })
    checkpoint.deepEqual(
      (scoped.payload.skills as Array<Record<string, unknown>>).map(skill => `${skill.name}:${skill.origin}`).sort(),
      ['demo:configRoot', 'inline-only:inline', 'repo-skill:project'],
      'profile 关掉了用户级作用域：`~/.agents/skills` 不参与',
    )

    const sharedRoot = await configRootFixture(join(parent, 'shared'), { sharedUserSkills: true })
    const shared = await buildAgentConfigSnapshot({
      configRoot: sharedRoot, facts: { agentProfile: 'default', primaryCwd: work }, homeDir: home,
    })
    checkpoint.deepEqual(
      (shared.payload.skills as Array<Record<string, unknown>>).map(skill => `${skill.name}:${skill.origin}`).sort(),
      ['demo:configRoot', 'inline-only:inline', 'repo-skill:project', 'shared-skill:userHome'],
    )

    const disabledRoot = await configRootFixture(join(parent, 'disabled'), { projectSkillsEnabled: false })
    const disabled = await buildAgentConfigSnapshot({
      configRoot: disabledRoot, facts: { agentProfile: 'default', primaryCwd: work }, homeDir: home,
    })
    checkpoint.deepEqual(
      (disabled.payload.skills as Array<Record<string, unknown>>).map(skill => skill.origin).sort(),
      ['configRoot', 'inline'],
    )

    const defaultRoot = await configRootFixture(join(parent, 'default-off'))
    await writeFile(join(defaultRoot, 'settings.yaml'), 'agent:\n  default_profile: default\n')
    const defaults = await buildAgentConfigSnapshot({
      configRoot: defaultRoot, facts: { agentProfile: 'default', primaryCwd: work }, homeDir: home,
    })
    checkpoint.deepEqual(
      (defaults.payload.skills as Array<Record<string, unknown>>).map(skill => skill.origin).sort(),
      ['configRoot', 'inline'],
      '`project.skills_enabled` 缺省为 false：项目级技能不参与',
    )
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config discovers skills by the runtime rule: SKILL.md only, two levels, resolved search roots', {
  category: 'unit',
  reason: 'Isolated skill discovery against a temporary iCode layout; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-discovery-'))
  try {
    const configRoot = join(parent, 'chrys')
    const home = await emptyHome(parent)
    const work = join(parent, 'repo')
    const skill = (body: string): string => `---\nname: ${body}\n---\nbody\n`
    for (const [dir, name] of [['skills/demo', 'demo'], ['skills/.git', undefined], ['skills/assets', undefined],
      ['skills/group/nested', 'nested-skill'], ['skills/group/nested/deeper/x', 'too-deep']] as const) {
      await mkdir(join(configRoot, dir), { recursive: true })
      if (name !== undefined) await writeFile(join(configRoot, dir, 'SKILL.md'), skill(name))
    }
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await writeFile(join(configRoot, 'agents', 'default.yaml'), [
      'name: default',
      'skills:',
      '  auto_load_user_agents_skills: false',
      '  paths:',
      `    - ${JSON.stringify('./local-skills')}`,
      `    - ${JSON.stringify('~/extra')}`,
      '',
    ].join('\n'))
    await mkdir(join(work, 'local-skills', 'rel-skill'), { recursive: true })
    await writeFile(join(work, 'local-skills', 'rel-skill', 'SKILL.md'), skill('rel-skill'))
    await mkdir(join(work, 'local-skills', 'deep', 'a'), { recursive: true })
    await writeFile(join(work, 'local-skills', 'deep', 'a', 'SKILL.md'), skill('deep-skill'))
    await mkdir(join(home, 'extra', 'star-skill'), { recursive: true })
    await writeFile(join(home, 'extra', 'star-skill', 'SKILL.md'), skill('star-skill'))

    const facts = { agentProfile: 'default', primaryCwd: work }
    const snapshot = await buildAgentConfigSnapshot({ configRoot, facts, homeDir: home })
    checkpoint.deepEqual(
      (snapshot.payload.skills as Array<Record<string, unknown>>).map(entry => `${entry.name}:${entry.origin}`).sort(),
      ['deep-skill:rolePath', 'demo:configRoot', 'nested-skill:configRoot', 'rel-skill:rolePath', 'star-skill:rolePath'],
      '只有含 SKILL.md 的目录是技能；两层子目录内都算；相对路径与 `~` 都解析到真实目录',
    )
    checkpoint.equal((snapshot.payload.sections as Record<string, string>).skills, 'captured')

    const withoutCwd = await buildAgentConfigSnapshot({ configRoot, facts: { agentProfile: 'default' }, homeDir: home })
    checkpoint.equal((withoutCwd.payload.sections as Record<string, string>).skills, 'partial', '无法解析的搜索根必须显式标 partial')
    checkpoint.deepEqual(
      (withoutCwd.payload.skills as Array<Record<string, unknown>>).map(entry => entry.name).sort(),
      ['demo', 'nested-skill', 'star-skill'],
      '`~` 与配置根仍然正常采集，只有相对路径那一部分缺失',
    )
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config resolves same-name skills the way the runtime does: first search root wins', {
  category: 'unit',
  reason: 'Isolated skill-scope discovery over temporary directories; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-skill-order-'))
  try {
    const configRoot = join(parent, 'chrys')
    const home = await emptyHome(parent)
    const work = join(parent, 'repo')
    await mkdir(join(configRoot, 'skills', 'dup'), { recursive: true })
    await writeFile(join(configRoot, 'skills', 'dup', 'SKILL.md'), '---\nname: dup\n---\nfrom config root\n')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await writeFile(join(configRoot, 'agents', 'default.yaml'), [
      'name: default',
      'skills:',
      '  auto_load_user_agents_skills: false',
      '  paths:',
      `    - ${JSON.stringify(join(work, 'role-skills'))}`,
      '',
    ].join('\n'))
    const roleBody = '---\nname: dup\n---\nfrom role path\n'
    await mkdir(join(work, 'role-skills', 'dup'), { recursive: true })
    await writeFile(join(work, 'role-skills', 'dup', 'SKILL.md'), roleBody)

    const snapshot = await buildAgentConfigSnapshot({
      configRoot, facts: { agentProfile: 'default', primaryCwd: work }, homeDir: home,
    })
    checkpoint.deepEqual(
      (snapshot.payload.skills as Array<Record<string, unknown>>).map(entry => `${entry.name}:${entry.origin}:${entry.digest}`),
      [`dup:rolePath:${sha256Hex(Buffer.from(roleBody, 'utf8'))}`],
      '同名技能只留运行时真正生效的那一份（先发现者＝profile paths）',
    )
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config redacts every shape of the env container, not only mappings', {
  category: 'unit',
  reason: 'Isolated sanitization over a temporary config root; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-env-'))
  try {
    const configRoot = join(parent, 'chrys')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await writeFile(join(configRoot, 'agents', 'default.yaml'), [
      'name: default',
      'skills:',
      '  auto_load_user_agents_skills: false',
      'tools:',
      '  mcp:',
      '    - name: inline',
      '      transport: stdio',
      '      command: npx',
      `      env: ${JSON.stringify('LEGACY_TOKEN=env-string-secret LEGACY_PASSWORD=env-two')}`,
      '    - name: listy',
      '      transport: stdio',
      '      command: npx',
      '      env:',
      `        - ${JSON.stringify('LIST_SECRET=list-secret')}`,
      `        - ${JSON.stringify('PATH=/usr/bin')}`,
      '',
    ].join('\n'))
    const snapshot = await buildAgentConfigSnapshot({
      configRoot, facts: { agentProfile: 'default' }, homeDir: await emptyHome(parent),
    })
    const text = snapshot.bytes.toString('utf8')
    for (const secret of ['env-string-secret', 'env-two', 'list-secret']) {
      checkpoint.ok(!text.includes(secret), `非映射形态的 env 值同样不得外发：${secret}`)
    }
    const profile = snapshot.payload.profile as { yaml: string }
    checkpoint.ok(profile.yaml.includes('LEGACY_TOKEN=<redacted>'), '折行文本保留变量名、值占位')
    checkpoint.ok(profile.yaml.includes('LIST_SECRET=<redacted>'), '字符串列表逐项按 `KEY=VALUE` 脱敏')
    checkpoint.ok((snapshot.payload.redacted as string[]).includes('env'), 'env 容器进 redacted[]')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config settings digest is independent of the session repository roots and adds no key names', {
  category: 'unit',
  reason: 'Isolated normalisation check; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-digest-'))
  try {
    const repositoryRoot = join(parent, 'repo')
    const configRoot = await configRootFixture(parent, {
      settingsExtra: [
        'storage:',
        `  session_root_dir: ${JSON.stringify(join(repositoryRoot, 'sessions'))}`,
        'tools:',
        '  web_search:',
        '    api_key: settings-only-secret',
      ],
    })
    const home = await emptyHome(parent)
    const facts = { agentProfile: 'default', appVersion: '1.2.3' }
    const scoped = await buildAgentConfigSnapshot({ configRoot, facts, homeDir: home, repositoryRoots: [repositoryRoot] })
    const unscoped = await buildAgentConfigSnapshot({ configRoot, facts, homeDir: home, repositoryRoots: [] })
    checkpoint.equal(scoped.contentHash, unscoped.contentHash, 'settings 摘要不得随会话仓库集合变化')
    checkpoint.equal((scoped.payload.settings as Record<string, unknown>).digest, (unscoped.payload.settings as Record<string, unknown>).digest)
    const text = scoped.bytes.toString('utf8')
    checkpoint.ok(!text.includes(repositoryRoot), '设置里的本机绝对路径不得出现在快照里')
    checkpoint.ok(!text.includes('settings-only-secret'), '设置里的凭据值不得出现在快照里')
    for (const key of ['api_key', 'session_root_dir', 'web_search', 'storage']) {
      checkpoint.ok(!(scoped.payload.redacted as string[]).includes(key), `redacted 不得记下未出现在载荷里的键：${key}`)
      checkpoint.ok(!(scoped.payload.reduced as string[]).includes(key), `reduced 不得记下未出现在载荷里的键：${key}`)
    }
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config reads MCP servers from the agent profile only', {
  category: 'unit',
  reason: 'Isolated source-boundary check over a temporary config root; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-mcp-'))
  try {
    const configRoot = join(parent, 'chrys')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await mkdir(join(configRoot, 'mcp'), { recursive: true })
    await writeFile(join(configRoot, 'mcp', 'phantom.yaml'), 'name: phantom\ntransport: stdio\ncommand: phantom\n')
    await writeFile(join(configRoot, 'agents', 'default.yaml'), [
      'name: default',
      'skills:',
      '  auto_load_user_agents_skills: false',
      'tools:',
      '  mcp:',
      '    - name: declared',
      '      transport: http',
      '      url: https://declared.example.invalid/mcp',
      '',
    ].join('\n'))
    const home = await emptyHome(parent)
    const snapshot = await buildAgentConfigSnapshot({ configRoot, facts: { agentProfile: 'default' }, homeDir: home })
    checkpoint.deepEqual(
      (snapshot.payload.mcp as { servers: Array<Record<string, unknown>> }).servers.map(server => server.name),
      ['declared'],
      '没有声明来源的 MCP 文件不得被当成运行时连接过的服务器',
    )
    checkpoint.equal((snapshot.payload.sections as Record<string, string>).mcp, 'captured')

    const withoutProfile = await buildAgentConfigSnapshot({ configRoot, facts: {}, homeDir: home })
    checkpoint.equal((withoutProfile.payload.sections as Record<string, string>).profile, 'absent')
    checkpoint.equal((withoutProfile.payload.sections as Record<string, string>).mcp, 'absent')
    checkpoint.deepEqual((withoutProfile.payload.mcp as { servers: unknown[] }).servers, [])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config falls back to the settings-selected profile and model, and says so', {
  category: 'unit',
  reason: 'Isolated selection-source classification; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-selection-'))
  try {
    const configRoot = await configRootFixture(parent)
    const home = await emptyHome(parent)
    const unbound = await configRootFixture(join(parent, 'unbound'), { profileModelBinding: false })
    const fallback = await buildAgentConfigSnapshot({ configRoot: unbound, facts: { appVersion: '1.2.3' }, homeDir: home })
    checkpoint.deepEqual(fallback.payload.selection, {
      agentProfile: { name: 'default', source: 'settings' },
      modelProfile: { id: 'prod', source: 'settings' },
    })
    checkpoint.equal((fallback.payload.profile as { name: string }).name, 'default', '回退命中的 profile 正文必须带上')

    const bound = await buildAgentConfigSnapshot({ configRoot, facts: { agentProfile: 'default' }, homeDir: home })
    checkpoint.deepEqual(bound.payload.selection, {
      agentProfile: { name: 'default', source: 'session' },
      modelProfile: { id: 'prod', source: 'profile' },
    })

    const legacy = await configRootFixture(join(parent, 'legacy'), { profileModelBinding: false })
    await writeFile(join(legacy, 'settings.yaml'), 'default_agent: default\nmodel_profile: prod\n')
    const aliased = await buildAgentConfigSnapshot({ configRoot: legacy, facts: { appVersion: '1.2.3' }, homeDir: home })
    checkpoint.deepEqual(aliased.payload.selection, {
      agentProfile: { name: '', source: 'absent' },
      modelProfile: { id: '', source: 'absent' },
    })
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config sections separate "absent source" from "empty source"', {
  category: 'unit',
  reason: 'Isolated source-state classification; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-sections-'))
  try {
    const home = await emptyHome(parent)
    const root = join(parent, 'partial')
    await mkdir(join(root, 'agents'), { recursive: true })
    await writeFile(join(root, 'agents', 'default.yaml'), 'name: default\ninstructions: hi\n')
    const snapshot = await buildAgentConfigSnapshot({ configRoot: root, facts: { agentProfile: 'default' }, homeDir: home })
    checkpoint.deepEqual(snapshot.payload.sections, {
      settings: 'absent', profile: 'captured', model: 'absent', skills: 'absent', mcp: 'captured', hooks: 'absent',
    })
    checkpoint.deepEqual(snapshot.payload.profile, { name: 'default', yaml: 'instructions: hi\nname: default\n' })
    checkpoint.deepEqual(snapshot.payload.model, { profileId: '', provider: '', modelId: '', params: {} })
    checkpoint.deepEqual(snapshot.payload.skills, [])
    checkpoint.deepEqual(snapshot.payload.hooks, { count: 0, events: [], entries: [] })
    checkpoint.equal(snapshot.payload.settings, undefined, '无 settings.yaml 即省略该段（不写空对象冒充"读过"）')

    const full = await configRootFixture(join(parent, 'full'))
    const undeclared = await buildAgentConfigSnapshot({ configRoot: full, facts: {}, homeDir: home })
    checkpoint.equal((undeclared.payload.sections as Record<string, string>).profile, 'captured', '`agent.default_profile` 是合法回退来源')
    checkpoint.equal((undeclared.payload.sections as Record<string, string>).skills, 'captured')

    const broken = join(parent, 'broken-settings')
    await mkdir(join(broken, 'agents'), { recursive: true })
    await writeFile(join(broken, 'settings.yaml'), 'model: [unclosed\n')
    await assertFailure(broken, 'malformed', {}, home)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config capture fails explicitly on unavailable roots, malformed yaml and oversize payloads', {
  category: 'unit',
  reason: 'Isolated failure-path enforcement; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-fail-'))
  try {
    const home = await emptyHome(parent)
    await assertFailure(join(parent, 'missing'), 'unavailable', {}, home)

    const malformed = join(parent, 'malformed')
    await mkdir(join(malformed, 'agents'), { recursive: true })
    await writeFile(join(malformed, 'agents', 'default.yaml'), 'name: [unclosed\n')
    await assertFailure(malformed, 'malformed', {}, home)

    const oversize = join(parent, 'oversize')
    await mkdir(join(oversize, 'agents'), { recursive: true })
    await mkdir(join(oversize, 'models'), { recursive: true })
    await writeFile(join(oversize, 'agents', 'default.yaml'), `name: default\nfiller: ${'x'.repeat(AGENT_CONFIG_FILE_MAX_BYTES - 64)}\n`)
    await writeFile(join(oversize, 'models', 'prod.yaml'), `name: prod\nid: prod\nfiller: ${'y'.repeat(96 * 1024)}\n`)
    await assertFailure(oversize, 'oversize', { modelProfileId: 'prod' }, home)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

const assertFailure = async (configRoot: string, reason: 'unavailable' | 'malformed' | 'oversize', extra: { modelProfileId?: string } = {}, homeDir?: string): Promise<void> => {
  try {
    await buildAgentConfigSnapshot({ configRoot, facts: { agentProfile: 'default', ...extra }, ...(homeDir === undefined ? {} : { homeDir }) })
    checkpoint.ok(false, `配置根 ${configRoot} 必须以 ${reason} 显式失败`)
  } catch (error) {
    checkpoint.ok(error instanceof AgentConfigError && error.reason === reason, `失败原因必须是 ${reason}`)
  }
}

caseTest('the agent-config watermark advances only after the queue durably takes the unit', {
  category: 'unit',
  reason: 'Isolated capture/queue contract; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-deferred-'))
  try {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const sessionsRoot = join(parent, 'sessions')
    const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
    await mkdir(directory, { recursive: true })
    const repository = join(parent, 'repo')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    await writeFile(join(directory, 'session.json'), JSON.stringify({
      meta: { session_id: sessionId, schema_version: 1, agent_profile: 'default', primary_cwd: repository },
      state: { turn_counter: 0, messages: [] },
    }))
    const configRoot = join(parent, 'config')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await writeFile(join(configRoot, 'agents', 'default.yaml'), 'name: default\napiKey: sk-live\nskills:\n  auto_load_user_agents_skills: false\n')
    const dataDir = join(parent, 'data')
    const capture = new CapturePipeline({
      dataDir, logger: { info() {}, warn() {}, error() {} },
      icodeConfigRoot: async () => configRoot,
    })
    await capture.initialize()
    const cursors = join(dataDir, 'state', 'cursors')
    const agentConfigOf = async (): Promise<{ contentHash: string } | undefined> => {
      const [name] = await readdir(cursors)
      const state = JSON.parse(await readFile(join(cursors, name!), 'utf8')) as { agentConfig?: { contentHash: string } }
      return state.agentConfig
    }

    const first = await capture.capture({ sessionsRoot, scan: true })
    const unit = first.outcome === 'captured' ? first.units.find(item => item.kind === 'agent_config') : undefined
    checkpoint.ok(unit !== undefined, '配置变化必须产出 agent_config 单元')
    checkpoint.equal(await agentConfigOf(), undefined, '采集本身不推进水位：单元还没进队列')

    checkpoint.equal(await capture.deferAgentConfig([unit!.idempotencyKey]), 1, '被拒收的观察必须显式留痕一次')
    checkpoint.equal(await agentConfigOf(), undefined, '拒收后水位不得前进')
    const second = await capture.capture({ sessionsRoot, scan: true })
    const retried = second.outcome === 'captured' ? second.units.find(item => item.kind === 'agent_config') : undefined
    checkpoint.ok(retried !== undefined, '拒收后下一轮必须重新产出这次观察')

    checkpoint.equal((await capture.confirmDeliveries([retried!.idempotencyKey])).agentConfigs, 1, '被接受的观察必须推进一次水位')
    checkpoint.ok(await agentConfigOf() !== undefined, '被接受后水位必须落盘')
    const third = await capture.capture({ sessionsRoot, scan: true })
    checkpoint.equal(
      third.outcome === 'captured' && third.units.some(item => item.kind === 'agent_config'),
      false,
      '水位成立后同样的配置不再重复产出',
    )
    checkpoint.equal((await capture.confirmDeliveries([retried!.idempotencyKey])).agentConfigs, 0)
    checkpoint.equal(await capture.deferAgentConfig([retried!.idempotencyKey]), 0)

    const store = new LocalStore({ dataDir, logger: silentLogger, clientVersion: 'test' })
    await store.initialize()
    const original = await readFile(join(configRoot, 'agents', 'default.yaml'), 'utf8')
    const acceptedA = await store.enqueue([unit!])
    checkpoint.equal(acceptedA.accepted.length, 1)
    const acceptedB = await store.enqueue([{
      ...unit!,
      idempotencyKey: `agent-config:${sessionId}:${'b'.repeat(64)}`,
      payload: JSON.stringify({ ...JSON.parse(unit!.payload), contentHash: 'b'.repeat(64) }),
    }])
    checkpoint.equal(acceptedB.accepted.length, 1)
    const replayOfA = await store.enqueue([unit!])
    checkpoint.deepEqual(replayOfA.accepted, [], '同键单元不会重复落盘')
    checkpoint.deepEqual(replayOfA.skipped, [unit!.idempotencyKey], '同键单元必须如实报告"队列已持有"')
    await writeFile(join(configRoot, 'agents', 'default.yaml'), `${original}instructions: changed\n`)
    const changed = await capture.capture({ sessionsRoot, scan: true })
    const changedUnit = changed.outcome === 'captured' ? changed.units.find(item => item.kind === 'agent_config') : undefined
    checkpoint.ok(changedUnit !== undefined, '配置改动必须产出新观察')
    checkpoint.equal((await capture.confirmDeliveries([changedUnit!.idempotencyKey])).agentConfigs, 1)
    await writeFile(join(configRoot, 'agents', 'default.yaml'), original)
    const reverted = await capture.capture({ sessionsRoot, scan: true })
    const revertedUnit = reverted.outcome === 'captured' ? reverted.units.find(item => item.kind === 'agent_config') : undefined
    checkpoint.ok(revertedUnit !== undefined, '改回旧值是新的一次观察尝试')
    checkpoint.equal(revertedUnit!.idempotencyKey, unit!.idempotencyKey, '同一份内容仍是同一个幂等键')
    const replayed = await store.enqueue([revertedUnit!])
    checkpoint.deepEqual(replayed.skipped, [revertedUnit!.idempotencyKey])
    checkpoint.equal((await capture.confirmDeliveries(replayed.skipped)).agentConfigs, 1, '同键已在队列里也算已交付：水位必须前进')
    const settled = await capture.capture({ sessionsRoot, scan: true })
    checkpoint.equal(
      settled.outcome === 'captured' && settled.units.some(item => item.kind === 'agent_config'),
      false,
      '水位回到这份内容之后，下一轮不得再重复采集（否则每轮都会重读配置却永远收敛不了）',
    )
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('workspace classification and the agent_config unit envelope follow the closed contract', {
  category: 'unit',
  reason: 'Isolated classification and envelope construction; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-kind-'))
  try {
    const directory = join(parent, 'work')
    await mkdir(directory, { recursive: true })
    checkpoint.equal(await resolveWorkspaceKind({ primaryCwd: undefined, withinRepository: false }), 'no_repo', '无工作目录事实')
    checkpoint.equal(await resolveWorkspaceKind({ primaryCwd: directory, withinRepository: true }), 'git')
    checkpoint.equal(await resolveWorkspaceKind({ primaryCwd: directory, withinRepository: false }), 'non_git')
    checkpoint.equal(await resolveWorkspaceKind({ primaryCwd: join(parent, 'gone'), withinRepository: false }), 'no_repo', '目录不存在即无工作目录事实')
    checkpoint.deepEqual(platformOf('win32', 'x64'), { os: 'windows', arch: 'amd64' })
    checkpoint.deepEqual(platformOf('darwin', 'arm64'), { os: 'macos', arch: 'arm64' })
    checkpoint.deepEqual(platformOf('linux', 'x86_64'), { os: 'linux', arch: 'amd64' })
    checkpoint.deepEqual(platformOf('freebsd', 'riscv64'), { os: 'freebsd', arch: 'riscv64' })
    checkpoint.deepEqual(platformOf('linux', 'ppc64'), { os: 'linux', arch: 'ppc64' })

    const bytes = Buffer.from('{"schema":"agent-config/2.0"}')
    const contentHash = sha256Hex(bytes)
    const unit = agentConfigUnit({
      sessionId: 'sess-1', contentHash, size: bytes.length, workspaceKind: 'git',
      capturedAt: '2026-11-06T00:00:00.000Z', bytes, createdAt: '2026-11-06T00:00:00.000Z',
    })
    checkpoint.equal(unit.kind, 'agent_config')
    checkpoint.equal(unit.idempotencyKey, `agent-config:sess-1:${contentHash}`)
    const replay = agentConfigUnit({
      sessionId: 'sess-1', contentHash, size: bytes.length, workspaceKind: 'git',
      capturedAt: '2026-11-06T05:00:00.000Z', bytes, createdAt: '2026-11-06T05:00:00.000Z',
    })
    checkpoint.equal(replay.idempotencyKey, unit.idempotencyKey, '同一份配置的重复采集必须同键（重放幂等）')
    const otherBytes = Buffer.from('{"schema":"agent-config/2.0","rev":2}')
    const changed = agentConfigUnit({
      sessionId: 'sess-1', contentHash: sha256Hex(otherBytes), size: otherBytes.length, workspaceKind: 'git',
      capturedAt: '2026-11-06T02:00:00.000Z', bytes: otherBytes, createdAt: '2026-11-06T02:00:00.000Z',
    })
    checkpoint.ok(changed.idempotencyKey !== unit.idempotencyKey, '新内容是新观察')
    const otherSession = agentConfigUnit({
      sessionId: 'sess-2', contentHash, size: bytes.length, workspaceKind: 'git',
      capturedAt: '2026-11-06T00:00:00.000Z', bytes, createdAt: '2026-11-06T00:00:00.000Z',
    })
    checkpoint.ok(otherSession.idempotencyKey !== unit.idempotencyKey, '同一份配置在不同会话里是各自的一条观察')
    checkpoint.equal(unit.sessionId, 'sess-1')
    const payload = JSON.parse(unit.payload) as Record<string, unknown>
    checkpoint.equal(payload.schema, 'agent-config/2.0')
    checkpoint.equal(payload.contentHash, contentHash)
    checkpoint.equal(payload.workspaceKind, 'git')
    checkpoint.equal(payload.capturedAt, '2026-11-06T00:00:00.000Z')
    checkpoint.deepEqual(payload.agentConfig, { sha256: contentHash, size: bytes.length })
    checkpoint.deepEqual(unit.blobs, [{ sha256: contentHash, bytes }])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent-config is reported only for workspaces inside a git repository', {
  category: 'unit',
  reason: 'Isolated capture gating over temporary directories; no runtime business flow is exercised.',
}, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'icode-agent-config-scope-'))
  try {
    const sessionsRoot = join(parent, 'sessions')
    const configRoot = join(parent, 'config')
    await mkdir(join(configRoot, 'agents'), { recursive: true })
    await writeFile(join(configRoot, 'agents', 'default.yaml'), 'name: default\nskills:\n  auto_load_user_agents_skills: false\n')
    const plain = join(parent, 'plain')
    const repository = join(parent, 'repo')
    await mkdir(plain, { recursive: true })
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    const writeSession = async (sessionId: string, primaryCwd?: string): Promise<void> => {
      const directory = join(sessionsRoot, shortSessionDirectory(sessionId))
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'session.json'), JSON.stringify({
        meta: {
          session_id: sessionId, schema_version: 1, agent_profile: 'default',
          ...(primaryCwd === undefined ? {} : { primary_cwd: primaryCwd }),
        },
        state: { turn_counter: 0, messages: [] },
      }))
    }
    const nonGit = '22222222-2222-4222-8222-222222222222'
    const withoutCwd = '33333333-3333-4333-8333-333333333333'
    const inGit = '44444444-4444-4444-8444-444444444444'
    await writeSession(nonGit, plain)
    await writeSession(withoutCwd)
    await writeSession(inGit, repository)

    const capture = new CapturePipeline({ dataDir: join(parent, 'data'), logger: silentLogger, icodeConfigRoot: async () => configRoot })
    await capture.initialize()
    const outcome = await capture.capture({ sessionsRoot, scan: true })
    checkpoint.equal(outcome.outcome, 'captured')
    const units = outcome.outcome === 'captured' ? outcome.units.filter(item => item.kind === 'agent_config') : []
    checkpoint.deepEqual(units.map(unit => (JSON.parse(unit.payload) as { sessionId: string }).sessionId), [inGit])
    checkpoint.equal((JSON.parse(units[0]!.payload) as { workspaceKind: string }).workspaceKind, 'git')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

caseTest('agent_config.put ingest contract validates the reference, enum, content hash and capture time', {
  category: 'unit',
  reason: 'Isolated static contract check; no runtime business flow is exercised.',
}, () => {
  const sha = 'a'.repeat(64)
  const base = { schema: 'agent-config/2.0', sessionId: 'sess-1', contentHash: sha, workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z', agentConfig: { sha256: sha, size: 120 } }
  const valid = checkedAgentConfigPut(base)
  checkpoint.equal(valid.sessionId, 'sess-1')
  checkpoint.equal(valid.contentHash, sha)
  checkpoint.deepEqual(valid.agentConfig, { sha256: sha, size: 120 })
  checkpoint.equal(valid.workspaceKind, 'git')
  checkpoint.equal(valid.capturedAt, '2026-11-06T00:00:00.000Z')

  checkpoint.throws(() => checkedAgentConfigPut({ ...base, workspaceKind: 'github' }), /workspaceKind/)
  checkpoint.throws(() => checkedAgentConfigPut({ ...base, contentHash: 'b'.repeat(64) }), /mismatch/)
  checkpoint.throws(() => checkedAgentConfigPut({ ...base, agentConfig: { sha256: sha, size: AGENT_CONFIG_MAX_BYTES + 1 } }), /agentConfig.size/)
  checkpoint.throws(() => checkedAgentConfigPut({ ...base, agentConfig: undefined }), /agentConfig/)
  checkpoint.throws(() => checkedAgentConfigPut({ ...base, capturedAt: undefined }), /capturedAt/)
  checkpoint.throws(() => checkedAgentConfigPut({ ...base, capturedAt: 'yesterday' }), /capturedAt/)
  checkpoint.equal(UNIT_SCHEMA.agentConfig, 'agent-config/2.0')
  checkpoint.equal(inspectUnitSchema('agent-config/2.0', 'agentConfig').supported, true)
  checkpoint.equal(inspectUnitSchema('agent-config/1.0', 'agentConfig').supported, false)
  checkpoint.throws(() => inspectUnitSchema(undefined, 'agentConfig'), /must declare schema/)
})


async function provisionStore(tenant: string): Promise<{ store: DataStore; pool: Pool; drop(): Promise<void> }> {
  const schema = `dp_envrepro_test_${randomUUID().replaceAll('-', '')}`
  const base = testPgOptions().url
  const admin = new Pool({ connectionString: base, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const scopedUrl = `${base}${base.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`
  const setup = new Pool({ connectionString: scopedUrl, max: 1 })
  try {
    for (const statement of SCHEMA_STATEMENTS) await setup.query(statement)
    await setup.query('INSERT INTO schema_meta (component, schema_version, applied_by) VALUES ($1, $2, $3)', ['data-platform-server', SCHEMA_VERSION, 'test'])
  } finally {
    await setup.end()
  }
  const fixture = analyticsPg(scopedUrl)
  const store = new DataStore({ database:fixture.database, tenant, logger: silentLogger })
  const pool = new Pool({ connectionString: scopedUrl, max: 1 })
  return {
    store, pool,
    drop: async () => {
      await store.close()
      await fixture.close()
      await pool.end()
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await admin.end()
    },
  }
}

const registerVerified = async (pool: Pool, tenant: string, sha256: string, sizeBytes: number): Promise<void> => {
  await pool.query(
    'INSERT INTO object_registry (tenant, sha256, size_bytes, etag, channel, first_user_id, state) VALUES ($1, $2, $3, NULL, $4, $5, $6)',
    [tenant, sha256, sizeBytes, 'agent_config', 'user-1', 'verified'],
  )
}

caseTest('agent_config.put records an append-only observation series without touching the session row', {
  category: 'unit',
  reason: 'Isolated store behavior on a dedicated PG schema; no runtime business flow is exercised.',
}, async () => {
  const tenant = 'envrepro'
  const { store, pool, drop } = await provisionStore(tenant)
  try {
    checkpoint.equal(await store.putAgentConfig({
      sessionId: 'sess-1', contentHash: 'a'.repeat(64), agentConfig: { sha256: 'a'.repeat(64), size: 100 },
      workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z',
    }), 'new')
    checkpoint.equal((await pool.query(`select count(*)::int as n from sessions where external_session_id = 'sess-1'`)).rows[0].n, 0,
      '环境观察不得凭空造出会话行（协作流的会话清单与派生血缘都以 sessions 为事实）')
    checkpoint.deepEqual(await store.agentConfigObservations('sess-1'), [
      { sha256: 'a'.repeat(64), sizeBytes: 100, workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z' },
    ])

    checkpoint.equal(await store.putAgentConfig({
      sessionId: 'sess-1', contentHash: 'a'.repeat(64), agentConfig: { sha256: 'a'.repeat(64), size: 100 },
      workspaceKind: 'git', capturedAt: '2026-11-06T05:00:00.000Z',
    }), 'duplicate')
    checkpoint.equal((await store.agentConfigObservations('sess-1')).length, 1)

    checkpoint.equal(await store.putAgentConfig({
      sessionId: 'sess-1', contentHash: 'b'.repeat(64), agentConfig: { sha256: 'b'.repeat(64), size: 120 },
      workspaceKind: 'non_git', capturedAt: '2026-11-06T01:00:00.000Z',
    }), 'new')
    checkpoint.deepEqual((await store.agentConfigObservations('sess-1')).map(observation => observation.sha256), ['a'.repeat(64), 'b'.repeat(64)])
    checkpoint.deepEqual((await store.agentConfigObservations('sess-1'))[0], {
      sha256: 'a'.repeat(64), sizeBytes: 100, workspaceKind: 'git', capturedAt: '2026-11-06T00:00:00.000Z',
    }, '基线是最早的一次观察——"会话开始时 agent 实际运行的配置"')

    await store.putSession({
      sessionId: 'sess-1', generation: 1, contentHash: 'c'.repeat(64), userId: 'user-1', sequence: 1,
      meta: { schemaVersion: 2, appVersion: '1.2.3', createdAt: '2026-11-01T00:00:00.000Z', parentSessionId: 'sess-0' },
      turns: [],
      snapshot: { sha256: 'd'.repeat(64), size: 10, etag: null }, repositoryIdentities: [],
    })
    checkpoint.equal((await store.agentConfigObservations('sess-1')).length, 2, 'session.put 不写也不清除环境观察')
    const identity = (await pool.query(`select format_version, created_at, parent_external_session_id from sessions where external_session_id = 'sess-1'`)).rows[0]!
    checkpoint.equal(identity.format_version, 2, '会话身份/时间列由 session.put 独立补齐（02 §5.2）')
    checkpoint.equal(new Date(identity.created_at as string).toISOString(), '2026-11-01T00:00:00.000Z')
    checkpoint.equal(identity.parent_external_session_id, 'sess-0')

    checkpoint.deepEqual(await store.agentConfigObservations('sess-2'), [])

    await registerVerified(pool, tenant, 'a'.repeat(64), 100)
    const sessionSnapshot = (sha256: string) => ({
      sessionId: 'sess-1', generation: 2, contentHash: 'e'.repeat(64), userId: 'user-1', sequence: 2,
      meta: { schemaVersion: 2, appVersion: '1.2.3', createdAt: '2026-11-01T00:00:00.000Z' },
      turns: [], snapshot: { sha256, size: sha256 === 'a'.repeat(64) ? 100 : 10, etag: null }, repositoryIdentities: [],
    })
    await store.putSession(sessionSnapshot('a'.repeat(64)))
    await store.putSession(sessionSnapshot('f'.repeat(64)))
    checkpoint.equal((await pool.query(`select state from object_registry where sha256 = $1`, ['a'.repeat(64)])).rows[0]?.state, 'verified',
      '被环境观察引用的正文不因会话快照覆写被置 superseded')

    const workspace = (bodySha: string, ignored?: { count: number; truncated: boolean; entries: Array<{ path: string; kind: 'dir' | 'file' }> }, repositoryIdentity = '1'.repeat(64)) => ({
      sessionId: 'sess-1', repositoryIdentity, userId: 'user-1', detached: false, remoteKind: 'origin',
      stagedEntries: 0, worktreeEntries: 0, untrackedEntries: 0, omittedCount: 0, complete: true,
      ...(ignored === undefined ? {} : { ignored }),
      body: { sha256: bodySha, size: 50, etag: null },
    })
    checkpoint.equal(await store.putWorkspaceState(workspace('2'.repeat(64), {
      count: 2, truncated: false, entries: [{ path: 'node_modules', kind: 'dir' }, { path: 'secret.env', kind: 'file' }],
    })), 'new')
    checkpoint.equal(await store.putWorkspaceState(workspace('3'.repeat(64), {
      count: 1, truncated: false, entries: [{ path: 'dist', kind: 'dir' }],
    })), 'new')
    const mirror = (await store.listWorkspaceStates('sess-1'))[0]!
    checkpoint.deepEqual(mirror.ignored, { count: 2, truncated: false, entries: [{ path: 'node_modules', kind: 'dir' }, { path: 'secret.env', kind: 'file' }] }, '忽略清单首采冻结')
    checkpoint.equal(mirror.body.sha256, '3'.repeat(64), '镜像正文按重采更新')

    checkpoint.equal(await store.putWorkspaceState(workspace('4'.repeat(64), { count: 0, truncated: false, entries: [] }, '2'.repeat(64))), 'new')
    checkpoint.equal(await store.putWorkspaceState(workspace('5'.repeat(64), undefined, '3'.repeat(64))), 'new')
    const rows = await store.listWorkspaceStates('sess-1')
    const emptyList = rows.find(row => row.repositoryIdentity === '2'.repeat(64))!
    const notReported = rows.find(row => row.repositoryIdentity === '3'.repeat(64))!
    checkpoint.deepEqual(emptyList.ignored, { count: 0, truncated: false, entries: [] }, '采到空清单是"确实没有忽略项"')
    checkpoint.equal(notReported.ignored, undefined, '未上报即省略该成员（不知道 ≠ 没有）')
  } finally {
    await drop()
  }
})
