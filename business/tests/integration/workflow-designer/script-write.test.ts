// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { generateScript } from '../../../domain/workflow-designer/src/client/script-generate.js'
import { readMeta } from '../../../domain/workflow-designer/src/client/script-meta.js'
import { parseScript } from '../../../domain/workflow-designer/src/client/script-parse.js'
import { regionLabels, refreshScriptText, rewriteScriptText } from '../../../domain/workflow-designer/src/client/script-write.js'
import type { AgentNodeSpec, PredicateSpec, PythonNodeSpec, ScriptModel, Statement } from '../../../domain/workflow-designer/src/client/script-model.js'

const python = (id: string, body = `def ${id}(value):\n    return value`): PythonNodeSpec => ({
  kind: 'python', id, fn: id, arity: 1, isAsync: false, timeoutSeconds: 300, retry: { maxAttempts: 1, backoff: 0 }, body,
})

const always = (name: string, value = true): PredicateSpec => ({ name, form: { kind: 'always', value }, body: '' })

const conditional = (): ScriptModel => ({
  title: '需求评审', description: null,
  statements: [
    { kind: 'node', node: python('collect') },
    { kind: 'node', node: python('report') },
    { kind: 'edge', src: 'collect', dst: 'report', when: always('approved') },
    { kind: 'start', node: 'collect' },
    { kind: 'output', node: 'report' },
  ] as Statement[],
})

caseTest('regionLabels reports the marker regions actually present in the document', { category: 'unit', reason: 'The UI gates every dialog edit on this list, and D21 says a script without markers is read-only; the labels must come from the parsed document rather than from the model.' }, () => {
  const text = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const parsed = parseScript(text, 'requirement_review')
  assert.equal(parsed.state, 'parsed')
  assert.deepEqual(regionLabels(parsed.document).sort(), ['helpers', 'node:collect', 'node:report', 'wiring'])
  const handwritten = parseScript('from chrys.workflows import WorkflowBuilder\n\nwf = WorkflowBuilder("x")\n', 'x')
  assert.deepEqual(regionLabels(handwritten.document), [])
})

caseTest('refreshScriptText rewrites only the annotation line and leaves every region byte alone', { category: 'unit', reason: 'D22 refreshes the digest after each chat turn; the agent owns the region content, so the refresh must not regenerate it, and everything outside the annotation must survive byte-for-byte.' }, () => {
  const original = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const edited = original.replace('def collect(value):\n    return value.data', 'def collect(value):\n    return value.text\n# 会话写的注释')
  const refreshed = refreshScriptText(edited, 'requirement_review')
  assert.ok(refreshed !== null)
  const withoutAnnotation = (text: string) => text.split('\n').filter(line => !line.trimStart().startsWith('# @icode-teams:meta')).join('\n')
  assert.equal(withoutAnnotation(refreshed!), withoutAnnotation(edited))
  assert.equal(readMeta(refreshed!, 'requirement_review').state, 'valid', '刷新后摘要必须重新对齐')
  assert.equal(refreshed!.split('\n').filter(line => line.includes('@icode-teams:meta')).length, 1)
})

caseTest('refreshScriptText keeps the annotation on its own line when the file has no trailing newline', { category: 'unit', reason: 'An external editor or the agent can strip the trailing newline; splitting the text at newlines and joining without separators used to glue the annotation onto the previous line — which breaks the PEP 723 closing marker and pushes the annotation off column 0, where readMeta reports it as absent.' }, () => {
  const original = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const trimmed = original.replace(/\n+$/, '')
  assert.ok(!trimmed.endsWith('\n'), '前提：夹具以非换行结尾，且末行是 PEP 723 收尾标记')

  const refreshed = refreshScriptText(trimmed, 'requirement_review')
  assert.ok(refreshed !== null)
  const lines = refreshed!.split('\n')
  assert.equal(lines[0], '# /// script', 'PEP 723 起始标记必须完好')
  assert.ok(lines.includes('# ///'), 'PEP 723 收尾标记必须是独立一行（不能被注解粘上）')
  assert.deepEqual(lines.filter(line => line.startsWith('# @icode-teams:meta')).length, 1, '注解行恰好一行且在第 0 列')
  assert.equal(readMeta(refreshed!, 'requirement_review').state, 'valid')

  assert.equal(refreshScriptText(refreshed!, 'requirement_review'), refreshed)
})

