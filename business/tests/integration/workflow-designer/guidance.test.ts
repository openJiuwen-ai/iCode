// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { GUIDANCE_VERSION, prepareSessionGuidance } from '../../../domain/workflow-designer/src/client/guidance.js'
import { REGION_CLOSE_PREFIX, REGION_OPEN_PREFIX } from '../../../domain/workflow-designer/src/client/script-model.js'


async function scratch(label: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `wd-guidance-${label}-`))
}

const SCRIPT_KEY = 'a1b2c3d4e5f60718'

async function fixture(label: string, digest = 'digest-a') {
  const root = await scratch(label)
  const sessionDir = join(root, 'scripts', SCRIPT_KEY)
  await mkdir(sessionDir, { recursive: true })
  const scriptPath = join(sessionDir, 'requirement_review.py')
  await writeFile(scriptPath, 'workflow = None\n', 'utf8')
  const configDir = join(root, 'config')
  const sdkDir = join(configDir, 'workflows', 'sdk', digest)
  await mkdir(join(sdkDir, 'chrys', 'workflows'), { recursive: true })
  await mkdir(join(sdkDir, 'chrys', 'workflows', '__pycache__'), { recursive: true })
  await writeFile(join(sdkDir, 'chrys', '__init__.py'), '# engine sdk\n', 'utf8')
  await writeFile(join(sdkDir, 'chrys', 'workflows', '__init__.py'), 'from ._builder import WorkflowBuilder\n', 'utf8')
  await writeFile(join(sdkDir, 'chrys', 'workflows', '_builder.py'), '# builder\n', 'utf8')
  await writeFile(join(sdkDir, 'chrys', 'workflows', '__pycache__', '_builder.cpython-314.pyc'), 'bytecode\n', 'utf8')
  await writeFile(join(sdkDir, 'example.py'), '# a sample, must not be copied\n', 'utf8')
  return { root, sessionDir, configDir, sdkDir, scriptPath }
}

const requestOf = (fixtureRoot: Awaited<ReturnType<typeof fixture>>) => ({
  sessionDir: fixtureRoot.sessionDir,
  enginePath: '/opt/engines/icode',
  scriptPath: fixtureRoot.scriptPath,
  workflowId: 'requirement_review',
  title: '需求评审',
  configDir: fixtureRoot.configDir,
})

