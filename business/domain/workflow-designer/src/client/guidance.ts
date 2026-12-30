// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Stats } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join, relative } from 'node:path'
import { locateSdk, PreviewUnavailableError, type PreviewLocateOptions, type SdkLocation } from './preview.js'
import { removeTemporaryOrReport } from './script-save.js'

export const GUIDANCE_VERSION = 'v2'
const AGENTS_FILE = 'AGENTS.md'
const DOCS_DIR = 'docs'
const DOCS_README = 'README.md'
const SDK_DIR = 'chrys-sdk'
const SDK_DIGEST_FILE = '.digest'
const SOURCE_FILE = 'SOURCE.txt'
const EXAMPLES_DIR = 'examples'
const EXAMPLES_SOURCE_FILE = 'SOURCE.txt'
const EXAMPLES_STATE_FILE = '.written.json'
const MAX_EXAMPLES = 3
const MAX_EXAMPLE_BYTES = 256 * 1024
const MAX_EXAMPLE_CANDIDATES = 8

export interface GuidanceExample {
  id: string
  title: string
  path: string
}

export interface GuidanceRequest extends PreviewLocateOptions {
  sessionDir: string
  enginePath?: string
  scriptPath: string
  workflowId: string
  title: string
  examples?: GuidanceExample[]
  examplesProblem?: string
}

export interface GuidanceResult {
  version: string
  written: string[]
  sdk?: SdkLocation
  sdkProblem?: string
  examples: string[]
  examplesProblem?: string
}

function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readTextIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`无法读取 ${path}：${problemOf(error)}`)
  }
}

async function writeIfChanged(path: string, text: string): Promise<boolean> {
  const existing = await readTextIfPresent(path)
  if (existing === text) return false
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temporary, text, { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await removeTemporaryOrReport(temporary, `写入 ${path} 失败：${problemOf(error)}`)
  }
  return true
}

function examplesSection(available: string[]): string {
  if (available.length === 0) return '- `docs/examples/`：这次没有拿到引擎自带的示例（引擎没报出内置示例，或列表读不到）。'
  const ids = available.map(id => `\`${id}.py\``).join('、')
  return `- \`docs/examples/\`：**引擎自带**的示例工作流（${ids}，原样复制，同名 \`SOURCE.txt\` 说明来源）。它是"每种特性怎么用"的完整范文——照它抄结构、抄写法。注意示例里可能用了 \`ctx.ask\`（需要人回答），这类脚本要用 iCode TUI 运行。`
}