caseTest('refreshScriptText regenerates the annotation from the current text, so a stale title or predicate table is corrected', { category: 'unit', reason: 'The annotation carries the display title and the expressible predicate table; both must describe the file as it is now, otherwise the dialogs would show values the engine will not see.' }, () => {
  const original = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const renamed = original
    .replace('wf = WorkflowBuilder("需求评审")', 'wf = WorkflowBuilder("改名后的需求评审")')
    .replace('    return True', '    return value.data["status"] == "approved"')
  const refreshed = refreshScriptText(renamed, 'requirement_review')
  assert.ok(refreshed !== null)
  const report = readMeta(refreshed!, 'requirement_review')
  assert.equal(report.state, 'valid')
  assert.equal(report.meta?.title, '改名后的需求评审')
  assert.deepEqual(report.meta?.predicates.approved, {
    kind: 'compare', source: 'data', path: ['status'], operator: '==', literal: { kind: 'string', value: 'approved' },
  })
})

caseTest('refreshScriptText returns null for a script it cannot own', { category: 'unit', reason: 'A hand-written script has no markers and an unparseable one has no model; both cases must be reported as "no refresh" instead of a guessed rewrite (D21).' }, () => {
  assert.equal(refreshScriptText('from chrys.workflows import WorkflowBuilder\n\nwf = WorkflowBuilder("x")\n', 'x'), null)
  assert.equal(refreshScriptText('wf = WorkflowBuilder(self.build_title())\n', 'x'), null)
})

caseTest('rewriteScriptText splices only the region the edit changes and keeps raw and node content verbatim', { category: 'unit', reason: '§4.4 allows only targeted marker rewrites; a node edit must not regenerate the helpers region (it may hold user helper functions) nor the python bodies.' }, () => {
  const text = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const parsed = parseScript(text, 'requirement_review')
  assert.equal(parsed.state, 'parsed')
  const model = parsed.model!
  const edited: ScriptModel = {
    ...model,
    statements: model.statements.map(statement =>
      statement.kind === 'node' && statement.node.id === 'collect' && statement.node.kind === 'python'
        ? { ...statement, node: { ...statement.node, timeoutSeconds: 45 } }
        : statement),
  }
  const next = rewriteScriptText({
    document: parsed.document, previous: model, model: edited, edit: { kind: 'python', nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } },
    workflowId: 'requirement_review',
  })
  assert.match(next, /n_collect = wf\.python\("collect", collect, timeout=45\)/)
  const helpersOf = (value: string) => value.slice(value.indexOf('# >>> helpers'), value.indexOf('# <<< helpers'))
  assert.equal(helpersOf(next), helpersOf(text))
  const nodeOf = (value: string) => value.slice(value.indexOf('# >>> node:collect'), value.indexOf('# <<< node:collect'))
  assert.equal(nodeOf(next), nodeOf(text))
  const reparsed = parseScript(next, 'requirement_review')
  assert.equal(reparsed.state, 'parsed')
  assert.equal(readMeta(next, 'requirement_review').state, 'valid')
  assert.equal((reparsed.model!.statements[0] as { node: PythonNodeSpec }).node.timeoutSeconds, 45)
})