caseTest('session guidance writes AGENTS.md, the rule document and a copy of the SDK only', { category: 'unit', reason: 'The agent learns the plugin rules from AGENTS.md plus docs/, and gets the engine SDK as a source snapshot; bytecode next to SDK sources and unrelated sample files sitting in the SDK directory must never be copied into the session (engine-shipped examples are copied separately, from what the engine itself reports).' }, async () => {
  const fixtureRoot = await fixture('write')
  try {
    const result = await prepareSessionGuidance(requestOf(fixtureRoot))
    assert.equal(result.version, GUIDANCE_VERSION)
    assert.deepEqual(result.sdk, { directory: fixtureRoot.sdkDir, digest: 'digest-a' })
    assert.equal(result.sdkProblem, undefined)

    const agents = await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, new RegExp(`guidance ${GUIDANCE_VERSION}`))
    assert.match(agents, /\/opt\/engines\/icode" workflow validate "/)
    assert.match(agents, new RegExp(fixtureRoot.scriptPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(agents, /标记区/)
    assert.match(agents, /不要手改/)
    const open = REGION_OPEN_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const close = REGION_CLOSE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(agents, new RegExp(`${open}wiring`))
    assert.match(agents, new RegExp(`${open}helpers`))
    assert.match(agents, new RegExp(`${close}wiring`))
    assert.doesNotMatch(agents, />>>\s*icode-teams:/, '引导材料不许出现解析器认不得的标记写法')

    const docs = await readFile(join(fixtureRoot.sessionDir, 'docs', 'README.md'), 'utf8')
    assert.match(docs, /digest-a/)
    const source = await readFile(join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk', 'SOURCE.txt'), 'utf8')
    assert.match(source, /Apache-2\.0/)
    assert.equal(await readFile(join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk', 'chrys', 'workflows', '_builder.py'), 'utf8'), '# builder\n')
    assert.equal(await readFile(join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk', '.digest'), 'utf8'), 'digest-a\n')
    await assert.rejects(() => stat(join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk', 'chrys', 'workflows', '__pycache__')), /ENOENT/)
    await assert.rejects(() => stat(join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk', 'example.py')), /ENOENT/)
    assert.match(agents, /docs\/examples\/`：这次没有拿到引擎自带的示例/)
    await assert.rejects(() => stat(join(fixtureRoot.sessionDir, 'docs', 'examples', 'demo-workflow.py')), /ENOENT/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('the AGENTS rule list pins the WorkflowBuilder title as the user-chosen identity and keeps the numbering gap-free', {
  category: 'unit',
  reason: 'The builder title is the name the user chose for the workflow — the entry list and the orchestrator header display it — so an agent that "helpfully" retitles the script while restructuring it silently renames the user\'s workflow. The rule belongs with the engine requirements (title lives in engine-side script structure), and the numbering must stay in order without gaps: a rule silently dropped from the middle would shift every later number while the document still looked complete.',
}, async () => {
  const fixtureRoot = await fixture('rules')
  try {
    await prepareSessionGuidance(requestOf(fixtureRoot))
    const agents = await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /6\. \*\*`WorkflowBuilder\("…"\)` 里的标题是用户命名的标识\*\*：改写脚本时保留这个标题原文/)
    assert.match(agents, /入口列表与编排页的显示名以它为准/)
    assert.match(agents, /7\. 节点名：非空字符串/)
    assert.match(agents, /8\. python 节点的函数：/)
    assert.match(agents, /9\. \*\*标记区\*\*/)
    assert.match(agents, /13\. 这些写法插件\*\*认\*\*，放心用/)
    assert.doesNotMatch(agents, /6\. 节点名/, '节点名规则已顺延到 7，不许还占着 6 号')
    assert.doesNotMatch(agents, /14\. /, '清单到 13 号为止，不许凭空多出一条')
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('preparing guidance twice writes nothing the second time', { category: 'unit', reason: 'Guidance runs on every session build; rewriting identical files would keep the directory churning under the agent, and mtimes are the cheapest observable proof that it stayed put.' }, async () => {
  const fixtureRoot = await fixture('idempotent')
  try {
    await prepareSessionGuidance(requestOf(fixtureRoot))
    const agentsPath = join(fixtureRoot.sessionDir, 'AGENTS.md')
    const before = await stat(agentsPath)
    const second = await prepareSessionGuidance(requestOf(fixtureRoot))
    assert.deepEqual(second.written, [])
    assert.equal((await stat(agentsPath)).mtimeMs, before.mtimeMs)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a new SDK digest replaces the copied snapshot and drops files the previous one left behind', { category: 'unit', reason: 'The engine materialises one SDK directory per digest; a session copy that mixed two versions (or kept a file the new one no longer ships) would mislead the agent about the engine API.' }, async () => {
  const fixtureRoot = await fixture('refresh')
  try {
    await prepareSessionGuidance(requestOf(fixtureRoot))
    const copied = join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk')
    await writeFile(join(copied, 'chrys', 'stale.py'), '# from an older sdk\n', 'utf8')

    const olderAt = new Date('2026-01-01T00:00:00Z')
    const newerAt = new Date('2026-01-01T00:00:02Z')
    await utimes(fixtureRoot.sdkDir, olderAt, olderAt)
    const next = join(fixtureRoot.configDir, 'workflows', 'sdk', 'digest-b')
    await mkdir(join(next, 'chrys', 'workflows'), { recursive: true })
    await writeFile(join(next, 'chrys', 'workflows', '__init__.py'), '# newer\n', 'utf8')
    await utimes(next, newerAt, newerAt)
    assert.ok((await stat(next)).mtimeMs > (await stat(fixtureRoot.sdkDir)).mtimeMs, 'the replacement SDK fixture must be newer')
    const result = await prepareSessionGuidance(requestOf(fixtureRoot))
    assert.equal(result.sdk?.digest, 'digest-b')
    assert.equal(await readFile(join(copied, 'chrys', 'workflows', '__init__.py'), 'utf8'), '# newer\n')
    await assert.rejects(() => stat(join(copied, 'chrys', 'stale.py')), /ENOENT/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a machine without a materialised SDK still gets the rules, with the missing snapshot stated', { category: 'unit', reason: 'An engine that has never loaded a workflow has no SDK on disk yet; that is an engine fact, not a reason to block the conversation, and the documents must say the snapshot is missing instead of linking to nothing.' }, async () => {
  const fixtureRoot = await fixture('nosdk')
  try {
    const result = await prepareSessionGuidance({ ...requestOf(fixtureRoot), configDir: join(fixtureRoot.root, 'empty-config') })
    assert.equal(result.sdk, undefined)
    assert.match(String(result.sdkProblem), /SDK/)
    const agents = await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /这次没有 SDK 快照/)
    await assert.rejects(() => stat(join(fixtureRoot.sessionDir, 'docs', 'chrys-sdk')), /ENOENT/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('guidance refuses to run when the session working directory is gone', { category: 'unit', reason: 'Materials are written for a session that must exist (the ACP --workdir is absolute and already created); writing them somewhere else would silently leave the agent without its rules.' }, async () => {
  const fixtureRoot = await fixture('missing')
  try {
    await assert.rejects(() => prepareSessionGuidance({ ...requestOf(fixtureRoot), sessionDir: join(fixtureRoot.root, 'nope') }), /会话工作目录不存在/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})


async function engineExample(root: string, id: string, body: string) {
  const directory = join(root, 'engine', 'builtins')
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${id}.py`)
  await writeFile(path, body, 'utf8')
  return { id, title: `${id} · 范文`, path }
}

caseTest('engine examples are copied verbatim, announced in both documents, and never rewritten twice', {
  category: 'unit',
  reason: 'D38: the engine ships a worked example of every feature and reports its own path, so the agent can read a real, version-matched script instead of guessing. It is copied verbatim (it stays the engine\'s text), announced with a note that it may use ctx.ask (which must be run in the iCode TUI), and stays put on the next session build.',
}, async () => {
  const fixtureRoot = await fixture('examples')
  try {
    const body = '# engine demo\nwf = WorkflowBuilder("Demo")\n'
    const example = await engineExample(fixtureRoot.root, 'demo-workflow', body)
    const request = { ...requestOf(fixtureRoot), examples: [example] }

    const first = await prepareSessionGuidance(request)
    const copied = join(fixtureRoot.sessionDir, 'docs', 'examples', 'demo-workflow.py')
    assert.equal(await readFile(copied, 'utf8'), body, '必须原样复制')
    assert.deepEqual(first.examples, [copied])
    const agents = await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /docs\/examples\/`：\*\*引擎自带\*\*/)
    assert.match(agents, /demo-workflow\.py/)
    assert.match(agents, /示例里可能用了 `ctx\.ask`（需要人回答），这类脚本要用 iCode TUI 运行/, '要说清示例可能含 ctx.ask，并指明这类脚本要用 iCode TUI 运行')
    assert.doesNotMatch(agents, /本插件不能直接启动/, '运行走 iCode TUI／CLI，不再有「本插件不能直接启动」的说法')
    const docs = await readFile(join(fixtureRoot.sessionDir, 'docs', 'README.md'), 'utf8')
    assert.match(docs, /## 8\. 示例（引擎自带）/)
    assert.match(docs, /这类脚本要用 iCode TUI 运行，写法可以照抄/, 'docs 里的示例说明同样要说清运行方式')
    const source = await readFile(join(fixtureRoot.sessionDir, 'docs', 'examples', 'SOURCE.txt'), 'utf8')
    assert.match(source, /demo-workflow/)
    assert.match(source, /Apache-2\.0/)
    assert.match(source, new RegExp(example.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(source, /这类脚本要用 iCode TUI 运行/, '来源说明也要带上运行方式')

    const before = await stat(copied)
    const second = await prepareSessionGuidance(request)
    assert.deepEqual(second.examples, [], '内容没变就不要再写一遍')
    assert.equal((await stat(copied)).mtimeMs, before.mtimeMs)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('an example the engine no longer reports is deleted, and never one the agent wrote itself', {
  category: 'unit',
  reason: 'A stale copy would describe an API the installed engine may no longer ship, so the plugin removes what it previously wrote — while a file it never recorded (the agent\'s own scratch script) must survive untouched.',
}, async () => {
  const fixtureRoot = await fixture('examples-stale')
  try {
    const example = await engineExample(fixtureRoot.root, 'demo-workflow', '# demo\n')
    await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [example] })
    const examplesDir = join(fixtureRoot.sessionDir, 'docs', 'examples')
    const mine = join(examplesDir, 'my_scratch.py')
    await writeFile(mine, '# written by the agent\n', 'utf8')

    const result = await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [] })
    await assert.rejects(() => stat(join(examplesDir, 'demo-workflow.py')), /ENOENT/, '过时的示例要删掉')
    await assert.rejects(() => stat(join(examplesDir, 'SOURCE.txt')), /ENOENT/)
    assert.equal(await readFile(mine, 'utf8'), '# written by the agent\n', 'Agent 自己的文件不能动')
    assert.deepEqual(result.examples.sort(), [join(examplesDir, 'SOURCE.txt'), join(examplesDir, 'demo-workflow.py')].sort())
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('an unreadable example is reported as a problem and never claimed in the documents', {
  category: 'unit',
  reason: 'The engine told us the example exists; if it cannot be read (gone, permission, size), the honest report is the real reason — and the documents must not announce a file the agent will not find.',
}, async () => {
  const fixtureRoot = await fixture('examples-broken')
  try {
    const missing = { id: 'demo-workflow', title: 'Demo', path: join(fixtureRoot.root, 'engine', 'nope.py') }
    const unsafe = { id: '../escape', title: 'Bad', path: join(fixtureRoot.root, 'engine', 'bad.py') }
    await mkdir(join(fixtureRoot.root, 'engine'), { recursive: true })
    await writeFile(unsafe.path, '# bad\n', 'utf8')
    const result = await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [missing, unsafe] })

    assert.ok(result.examplesProblem, '读不到/名字不合法都要如实报出来')
    assert.match(String(result.examplesProblem), /读不到示例 demo-workflow/)
    assert.match(String(result.examplesProblem), /不是安全的文件名/)
    const agents = await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /这次没有拿到引擎自带的示例/, '没复制到就不许在文档里说有')
    await assert.rejects(() => stat(join(fixtureRoot.sessionDir, 'docs', 'examples', 'escape.py')), /ENOENT/)
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a caller that could not even ask the engine still gets the rest of the guidance', {
  category: 'unit',
  reason: 'The example list is a bonus: when workflow.list fails, the session must still get its rules, and the failure has to be stated rather than dressed up as "the engine has no examples".',
}, async () => {
  const fixtureRoot = await fixture('examples-unavailable')
  try {
    const result = await prepareSessionGuidance({ ...requestOf(fixtureRoot), examplesProblem: '读取工作流列表超时' })
    assert.equal(result.examplesProblem, '读取工作流列表超时')
    const agents = await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /引擎的硬要求/, '规则照写')
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a list we could not get never deletes the copies we already made', {
  category: 'unit',
  reason: 'D38: "the engine reports no examples" and "we could not ask the engine" are different facts. Only the first may remove what we copied — otherwise a single failed listing would delete the material and the documents would claim the engine has none.',
}, async () => {
  const fixtureRoot = await fixture('examples-nolist')
  try {
    const example = await engineExample(fixtureRoot.root, 'demo-workflow', '# demo\n')
    await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [example] })
    const examplesDir = join(fixtureRoot.sessionDir, 'docs', 'examples')
    const copied = join(examplesDir, 'demo-workflow.py')
    assert.equal(await readFile(copied, 'utf8'), '# demo\n')

    const result = await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [], examplesProblem: '读取工作流列表超时：/tmp/x' })
    assert.equal(await readFile(copied, 'utf8'), '# demo\n', '拿不到名单时不许删掉已有的副本')
    assert.match(String(result.examplesProblem), /读取工作流列表超时/)
    const source = await readFile(join(examplesDir, 'SOURCE.txt'), 'utf8')
    assert.match(source, /demo-workflow/, '来源说明也不许被清成"没有示例"')
    assert.match(source, /读取工作流列表超时/, '连不上引擎这件事也要写进来源说明')
    assert.match(await readFile(join(fixtureRoot.sessionDir, 'AGENTS.md'), 'utf8'), /demo-workflow\.py/, '文档仍要点名那份副本')
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('an example we cannot read this time keeps the copy we already have and says so', {
  category: 'unit',
  reason: 'The engine still reports the example, so it is not stale; we simply could not refresh it. Deleting a working copy because reading the source failed would turn "we could not read it" into "it is gone", and the provenance note must not present it as freshly copied.',
}, async () => {
  const fixtureRoot = await fixture('examples-unreadable')
  try {
    const example = await engineExample(fixtureRoot.root, 'demo-workflow', '# demo\n')
    await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [example] })
    const examplesDir = join(fixtureRoot.sessionDir, 'docs', 'examples')
    const copied = join(examplesDir, 'demo-workflow.py')

    const unreadable = { id: 'demo-workflow', title: 'Demo', path: join(fixtureRoot.root, 'engine', 'gone.py') }
    const result = await prepareSessionGuidance({ ...requestOf(fixtureRoot), examples: [unreadable] })

    assert.equal(await readFile(copied, 'utf8'), '# demo\n', '读不到来源时已有的副本要留着')
    assert.match(String(result.examplesProblem), /读不到示例 demo-workflow/)
    assert.match(String(result.examplesProblem), /沿用上次复制的那一份/)
    const source = await readFile(join(examplesDir, 'SOURCE.txt'), 'utf8')
    assert.match(source, /demo-workflow/)
    assert.match(source, /本次没能重新读取/, '来源说明不许把它说成"本次复制过"')
    assert.doesNotMatch(source, /来源：.*gone\.py/, '读不到就不该把那个路径写成来源')
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})

caseTest('a provenance note someone deleted is put back on the next session build', {
  category: 'unit',
  reason: 'The documents promise that `SOURCE.txt` explains where the copies came from; material that quietly stays incomplete (because the examples themselves did not change) would make that promise false — the SDK snapshot self-heals the same way when its digest marker is missing.',
}, async () => {
  const fixtureRoot = await fixture('examples-heal')
  try {
    const example = await engineExample(fixtureRoot.root, 'demo-workflow', '# demo\n')
    const request = { ...requestOf(fixtureRoot), examples: [example] }
    await prepareSessionGuidance(request)
    const sourcePath = join(fixtureRoot.sessionDir, 'docs', 'examples', 'SOURCE.txt')
    await rm(sourcePath, { force: true })

    const result = await prepareSessionGuidance(request)
    assert.equal(result.examplesProblem, undefined, '这次不该有问题')
    assert.match(await readFile(sourcePath, 'utf8'), /demo-workflow/, '被删的来源说明要补回来')
  } finally {
    await rm(fixtureRoot.root, { recursive: true, force: true })
  }
})