function agentsDocument(request: GuidanceRequest, sdk: SdkLocation | undefined, examples: string[]): string {
  const engine = request.enginePath ?? 'icode'
  const sdkSection = sdk
    ? `- \`docs/chrys-sdk/\`：引擎 SDK 的源码快照（摘要 \`${sdk.digest}\`，取自 \`${sdk.directory}\`）。\n  想看引擎的真实行为就读它，不要凭记忆写 API。`
    : '- `docs/chrys-sdk/`：**这次没有 SDK 快照**（本机引擎还没有物化过工作流 SDK）。不确定的 API 就先不要用，或问用户。'
  return `<!-- icode-teams:workflow-designer guidance ${GUIDANCE_VERSION} · 由 workflow-designer 插件生成，改动会在下一次会话被覆盖 -->
# 这个目录：iCode Teams 工作流设计器

这是 \`workflow-designer\` 插件的会话工作目录。你要改的工作流脚本是 **\`${request.scriptPath}\`**
（工作流 id \`${request.workflowId}\`，标题「${request.title}」）。插件会把这份脚本画成执行拓扑，
所以请同时满足下面两类要求。

## 一、引擎的硬要求（不满足跑不起来）

1. 只用 \`chrys.workflows\` 的公开 API：\`WorkflowBuilder\`、\`NodeContext\`、\`WorkflowValue\`。
2. 节点只有四种：\`wf.python(name, fn, …)\`、\`wf.agent(name, profile=…, …)\`、
   \`wf.join(sources, dst, combine=…)\`、\`wf.loop(name, body, until=…, max_iterations=…, on_exhausted=…)\`。
3. 边只有三种形态：\`wf.edge(src, dst)\`、\`wf.edge(src, dst, when=谓词)\`、\`wf.switch(src, cases=[…], default=…)\`。
4. \`when\` / \`until\` / \`combine\` 必须是**同步**函数、**恰好 1 个位置参数**，而且被引用的是**顶层具名函数**
   （不要 lambda —— 引擎只记函数名，匿名函数在 manifest 里没有稳定名字）。
5. 调用一次 \`wf.start(…)\`、至少一次 \`wf.output(…)\`；末尾保持 \`workflow = wf.build()\` 的模块级绑定，
   **文件名不要改**（插件按文件名定位工作流）。
6. **\`WorkflowBuilder("…")\` 里的标题是用户命名的标识**：改写脚本时保留这个标题原文（节点、边与
   结构随意调整）——入口列表与编排页的显示名以它为准，改了它等于改掉了用户起的名字。
7. 节点名：非空字符串，不能以 \`join:\` 开头，不能包含 \`->\`。
8. python 节点的函数：1 或 2 个位置参数（\`value\` 或 \`value, ctx\`），不能有默认值、\`*args\`、\`**kwargs\`。

## 二、插件画布的要求（可编辑性）

这些**不是引擎的限制**，但越界之后弹窗就不提供调整面了（画布仍会显示引擎的真实拓扑；会话改动与「保存定义」不受影响）：

9. **标记区** \`# >>> wiring\` … \`# <<< wiring\`（谓词在 \`# >>> helpers\`，python 函数体在 \`# >>> node:<节点名>\`）
   之间的内容是插件生成与改写的：不要改标记行本身，也不要删；改标记区里的字段优先建议用户在画布弹窗里改。
10. 注释行 \`# @icode-teams:meta {…}\`（标题、摘要、可表达谓词表）由插件维护：**不要手改**，
    每轮对话结束后插件会自动刷新。
11. 插件要能静态解析这份脚本才能提供弹窗编辑，所以**装配处**请避免：f-string、lambda、推导式、\`getattr\`、
    动态拼装节点名、用循环或辅助函数批量装配节点（顶层与装配无关的常量随便写，插件读不懂也只记提示）。
    用户明确要求这些写法时，请告诉他"弹窗不再提供节点配置，改动走会话就行（保存仍可用）"。
12. 注释与空行随便写（插件原样保留），但不要把上述结构藏进函数体里。
13. 这些写法插件**认**，放心用：带类型标注的赋值（\`x: NodeHandle = wf.python(…)\`）、循环的关键字参数
    （\`wf.loop("r", body=…, until=…, max_iterations=…)\`）、以及 \`instructions_suffix\` 里的字符串拼接与顶层常量。

## 三、改完必须自己验证（插件不会替你跑）

\`\`\`
"${engine}" workflow validate "${request.scriptPath}" --json
\`\`\`

- 退出码 0 = 通过，1 = 失败；失败就按报告里的 \`diagnostics\` 改到通过再交付。
- 它**不跑任何节点、不记信任**，可以随便跑。
- 用户看不到你的终端：请在回答里写清"已通过"，或"还有哪几条问题、为什么"。

## 四、依赖（PEP 723）

- 脚本顶部 \`# /// script\` 块里的 \`dependencies\` 引擎**不会自动安装**，直接运行会失败。
- 需要第三方依赖时：准备好虚拟环境，并把 \`[tool.chrys] python\` 指向它。
- 注意：带 \`[tool.chrys] python\` 的脚本，插件**不猜**它的解释器（画布会说明这一点），这是刻意的。

## 五、参考资料

- \`docs/${DOCS_README}\`：以上规则的完整说明（含三种边的示例）。
${sdkSection}
${examplesSection(examples)}
- 不要修改或删除 \`docs/\`；不要把运行产物写进这个目录。
`
}