caseTest('a predicate edit rewrites the helpers region and nothing else', { category: 'unit', reason: 'Changing an expressible predicate is the one edit that legitimately regenerates the helpers region; the wiring must stay byte-identical because the function name did not change.' }, () => {
  const text = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const parsed = parseScript(text, 'requirement_review')
  const model: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'edge' && statement.when
        ? { ...statement, when: { ...statement.when, form: { kind: 'always' as const, value: false } } }
        : statement),
  }
  const next = rewriteScriptText({
    document: parsed.document, previous: parsed.model!, model, edit: { kind: 'predicate', name: 'approved', form: { kind: 'always', value: false } },
    workflowId: 'requirement_review',
  })
  assert.match(next, /def approved\(value\):\n    return False/)
  const wiringOf = (value: string) => value.slice(value.indexOf('# >>> wiring'), value.indexOf('# <<< wiring'))
  assert.equal(wiringOf(next), wiringOf(text))
})

caseTest('rewriting refuses a document without markers instead of falling back to a whole-file write', { category: 'unit', reason: 'Without markers there is no safe splice point; the caller must get an explicit error so the UI can say the script is out of the plugin contract (D21).' }, () => {
  const handwritten = parseScript('from chrys.workflows import WorkflowBuilder\n\nwf = WorkflowBuilder("x")\n', 'x')
  assert.throws(() => rewriteScriptText({
    document: handwritten.document, previous: conditional(), model: conditional(), edit: { kind: 'python', nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } }, workflowId: 'x',
  }), /标记区/)
})

caseTest('the spliced text re-segments into the same region labels, and lowering a value is stable', { category: 'unit', reason: 'Idempotence matters because refresh and edit both run on the same working copy; a rewrite that drifted on the second pass would keep marking the script stale.' }, () => {
  const text = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const parsed = parseScript(text, 'requirement_review')
  const edit = { kind: 'python' as const, nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } }
  const model: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'node' && statement.node.id === 'collect' && statement.node.kind === 'python'
        ? { ...statement, node: { ...statement.node, timeoutSeconds: 45 } }
        : statement),
  }
  const first = rewriteScriptText({ document: parsed.document, previous: parsed.model!, model, edit, workflowId: 'requirement_review' })
  const second = rewriteScriptText({
    document: parseScript(first, 'requirement_review').document, previous: parseScript(first, 'requirement_review').model!, model: parseScript(first, 'requirement_review').model!,
    edit, workflowId: 'requirement_review',
  })
  assert.equal(second, first)
  assert.deepEqual(
    regionLabels(parseScript(first, 'requirement_review').document).sort(),
    regionLabels(parsed.document).sort(),
  )
})


const agent = (id: string, over: Partial<AgentNodeSpec> = {}): AgentNodeSpec => ({
  kind: 'agent', id, profile: 'Reviewer', model: null, instructionsSuffix: null,
  timeoutSeconds: null, retry: { maxAttempts: 3, backoff: 0 }, ...over,
})

const withAgent = (): ScriptModel => ({
  title: 'Agents', description: null,
  statements: [
    { kind: 'node', node: python('collect') },
    { kind: 'node', node: agent('writer') },
    { kind: 'edge', src: 'collect', dst: 'writer', when: null },
    { kind: 'start', node: 'collect' },
    { kind: 'output', node: 'writer' },
  ] as Statement[],
})

caseTest('editing one node never drops an unrelated node field the reader could not reproduce', { category: 'unit', reason: 'The wiring region is one blob, so regenerating it from the model silently drops anything the model could not read back — here an agent node whose instructions_suffix is a concatenation the reader marks opaque (null). Rewriting only the edited statement leaves that line byte-for-byte intact.' }, () => {
  const generated = generateScript({ model: withAgent(), workflowId: 'agents' })
  const opaqueLine = 'n_writer = wf.agent("writer", profile="Reviewer", instructions_suffix="be " + "terse")'
  const text = generated.replace('n_writer = wf.agent("writer", profile="Reviewer")', opaqueLine)
  const parsed = parseScript(text, 'agents')
  assert.equal(parsed.state, 'parsed')
  assert.equal((parsed.model!.statements[1] as { node: AgentNodeSpec }).node.instructionsSuffix, null)

  const edited: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'node' && statement.node.id === 'collect' && statement.node.kind === 'python'
        ? { ...statement, node: { ...statement.node, timeoutSeconds: 45 } }
        : statement),
  }
  const next = rewriteScriptText({
    document: parsed.document, previous: parsed.model!, model: edited,
    edit: { kind: 'python', nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } }, workflowId: 'agents',
  })
  assert.ok(next.includes(opaqueLine), '另一个节点的拼接式 instructions_suffix 必须逐字节保留')
  assert.match(next, /n_collect = wf\.python\("collect", collect, timeout=45\)/)
})