function docsDocument(request: GuidanceRequest, sdk: SdkLocation | undefined, examples: string[]): string {
  return `<!-- icode-teams:workflow-designer guidance ${GUIDANCE_VERSION} · 由 workflow-designer 插件生成 -->
# 工作流脚本编写规则（${request.workflowId}）

这份文档与同目录的 \`../AGENTS.md\` 是一套：\`AGENTS.md\` 是必须遵守的规则，这里是展开与示例。
脚本：\`${request.scriptPath}\`

## 1. 骨架

\`\`\`python
# /// script
# requires-python = ">=3.9"
# ///
from chrys.workflows import NodeContext, WorkflowBuilder, WorkflowValue

# @icode-teams:meta {"v":1,...}   ← 插件维护，不要手改

# >>> helpers
def is_long(value: WorkflowValue) -> bool:
    return len(value.text) > 80
# <<< helpers

# >>> wiring
wf = WorkflowBuilder("标题")
first = wf.python("first", first_fn)
second = wf.agent("second", profile="default")
wf.edge(first, second, when=is_long)
wf.start(first)
wf.output(second)
workflow = wf.build()
# <<< wiring
\`\`\`

- 插件生成的脚本一定有上面这两个标记区与那一行注解；**手写脚本可以没有**（那样弹窗不提供调整面，改动走会话即可，保存仍可用）。
- 标记区之间的内容由弹窗按需重写（改谓词会重写 helpers 区，其余改动重写 wiring 区）。
- 想要**完整范文**就去读 \`docs/examples/\`（引擎自带的示例，原样复制）：见第 8 节。

## 2. 节点

| 写法 | 说明 |
| --- | --- |
| \`wf.python(name, fn, timeout=None, retry=Retry(1))\` | 纯处理节点；\`fn(value, ctx?)\` 同步函数 |
| \`wf.agent(name, profile=…, model=…, instructions_suffix=…, timeout=…, retry=…)\` | 交给模型执行；\`profile\` 必须存在，否则引擎在运行前拒绝 |
| \`wf.join(sources, dst, combine=…)\` | 多路汇合；\`dst\` 只允许 join 这一条入边 |
| \`wf.loop(name, body, until=…, max_iterations=…, on_exhausted="continue"|"fail")\` | 循环容器；body 用 \`(entry, exit)\` 两个句柄声明 |

## 3. 边（三种形态）

- 普通边：\`wf.edge(a, b)\`
- 条件边：\`wf.edge(a, b, when=谓词)\`，谓词返回真值才走
- switch：

\`\`\`python
wf.switch(start, cases=[(is_short, short_node), (is_long, long_node)], default=fallback)
\`\`\`

- **每个源节点只能有一个 switch**，且必须给 \`default\`；case 按声明顺序，第一个为真的胜出。
- 谓词必须同步、恰好 1 个位置参数，且是**顶层具名函数**：\`def is_short(value: WorkflowValue) -> bool: …\`

## 4. 画布能编辑到什么程度

- 可编辑：agent 节点的档案/模型/附加指令/超时/重试、python 节点的超时/重试、loop 的轮数上限与耗尽行为、
  以及**可表达形态**的谓词（\`return True/False\`，或 \`value.text\` / \`value.data["a"]["b"]\` 与字面量的一次比较）。
- 需要会话修改：节点函数体（"这个节点做什么"）、自定义谓词、任何需要增删节点或连线的改动 —— 这些弹窗不提供，请通过对话改。
- 越界（f-string、推导式、动态装配……）会让弹窗不再提供配置面，并退到"按脚本解析显示"。

## 5. 依赖

\`dependencies\` 不会被自动安装。要依赖就准备 venv 并写：

\`\`\`
# /// script
# dependencies = ["httpx>=0.27"]
# [tool.chrys]
# python = "/abs/path/to/venv/bin/python"
# ///
\`\`\`

## 6. 验证

\`\`\`
"${request.enginePath ?? 'icode'}" workflow validate "${request.scriptPath}" --json
\`\`\`

只看 \`status\`（\`pass\`/\`fail\`）与 \`diagnostics\`（每条带 \`file\`/\`line\`/\`column\`/\`code\`/\`message\`）。

## 7. SDK 源码

${sdk
    ? `\`docs/chrys-sdk/chrys/workflows/*.py\` 是引擎 SDK 的快照（摘要 \`${sdk.digest}\`），读它比猜 API 可靠。`
    : '这次没有 SDK 快照（本机引擎还没物化过 SDK）。不确定的 API 先别用。'}

## 8. 示例（引擎自带）

${examples.length === 0
    ? '这次没有拿到引擎自带的示例。写的时候照第 1 节的骨架来。'
    : `\`docs/examples/\` 下是**引擎自带**的示例（${examples.map(id => `\`${id}.py\``).join('、')}），原样复制、可以直接打开读，
附 \`SOURCE.txt\` 说明来源。它们可能用了 \`ctx.ask\`（需要人回答）——这类脚本要用 iCode TUI 运行，写法可以照抄。`}
`
}

function sourceFile(sdk: SdkLocation): string {
  return `引擎工作流 SDK 的源码快照（由 workflow-designer 插件在准备会话时复制）