caseTest('editing a node whose own line the reader could not reproduce fails loudly instead of dropping the rest of the line', { category: 'unit', reason: 'When the edited statement itself carries an unreadable field, its canonical text does not appear in the script; splicing must refuse rather than replace a different (or partial) line, because that would silently discard the field the reader could not read.' }, () => {
  const generated = generateScript({ model: withAgent(), workflowId: 'agents' })
  const opaqueLine = 'n_writer = wf.agent("writer", profile="Reviewer", instructions_suffix="be " + "terse")'
  const text = generated.replace('n_writer = wf.agent("writer", profile="Reviewer")', opaqueLine)
  const parsed = parseScript(text, 'agents')
  assert.equal(parsed.state, 'parsed')
  const edited: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'node' && statement.node.id === 'writer' && statement.node.kind === 'agent'
        ? { ...statement, node: { ...statement.node, profile: 'QA' } }
        : statement),
  }
  assert.throws(() => rewriteScriptText({
    document: parsed.document, previous: parsed.model!, model: edited,
    edit: { kind: 'agent', nodeId: 'writer', profile: 'QA', model: null, instructionsSuffix: null, timeoutSeconds: null, retry: { maxAttempts: 3, backoff: 0 } }, workflowId: 'agents',
  }), /不能安全重写/)
})

caseTest('a predicate edit rewrites only that function and keeps a helper the python body calls', { category: 'unit', reason: 'The helpers region is not predicates-only: the agent may put auxiliary functions there and call them from a python node body. A whole-region regeneration drops them and the workflow then fails at run time with NameError, so only the named predicate function may be replaced.' }, () => {
  const text = generateScript({ model: conditional(), workflowId: 'requirement_review' })
  const helper = 'def helper(value):\n    return value.text.strip()'
  const withHelper = text.replace('# >>> helpers\n', `# >>> helpers\n${helper}\n\n`)
  const parsed = parseScript(withHelper, 'requirement_review')
  assert.equal(parsed.state, 'parsed')
  const edited: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'edge' && statement.when
        ? { ...statement, when: { ...statement.when, form: { kind: 'always' as const, value: false } } }
        : statement),
  }
  const next = rewriteScriptText({
    document: parsed.document, previous: parsed.model!, model: edited,
    edit: { kind: 'predicate', name: 'approved', form: { kind: 'always', value: false } }, workflowId: 'requirement_review',
  })
  assert.ok(next.includes(helper), 'helpers 区里被 python 节点体调用的辅助函数不能被删')
  assert.match(next, /def approved\(value\):\n    return False/)
})

const withLoop = (): ScriptModel => ({
  title: 'Loops', description: null,
  statements: [
    { kind: 'node', node: python('entry') },
    {
      kind: 'loop', id: 'refine', bodyFn: '_loop_body_refine', entry: 'draft', exit: 'draft',
      body: [{ kind: 'node', node: python('draft') }],
      until: always('done'), maxIterations: 3, onExhausted: 'continue',
    },
    { kind: 'start', node: 'entry' },
    { kind: 'output', node: 'entry' },
  ] as Statement[],
})