源目录：${sdk.directory}
SDK 摘要：${sdk.digest}
复制时间：${new Date().toISOString()}
许可：Apache-2.0（随引擎发行版；本目录只是本机副本，插件制品里不含这些文件）
注意：这是**复制时**的快照，不会随引擎升级自动更新；引擎升级后重新进入会话即可刷新。
`
}

async function collectPythonFiles(root: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__') continue
        await walk(path)
        continue
      }
      if (entry.isFile() && entry.name.endsWith('.py')) found.push(path)
    }
  }
  await walk(root)
  return found.sort()
}

async function copySdk(sdk: SdkLocation, docsDir: string): Promise<string[]> {
  const targetRoot = join(docsDir, SDK_DIR)
  const marker = join(targetRoot, SDK_DIGEST_FILE)
  const existing = await readTextIfPresent(marker)
  if (existing?.trim() === sdk.digest) return []
  await rm(targetRoot, { recursive: true, force: true })
  const written: string[] = []
  const packageRoot = join(sdk.directory, 'chrys')
  for (const source of await collectPythonFiles(packageRoot)) {
    const target = join(targetRoot, 'chrys', relative(packageRoot, source))
    await writeIfChanged(target, await readFile(source, 'utf8'))
    written.push(target)
  }
  await writeIfChanged(marker, `${sdk.digest}\n`)
  written.push(marker)
  const source = join(targetRoot, SOURCE_FILE)
  await writeIfChanged(source, sourceFile(sdk))
  written.push(source)
  return written
}

function exampleFileName(id: string): string | null {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== '.' && id !== '..' ? `${id}.py` : null
}

async function readExampleState(path: string): Promise<{ names: string[]; problem: string | null }> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { names: [], problem: null }
    return { names: [], problem: `读不到上一次的示例清单 ${path}：${problemOf(error)}` }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return { names: [], problem: `上一次的示例清单形状不对：${path}` }
    return { names: parsed.filter((name): name is string => typeof name === 'string'), problem: null }
  } catch (error) {
    return { names: [], problem: `上一次的示例清单不是合法 JSON（${path}）：${problemOf(error)}` }
  }
}

function examplesSourceFile(available: readonly string[], reported: Map<string, GuidanceExample>, refreshed: ReadonlySet<string>, problems: readonly string[]): string {
  const lines = available.map(name => {
    const example = reported.get(name)
    if (!example) return `- ${name}`
    const source = refreshed.has(name) ? `  来源：${example.path}` : '  本次没能重新读取：沿用上次复制的那一份'
    return `- ${example.id}（标题「${example.title}」）\n${source}`
  })
  return `引擎自带的工作流示例（由 workflow-designer 插件在准备会话时复制，原样不改）
复制时间：${new Date().toISOString()}
许可：Apache-2.0（随引擎发行版；本目录只是本机副本，插件制品里不含这些文件）
${problems.length ? `问题：${problems.join('；')}\n` : ''}${lines.join('\n')}
注意：示例是"每种特性怎么用"的范文，可能用到 \`ctx.ask\`（需要人回答）——这类脚本要用 iCode TUI 运行。
`
}