caseTest('an agent edit replaces only that node line and leaves the edge that references it alone', { category: 'unit', reason: 'agent nodes carry profile/model/instructions_suffix/timeout/retry; the write-back must land those on the one assignment line and keep every other wiring statement — including the edge that names the handle — byte-for-byte.' }, () => {
  const text = generateScript({ model: withAgent(), workflowId: 'agents' })
  const parsed = parseScript(text, 'agents')
  assert.equal(parsed.state, 'parsed')
  const edited: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'node' && statement.node.id === 'writer'
        ? { kind: 'node', node: agent('writer', { profile: 'QA', instructionsSuffix: 'be terse', timeoutSeconds: 90 }) }
        : statement),
  }
  const next = rewriteScriptText({
    document: parsed.document, previous: parsed.model!, model: edited,
    edit: { kind: 'agent', nodeId: 'writer', profile: 'QA', model: null, instructionsSuffix: 'be terse', timeoutSeconds: 90, retry: { maxAttempts: 3, backoff: 0 } }, workflowId: 'agents',
  })
  assert.match(next, /n_writer = wf\.agent\("writer", profile="QA", instructions_suffix="be terse", timeout=90\)/)
  assert.ok(next.includes('wf.edge(n_collect, n_writer)'), '引用该节点的边保持不变')
})

caseTest('editing a node inside a loop body matches its indented scope line', { category: 'unit', reason: 'A loop body statement is emitted with the scope receiver and indented four spaces inside the region; the write-back must reproduce that exact line, otherwise the only node type the dialog can reach inside a loop could never be edited.' }, () => {
  const text = generateScript({ model: withLoop(), workflowId: 'loops' })
  assert.ok(text.includes('    n_draft = scope.python("draft", draft)'), '前提：循环体内的句柄行带 4 空格缩进')
  const parsed = parseScript(text, 'loops')
  assert.equal(parsed.state, 'parsed')
  const edited: ScriptModel = {
    ...parsed.model!,
    statements: parsed.model!.statements.map(statement =>
      statement.kind === 'loop'
        ? {
          ...statement,
          body: statement.body.map(body =>
            body.kind === 'node' && body.node.id === 'draft' ? { ...body, node: { ...body.node, timeoutSeconds: 45 } } : body),
        }
        : statement),
  }
  const next = rewriteScriptText({
    document: parsed.document, previous: parsed.model!, model: edited,
    edit: { kind: 'python', nodeId: 'draft', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } }, workflowId: 'loops',
  })
  assert.ok(next.includes('    n_draft = scope.python("draft", draft, timeout=45)'), '循环体内节点被改写且保持 4 空格缩进')
  const reparsed = parseScript(next, 'loops')
  assert.equal(reparsed.state, 'parsed')
  assert.equal(readMeta(next, 'loops').state, 'valid')
})


const FAKE_BODY = '# @icode-teams:meta not-a-real-annotation-in-the-body'
const FAKE_STRING = '# @icode-teams:meta not-a-real-annotation-in-a-string'

const nodeWithFakeMetaLines = (id: string): PythonNodeSpec => ({
  kind: 'python', id, fn: id, arity: 1, isAsync: false, timeoutSeconds: 300, retry: { maxAttempts: 1, backoff: 0 },
  body: [
    `def ${id}(value):`,
    `    ${FAKE_BODY}`,
    '    note = """',
    `    ${FAKE_STRING}`,
    '    """',
    '    return value.text',
  ].join('\n'),
})

const fakeMetaModel = (): ScriptModel => ({
  title: 'Fake Meta', description: null,
  statements: [
    { kind: 'node', node: nodeWithFakeMetaLines('collect') },
    { kind: 'node', node: python('report') },
    { kind: 'edge', src: 'collect', dst: 'report', when: null },
    { kind: 'start', node: 'collect' },
    { kind: 'output', node: 'report' },
  ] as Statement[],
})