async function copyExamples(
  examples: GuidanceExample[],
  docsDir: string,
  prune: boolean,
  callerProblem?: string,
): Promise<{ changed: string[]; problems: string[]; available: string[] }> {
  const targetRoot = join(docsDir, EXAMPLES_DIR)
  const stateFile = join(targetRoot, EXAMPLES_STATE_FILE)
  const previousState = await readExampleState(stateFile)
  const previous = previousState.names
  const changed: string[] = []
  const problems: string[] = previousState.problem === null ? [] : [previousState.problem]

  const reported = new Map<string, GuidanceExample>()
  for (const example of [...examples].sort((left, right) => left.id.localeCompare(right.id))) {
    if (reported.size >= MAX_EXAMPLE_CANDIDATES) { problems.push(`引擎报出的示例超过 ${MAX_EXAMPLE_CANDIDATES} 个，多余的跳过`); break }
    const name = exampleFileName(example.id)
    if (name === null) { problems.push(`示例 id 不是安全的文件名，跳过：${example.id}`); continue }
    reported.set(name, example)
  }

  const available = new Set<string>()
  const refreshed = new Set<string>()
  let bytes = 0
  for (const [name, example] of reported) {
    const target = join(targetRoot, name)
    let text: string
    try {
      const info = await stat(example.path)
      if (!info.isFile()) { problems.push(`示例不是普通文件，跳过：${example.id}（${example.path}）`); if (previous.includes(name)) available.add(name); continue }
      if (info.size > MAX_EXAMPLE_BYTES) { problems.push(`示例超过 ${Math.round(MAX_EXAMPLE_BYTES / 1024)} KB，跳过：${example.id}`); if (previous.includes(name)) available.add(name); continue }
      text = await readFile(example.path, 'utf8')
    } catch (error) {
      const kept = previous.includes(name) ? '；沿用上次复制的那一份' : ''
      problems.push(`读不到示例 ${example.id}（${example.path}）：${problemOf(error)}${kept}`)
      if (previous.includes(name)) available.add(name)
      continue
    }
    const size = Buffer.byteLength(text, 'utf8')
    if (refreshed.size >= MAX_EXAMPLES) { problems.push(`示例超过 ${MAX_EXAMPLES} 个，多余的跳过：${example.id}`); continue }
    if (bytes + size > MAX_EXAMPLE_BYTES) { problems.push('示例总量超过上限，多余的跳过'); break }
    bytes += size
    refreshed.add(name)
    available.add(name)
    if (await writeIfChanged(target, text)) changed.push(target)
  }

  if (!prune) for (const name of previous) available.add(name)

  if (prune) {
    for (const name of previous) {
      if (reported.has(name)) continue
      const stale = join(targetRoot, name)
      try {
        await rm(stale, { force: true })
        changed.push(stale)
      } catch (error) {
        problems.push(`删不掉过时的示例 ${stale}：${problemOf(error)}`)
      }
    }
  }

  const next = [...available].sort()
  if (next.length !== previous.length || next.some((name, index) => previous[index] !== name)) {
    await writeIfChanged(stateFile, `${JSON.stringify(next)}\n`)
  }

  const noteProblems = callerProblem === undefined ? problems : [callerProblem, ...problems]
  const sourcePath = join(targetRoot, EXAMPLES_SOURCE_FILE)
  if (next.length === 0) {
    if ((await readTextIfPresent(sourcePath)) !== undefined) {
      await rm(sourcePath, { force: true })
      changed.push(sourcePath)
    }
  } else if (changed.length > 0 || noteProblems.length > 0 || (await readTextIfPresent(sourcePath)) === undefined) {
    await writeIfChanged(sourcePath, examplesSourceFile(next, reported, refreshed, noteProblems))
  }
  return { changed, problems, available: next.map(name => name.replace(/\.py$/, '')) }
}

export async function prepareSessionGuidance(request: GuidanceRequest): Promise<GuidanceResult> {
  let info: Stats
  try {
    info = await stat(request.sessionDir)
  } catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? `会话工作目录不存在：${request.sessionDir}`
      : `无法检查会话工作目录 ${request.sessionDir}：${problemOf(error)}`)
  }
  if (!info.isDirectory()) throw new Error(`会话工作目录不是目录：${request.sessionDir}`)
  const docsDir = join(request.sessionDir, DOCS_DIR)
  await mkdir(docsDir, { recursive: true, mode: 0o700 })

  let sdk: SdkLocation | undefined
  let sdkProblem: string | undefined
  try {
    sdk = await locateSdk(request)
  } catch (error) {
    if (!(error instanceof PreviewUnavailableError)) throw error
    sdkProblem = error.message
  }

  const exampleResult = await copyExamples(request.examples ?? [], docsDir, request.examplesProblem === undefined, request.examplesProblem)
  const examplesProblem = [request.examplesProblem, ...exampleResult.problems].filter((item): item is string => !!item)

  const written: string[] = []
  if (await writeIfChanged(join(request.sessionDir, AGENTS_FILE), agentsDocument(request, sdk, exampleResult.available))) {
    written.push(join(request.sessionDir, AGENTS_FILE))
  }
  if (await writeIfChanged(join(docsDir, DOCS_README), docsDocument(request, sdk, exampleResult.available))) {
    written.push(join(docsDir, DOCS_README))
  }
  if (sdk) {
    written.push(...(await copySdk(sdk, docsDir)))
  } else {
    await rm(join(docsDir, SDK_DIR), { recursive: true, force: true })
  }
  written.push(...exampleResult.changed)

  return {
    version: GUIDANCE_VERSION,
    written,
    examples: exampleResult.changed,
    ...(sdk ? { sdk } : {}),
    ...(sdkProblem ? { sdkProblem } : {}),
    ...(examplesProblem.length > 0 ? { examplesProblem: examplesProblem.join('；') } : {}),
  }
}