caseTest('only a column-0 @icode-teams:meta line is an annotation; indented same-prefix lines are content', { category: 'unit', reason: 'A body comment or a triple-quoted line with the meta prefix must not be stripped: stripping it makes the digest blind to a deletion (a silent tamper) and lets a refresh delete the line with no signal. The anchor line the plugin writes is always at column 0, so that is the only safe lexical rule.' }, () => {
  const text = generateScript({ model: fakeMetaModel(), workflowId: 'fake_meta' })

  assert.ok(text.includes(`    ${FAKE_BODY}`), '函数体内缩进同前缀行必须原样保留')
  assert.ok(text.includes(`    ${FAKE_STRING}`), '三引号字符串内缩进同前缀行必须原样保留')
  assert.equal(text.split('\n').filter(line => line.startsWith('# @icode-teams:meta')).length, 1)
  assert.equal(readMeta(text, 'fake_meta').state, 'valid')

  const tampered = text.replace(`    ${FAKE_BODY}\n`, '')
  assert.equal(readMeta(tampered, 'fake_meta').state, 'stale')

  const refreshed = refreshScriptText(text, 'fake_meta')
  assert.equal(refreshed, text)

  const parsed = parseScript(text, 'fake_meta')
  assert.equal(parsed.state, 'parsed')
  const next = rewriteScriptText({
    document: parsed.document,
    previous: parsed.model!,
    model: {
      ...parsed.model!,
      statements: parsed.model!.statements.map(statement =>
        statement.kind === 'node' && statement.node.id === 'collect' && statement.node.kind === 'python'
          ? { ...statement, node: { ...statement.node, timeoutSeconds: 45 } }
          : statement),
    },
    edit: { kind: 'python', nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } },
    workflowId: 'fake_meta',
  })
  assert.ok(next.includes(`    ${FAKE_BODY}`))
  assert.ok(next.includes(`    ${FAKE_STRING}`))
  assert.equal(next.split('\n').filter(line => line.startsWith('# @icode-teams:meta')).length, 1)
  assert.equal(readMeta(next, 'fake_meta').state, 'valid', '编辑后的注解必须仍然描述编辑后的正文')
})


caseTest('refresh and edit keep a CRLF script byte-identical outside the annotation line', { category: 'unit', reason: 'The digest is intentionally line-ending-insensitive, but the write-back must not normalize the whole file to LF: that silently rewrites every line of a Windows script. Refresh may only touch the annotation line; an edit may only touch the named regions, with every other byte and both line endings untouched.' }, () => {
  const id = 'requirement_review'
  const crlf = generateScript({ model: conditional(), workflowId: id }).replace(/\n/g, '\r\n')
  assert.equal(/\n/.test(crlf.replace(/\r\n/g, '')), false, '测试输入本身必须是纯 CRLF')

  const refreshed = refreshScriptText(crlf, id)
  assert.equal(refreshed, crlf)
  assert.equal(/\n/.test(refreshed!.replace(/\r\n/g, '')), false, '刷新不得引入裸 LF')

  const parsed = parseScript(crlf, id)
  assert.equal(parsed.state, 'parsed')
  const edited = rewriteScriptText({
    document: parsed.document,
    previous: parsed.model!,
    model: {
      ...parsed.model!,
      statements: parsed.model!.statements.map(statement =>
        statement.kind === 'node' && statement.node.id === 'collect' && statement.node.kind === 'python'
          ? { ...statement, node: { ...statement.node, timeoutSeconds: 45 } }
          : statement),
    },
    edit: { kind: 'python', nodeId: 'collect', timeoutSeconds: 45, retry: { maxAttempts: 1, backoff: 0 } },
    workflowId: id,
  })
  assert.equal(/\n/.test(edited.replace(/\r\n/g, '')), false, '编辑后不得出现裸 LF')

  const regionText = (value: string, label: string): string => {
    for (const part of parseScript(value, id).document) {
      if (part.kind !== 'region') continue
      const key = part.name === null ? part.region : `${part.region}:${part.name}`
      if (key === label) return part.text
    }
    return ''
  }
  for (const label of ['node:collect', 'node:report', 'helpers']) {
    assert.equal(regionText(edited, label), regionText(crlf, label), `${label} 区内容必须逐字节不变`)
  }
  const rawWithoutMeta = (value: string): string => {
    let raw = ''
    for (const part of parseScript(value, id).document) if (part.kind === 'raw') raw += part.text
    return raw.replace(/# @icode-teams:meta[^\r\n]*\r?\n?/g, '')
  }
  assert.equal(rawWithoutMeta(edited), rawWithoutMeta(crlf))
})
