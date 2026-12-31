// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { WorkflowManifest } from '../../../domain/collaboration-workflow/contracts/contract.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { packCollaborationWorkflow, packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/pack.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { canonical, parseSource, sha256 } from '../../../domain/collaboration-workflow/src/shared/source.js'
import { editDefinition, validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
const execFileAsync = promisify(execFile)
const feature = () => readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
caseTest('collaboration definitions preserve parallel joins, custom standards and explicit rework', { category: 'unit', reason: 'Agent-authored definitions must express real collaboration relationships without execution nodes.' }, async () => {
  const result = validateSource(await feature())
  assert.equal(result.valid, true, JSON.stringify(result))
  if (!result.valid) return
  const serial = validateSource((await feature()).replace('parallelTesting: true', 'parallelTesting: false'))
  assert.equal(serial.valid, true, JSON.stringify(serial))
  if (serial.valid) assert.equal(serial.manifest.nodes.length, 3)
  assert.equal(result.manifest.nodes.find(n => n.id === 'accept')?.join, 'all')
  assert.equal(result.manifest.edges.filter(e => e.to === 'accept').length, 2)
  const research = validateSource(await readFile(new URL('../../../domain/collaboration-workflow/examples/research.collaboration.txt', import.meta.url), 'utf8'))
  assert.equal(research.valid, true, JSON.stringify(research))
  const edit = editDefinition(7, result.manifest, (await feature()).replace("'develop', '开发'", "'develop', '实现'"))
  assert.equal(edit.baseRevision, 7)
  assert.deepEqual(edit.changes.removed, [])
  assert.ok(edit.changes.retained.includes('develop'))
  assert.deepEqual(edit.changes.changed, ['develop'])
  const removed = editDefinition(7, result.manifest, (await feature()).replace('parallelTesting: true', 'parallelTesting: false'))
  assert.deepEqual(removed.changes.removed, ['test-plan'])
  assert.equal(removed.changes.relationshipsChanged, true)
  const replaced = editDefinition(7, result.manifest, (await feature()).replace("version: '1.0.0'", "version: '2.0.0'"))
  assert.equal(replaced.validation.valid, true)
  assert.equal(replaced.changes.replaced.length, 4)
})
caseTest('collaboration source cannot execute code or publish a separately modified manifest', { category: 'unit', reason: 'Service publication re-parses exact source as data rather than trusting client rendering or executing uploaded scripts.' }, async () => {
  for (const source of ['export default defineWorkflow(process.exit());', 'while(true){}', 'export default defineWorkflow({...other});', 'export default defineWorkflow({x: (()=>process.exit())()});']) assert.equal(validateSource(source).valid, false)
  const source = await feature(), valid = validateSource(source)
  assert.equal(valid.valid, true)
  if (!valid.valid) return
  const tampered = structuredClone(valid.manifest); tampered.nodes[0].title = 'forged'
  const mismatch = validateSource(source, tampered)
  assert.equal(mismatch.valid, false)
  if (!mismatch.valid) assert.equal(mismatch.diagnostics[0].code, 'MANIFEST_MISMATCH')
  assert.equal(validateSource(`${source}\n`, valid.manifest).valid, false, 'exact source digest includes whitespace')
})
caseTest('collaboration validation locates illegal output references and normal dependency cycles', { category: 'unit', reason: 'Malformed dependencies must not become a plausible graph or hide missing input provenance.' }, async () => {
  const source = await feature()
  const missing = validateSource(source.replace("output: 'conclusion'", "output: 'missing'"))
  assert.equal(missing.valid, false)
  if (!missing.valid) assert.ok(missing.diagnostics.some(d => d.code === 'CONDITION_REFERENCE' && d.path === 'edges[4].condition'))
  const cycle = validateSource(source.replace("kind: 'rework'", "kind: 'conditional'"))
  assert.equal(cycle.valid, false)
  if (!cycle.valid) assert.ok(cycle.diagnostics.some(d => d.code === 'DEPENDENCY_CYCLE'))
})
caseTest('collaboration pure evaluation budgets reject expanding data and source errors retain coordinates', { category: 'unit', reason: 'Attacker-controlled source must stay bounded without eval fallback or executable globals.' }, async () => {
  const expansion = ['const a = "aaaaaaaaaaaaaaaa";', ...Array.from({ length: 20 }, (_, i) => `const v${i} = ${i ? `v${i - 1}` : 'a'} + ${i ? `v${i - 1}` : 'a'};`), 'export default defineWorkflow({value: v19});'].join('\n')
  const result = validateSource(expansion)
  assert.equal(result.valid, false)
  if (!result.valid) { assert.match(result.diagnostics[0].message, /limit/); assert.ok(result.diagnostics[0].line) }
  const retainedArrays = `const seed = [${Array.from({ length: 2048 }, () => 'null').join(',')}];\n` + Array.from({ length: 40 }, (_, i) => `const copy${i} = [...seed];`).join('\n') + '\n' + await feature()
  const allocation = validateSource(retainedArrays)
  assert.equal(allocation.valid, false)
  if (!allocation.valid) { assert.match(allocation.diagnostics[0].message, /construction entries budget/); assert.ok(allocation.diagnostics[0].line) }
  const closures = Array.from({ length: 400 }, (_, i) => `const helper${i} = () => null;`).join('\n') + '\n' + await feature()
  const captured = validateSource(closures)
  assert.equal(captured.valid, false)
  if (!captured.valid) assert.match(captured.diagnostics[0].message, /construction entries budget/)
  const unicodeSource = `const wide = ${JSON.stringify('汉'.repeat(8000))};\n` + (await feature()).replace("['核对任务约定，保留实际采用依据']", `[${Array.from({ length: 44 }, () => 'wide').join(',')}]`)
  const wire = validateSource(unicodeSource)
  assert.equal(wire.valid, false, 'expanded definition limit measures UTF-8 bytes')
  if (!wire.valid) assert.match(wire.diagnostics[0].message, /limit/)
  const invalid = validateSource('const x = process.exit();\nexport default defineWorkflow(x);')
  assert.equal(invalid.valid, false)
  if (!invalid.valid) { assert.equal(invalid.diagnostics[0].line, 1); assert.ok(invalid.diagnostics[0].column) }
})
caseTest('expanded manifests remain editable within the definition budget', { category: 'unit', reason: 'Reusable source can expand beyond the source text limit; baseline validation must use the manifest limit instead of pretending the snapshot is source code.' }, async () => {
  const source = `const large = ${JSON.stringify('x'.repeat(8000))};\n` + (await feature()).replace("['核对任务约定，保留实际采用依据']", `[${Array.from({ length: 40 }, () => 'large').join(',')}]`)
  const result = validateSource(source)
  assert.equal(result.valid, true, JSON.stringify(result).slice(0, 1000))
  if (!result.valid) return
  assert.ok(JSON.stringify(result.manifest).length > 262144)
  const edit = editDefinition(1, result.manifest, source.replace("'develop', '开发'", "'develop', '实现'"))
  assert.equal(edit.validation.valid, true)
  assert.deepEqual(edit.changes.changed, ['develop'])
})

caseTest('unreferenced reusable node standards still validate their display fields', { category: 'unit', reason: 'A published reusable standard is immutable even before a node adopts it, so invalid fields must not be stored as a valid version.' }, async () => {
  const source = (await feature()).replace('standards: [work, analysis]', "standards: [work, analysis, { ...work, id: 'unused', display: { icon: 'work', fields: ['missing'] } }]")
  const result = validateSource(source)
  assert.equal(result.valid, false)
  if (!result.valid) assert.ok(result.diagnostics.some(d => d.code === 'DISPLAY_FIELD' && d.path === 'standards[2].display.fields'))
})

caseTest('nodes describe their work without Skill bindings and retire historical bindings through versioned edits', { category: 'unit', reason: 'Node-specific work stays in the definition; removing old bindings must preserve baseline integrity and immutable versions.' }, async () => {
  const source = await feature(), parsed = validateSource(source)
  assert.equal(parsed.valid, true)
  if (!parsed.valid) return
  for (const skills of [[], [{ kind: 'repository', repositoryId: 'primary', path: '.agents/skills/teams-collaboration', sha256: 'b'.repeat(64), required: true }]]) {
    const oldSource = source.replace('configuration: {}, guidance:', `skills: ${JSON.stringify(skills)}, configuration: {}, guidance:`)
    const rejected = validateSource(oldSource)
    assert.equal(rejected.valid, false)
    if (!rejected.valid) assert.ok(rejected.diagnostics.some(d => d.code === 'UNKNOWN_FIELD' && d.path === 'standards[0].skills'))
    const historical: WorkflowManifest = structuredClone(parsed.manifest)
    Object.assign(historical.standards[0], { skills })
    historical.source.sha256 = sha256(oldSource)
    const { manifestSha256: _hash, ...body } = historical
    historical.manifestSha256 = sha256(canonical(body))
    const unchangedVersion = editDefinition(4, historical, source)
    assert.equal(unchangedVersion.validation.valid, false, 'removing a binding cannot rewrite the old standard version')
    const edited = editDefinition(4, historical, source.replace("version: '1.0.0'", "version: '1.0.1'"))
    assert.equal(edited.validation.valid, true, JSON.stringify(edited))
    assert.deepEqual(edited.changes.removed, [])
    assert.equal(edited.changes.retained.length, historical.nodes.length)
    assert.equal(edited.changes.replaced.length, historical.nodes.length)
    assert.deepEqual((historical.standards[0] as unknown as {skills: unknown[]}).skills, skills, 'history stays unchanged')
    historical.nodes[0].title = 'tampered'
    assert.throws(() => editDefinition(4, historical, source), /INVALID_BASELINE/)
  }
})
caseTest('named resource bindings preserve exact type and content versions without an execution runtime', {category:'unit',reason:'The public workflow definition must retain named resource inputs/outputs and reject mismatched type versions.'},async()=>{
  const parsed=validateSource(await feature());assert.equal(parsed.valid,true);if(!parsed.valid)return
  const definition:any=structuredClone(parsed.manifest);delete definition.source;delete definition.manifestSha256
  const type={id:'design',version:'1',digest:'a'.repeat(64)},standard=definition.standards[0]
  standard.inputs.design={type:'object',required:true,description:'Pinned design',resourceType:type}
  standard.outputs.proposal={type:'object',required:true,description:'Design revision',resourceType:type}
  for(const node of definition.nodes.filter((n:any)=>n.standard.id===standard.id&&n.standard.version===standard.version))node.inputs.design={kind:'resource',resourceId:'315c0313-9205-484b-aeb5-4ac7ca505e89',version:2,digest:'b'.repeat(64),type,sections:['overview']}
  const encode=()=>`export default defineWorkflow(${JSON.stringify(definition)});`
  const result=validateSource(encode());assert.equal(result.valid,true,JSON.stringify(result))
  if(result.valid)assert.deepEqual({...result.manifest.standards[0].outputs.proposal.resourceType},type)
  const node=definition.nodes.find((n:any)=>n.inputs.design)
  node.inputs.design={...node.inputs.design,type:{...type,version:'2'}}
  const mismatch=validateSource(encode());assert.equal(mismatch.valid,false)
  if(!mismatch.valid)assert.ok(mismatch.diagnostics.some(d=>d.code==='RESOURCE_TYPE'))
})

caseTest('task templates allow custom root names and flat JSON definitions while preserving historical fixed versions', {category:'unit',reason:'New definition validation enforces DAG/root structural invariants without hardcoding Chinese first-node titles, supports flat JSON definitions, and keeps fixed historical templates verifiable.'}, async () => {
  const { builtinTemplate } = await import('../../../domain/collaboration-workflow/src/service/builtin-templates.js')
  const { validatePinnedSource } = await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  const current = builtinTemplate('team','project','builtin.task.feature','2.0.0')!
  assert.equal(validateSource(current.source,current.manifest).valid,true)
  const encode=(definition: unknown)=>`export default defineWorkflow(${JSON.stringify(definition)});`
  const definition:any=structuredClone(current.manifest); delete definition.source; delete definition.manifestSha256
  const customTitle = structuredClone(definition)
  delete customTitle.standards[0].nodeType
  customTitle.nodes[0].title = '需求澄清'
  assert.equal(validateSource(encode(customTitle)).valid, true)
  const flatJson = JSON.stringify({
    id: 'requirement-delivery',
    title: '需求交付',
    category: 'feature',
    nodes: [
      { id: 'clarify', title: '需求澄清', roles: { responsible: ['任务负责人'] }, guidance: ['确认需求目标'], completion: ['已明确验收标准'], deliverables: [{ key: 'brief', name: '需求说明', required: false }] },
      { id: 'deliver', title: '交付实现' },
    ],
    edges: [{ id: 'clarify-deliver', from: 'clarify', to: 'deliver', kind: 'dependency', label: '澄清完成后交付' }],
  })
  const flatResult = validateSource(flatJson)
  assert.equal(flatResult.valid, true)
  if (flatResult.valid) {
    assert.equal(flatResult.manifest.standards.length, 2)
    assert.equal(flatResult.manifest.standards[0].id, 'requirement-delivery.standard.clarify')
    assert.equal(flatResult.manifest.nodes[0].title, '需求澄清')
    assert.equal(validatePinnedSource(flatJson, flatResult.manifest).valid, true)
  }
  const cyclic = JSON.stringify({
    id: 'cyclic',
    title: 'Cyclic',
    nodes: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
    edges: [
      { id: 'ab', from: 'a', to: 'b', kind: 'dependency', label: 'a to b' },
      { id: 'ba', from: 'b', to: 'a', kind: 'dependency', label: 'b to a' },
    ],
  })
  const cyclicResult = validateSource(cyclic)
  assert.equal(cyclicResult.valid, false)
  if (!cyclicResult.valid) assert.ok(cyclicResult.diagnostics.some(d => d.code === 'DEPENDENCY_CYCLE'))
  const old=builtinTemplate('team','project','builtin.task.feature','1.1.0')!
  assert.equal(validatePinnedSource(old.source,old.manifest).valid,true)
  assert.equal(old.manifest.nodes[0].title,'分析需求')
})

caseTest('lightweight workflow parser preserves expression semantics, coordinates, nesting limits and rejects illegal TS/JS syntax', { category: 'unit', reason: 'Replacing the TypeScript compiler with a bounded parser must preserve exact expression semantics, diagnostics and security boundaries without fallback.' }, async () => {
  const richSource = [
    '// leading comment',
    'const a = 1, b = -2.5',
    '/* block\ncomment */',
    'const flags = { on: true, off: false, default: "ok", "k-1": "val" }',
    'const mk = x => y => `${x}:${`${y}-${flags.default}`}`',
    'const curried = (p, q,) => ({ p, q, ...flags, default: p + q })',
    'const logic = false && unknownGlobal || true && (1 === 1 && "a" !== "b" && !flags.off)',
    'const shortOr = true || unknownGlobal',
    'const nestedTernary = flags.off ? "no" : flags.on ? "yes" : "never"',
    'const escaped = "line1\\n\\t\\x41\\u0042\\u{1F600}"',
    'const list = [...flags.on ? [1, 0x10, 1e2, .5,] : []]',
    'export default defineWorkflow({',
    '  logic, shortOr, nestedTernary, escaped, list, b, a,',
    '  label: mk("pre")("post"),',
    '  obj: curried("hello-", flags["k-1"]),',
    '  plain: `no-sub`,',
    '})',
  ].join('\n')
  const rich = parseSource(richSource)
  assert.equal(rich.diagnostics.length, 0, JSON.stringify(rich.diagnostics))
  const def = rich.definition as unknown as Record<string, unknown>
  assert.equal(def.logic, true)
  assert.equal(def.shortOr, true)
  assert.equal(def.nestedTernary, 'yes')
  assert.equal(def.escaped, 'line1\n\tAB\u{1F600}')
  assert.deepEqual(def.list, [1, 16, 100, 0.5])
  assert.equal(def.a, 1)
  assert.equal(def.b, -2.5)
  assert.equal(def.label, 'pre:post-ok')
  assert.deepEqual({ ...(def.obj as Record<string, unknown>) }, { p: 'hello-', q: 'val', on: true, off: false, default: 'hello-val', 'k-1': 'val' })
  assert.equal(def.plain, 'no-sub')

  const syntaxCases: Array<[string, number, number]> = [
    ['const a = 1;\nconst b = 2;\nexport default defineWorkflow({ x: "unterminated });', 3, 36],
    ['const a = 1;\nexport default defineWorkflow({\n  x: true ? 1\n});', 4, 1],
    ['const a = 1;\n/* unterminated comment', 2, 1],
    ['const a = 1;\nexport default defineWorkflow({});\nconst trailing = 1;', 3, 1],
    ['const a = 1;\nconst a = 2;\nexport default defineWorkflow({});', 2, 7],
    ['const a = 1 const b = 2;\nexport default defineWorkflow({});', 1, 13],
    ['', 1, 1],
  ]
  for (const [src, expectedLine, expectedCol] of syntaxCases) {
    const res = parseSource(src)
    assert.equal(res.definition, undefined, `expected failure for: ${src}`)
    assert.equal(res.diagnostics[0]?.code, 'SOURCE_SYNTAX', JSON.stringify(res.diagnostics))
    assert.equal(res.diagnostics[0]?.path, 'source')
    assert.equal(res.diagnostics[0]?.line, expectedLine, `line mismatch for ${src}: ${JSON.stringify(res.diagnostics)}`)
    assert.equal(res.diagnostics[0]?.column, expectedCol, `column mismatch for ${src}: ${JSON.stringify(res.diagnostics)}`)
  }

  for (const deep of [
    `export default defineWorkflow(${'('.repeat(300)}1${')'.repeat(300)});`,
    `export default defineWorkflow(${'['.repeat(300)}${']'.repeat(300)});`,
    `export default defineWorkflow(${'!'.repeat(300)}true);`,
  ]) {
    const res = parseSource(deep)
    assert.equal(res.definition, undefined)
    assert.equal(res.diagnostics[0]?.code, 'SOURCE_LIMIT', JSON.stringify(res.diagnostics))
    assert.equal(res.diagnostics[0]?.path, 'source')
  }
  const evalDeep = parseSource(`export default defineWorkflow(${'['.repeat(80)}${']'.repeat(80)});`)
  assert.equal(evalDeep.definition, undefined)
  assert.equal(evalDeep.diagnostics[0]?.code, 'SOURCE_SYNTAX')
  assert.match(evalDeep.diagnostics[0]?.message ?? '', /budget exceeded/)

  const rejectedSources = [
    'export default defineWorkflow({ __proto__: {} });',
    'export default defineWorkflow({ constructor: 1 });',
    'export default defineWorkflow({ prototype: 1 });',
    'export default defineWorkflow({ "__proto__": {} });',
    'const constructor = 1; export default defineWorkflow({ constructor });',
    'const o = { a: 1 }; export default defineWorkflow({ x: o.__proto__ });',
    'const o = { a: 1 }; export default defineWorkflow({ x: o["constructor"] });',
    'const o = { a: 1 }; export default defineWorkflow({ x: o.prototype });',
    'const x: number = 1; export default defineWorkflow({ x });',
    'const x = 1 as number; export default defineWorkflow({ x });',
    'export default defineWorkflow<any>({});',
    'type Foo = { a: number }; export default defineWorkflow({});',
    'interface Foo { a: number } export default defineWorkflow({});',
    'import fs from "node:fs"; export default defineWorkflow({});',
    'export const x = 1; export default defineWorkflow({});',
    'let x = 1; export default defineWorkflow({ x });',
    'var x = 1; export default defineWorkflow({ x });',
    'function f() { return 1; } export default defineWorkflow({});',
    'const f = () => { return 1; }; export default defineWorkflow({});',
    'const f = (...a) => a; export default defineWorkflow({});',
    'const f = (a = 1) => a; export default defineWorkflow({});',
    'const f = ({ a }) => a; export default defineWorkflow({});',
    'const f = async () => 1; export default defineWorkflow({});',
    'const f = (a, a) => a; export default defineWorkflow({});',
    'const defineWorkflow = () => ({}); export default defineWorkflow({});',
    'export default defineWorkflow({ x: 1 == 1 });',
    'export default defineWorkflow({ x: 1 < 2 });',
    'export default defineWorkflow({ x: 1 + 2 });',
    'export default defineWorkflow({ x: 2 * 3 });',
    'export default defineWorkflow({ x: --1 });',
    'export default defineWorkflow({ x: typeof 1 });',
    'export default defineWorkflow({ x: [1, , 2] });',
    'const k = "a"; export default defineWorkflow({ [k]: 1 });',
    'export default defineWorkflow({ 0: "a" });',
    'export default defineWorkflow({ f() {} });',
    'export default defineWorkflow({ x: null === null });',
    'export default defineWorkflow({ x: 1 && true });',
    'export default defineWorkflow({ x: "a" ? 1 : 2 });',
    'const o = { a: 1 }; export default defineWorkflow({ x: o?.a });',
    'const arr = [1]; export default defineWorkflow({ x: arr[0] });',
    'export default defineWorkflow({ x: "abc".length });',
    'export default defineWorkflow({ x: 1e309 });',
    'export default defineWorkflow({ fn: () => 1 });',
    'export default defineWorkflow();',
    'export default defineWorkflow({}, {});',
  ]
  for (const src of rejectedSources) {
    const res = parseSource(src)
    assert.equal(res.definition, undefined, `expected rejection for: ${src}`)
    assert.equal(res.diagnostics[0]?.code, 'SOURCE_SYNTAX', `expected SOURCE_SYNTAX for: ${src}, got: ${JSON.stringify(res.diagnostics)}`)
    assert.ok(res.diagnostics[0]?.line && res.diagnostics[0].line >= 1, `expected line for: ${src}`)
    assert.ok(res.diagnostics[0]?.column && res.diagnostics[0].column >= 1, `expected column for: ${src}`)
  }
})

caseTest('lightweight workflow parser handles CRLF, Unicode line terminators, template escapes, numeric literals and Unicode identifiers', { category: 'unit', reason: 'Lexer and parser must normalize cross-platform line endings, match nested template braces/escapes, validate numeric/escape boundaries and support Unicode identifiers accurately.' }, async () => {
  const source = [
    'const 流程名称 = \'协作\\\'流\';',
    'const cont = "he\\\r\nllo\\\u2028wor\\\u2029ld";',
    'const tplNorm = `a\r\nb\rc\nd`;',
    'const tplBraces = `${({ a: 1 }).a}-${"}"}-${1 /* } */}-${1 // }\n}`;',
    'const tplEscaped = `\\${1}-\\`ok\\``;',
    'const nums = [0b1010, 0B11, 0o755, 0O10];',
    'const 阶段配置 = { 标题: 流程名称, 版本: 0b10 };',
    'export default defineWorkflow({',
    '  cont, tplNorm, tplBraces, tplEscaped, nums,',
    '  名称: 阶段配置.标题,',
    '  流程名称,',
    '  版本: 阶段配置.版本,',
    '});',
  ].join('\r\n')
  const parsed = parseSource(source)
  assert.equal(parsed.diagnostics.length, 0, JSON.stringify(parsed.diagnostics))
  const def = parsed.definition as unknown as Record<string, unknown>
  assert.equal(def.cont, 'helloworld')
  assert.equal(def.tplNorm, 'a\nb\nc\nd')
  assert.equal(def.tplBraces, '1-}-1-1')
  assert.equal(def.tplEscaped, '${1}-`ok`')
  assert.deepEqual(def.nums, [10, 3, 493, 8])
  assert.equal(def['名称'], '协作\'流')
  assert.equal(def['流程名称'], '协作\'流')
  assert.equal(def['版本'], 2)

  const coordinateCases: Array<[string, number, number]> = [
    ['const a = 1;\r\nconst b = 2;\r\nexport default defineWorkflow({ x: "unterminated });', 3, 36],
    ['const a = 1;\u2028export default defineWorkflow({\u2029  x: true ? 1\u2028});', 4, 1],
    ['const a = 1;\nexport default defineWorkflow({ x: `unterminated', 2, 36],
    ['const a = 1;\nexport default defineWorkflow({ x: `a ${1', 2, 42],
    ['const a = 1;\nexport default defineWorkflow({ x: `a ${1} unterminated', 2, 43],
    ['export default defineWorkflow({ x: 0b12 });', 1, 36],
    ['export default defineWorkflow({ x: 0o79 });', 1, 36],
  ]
  for (const [src, expectedLine, expectedCol] of coordinateCases) {
    const res = parseSource(src)
    assert.equal(res.definition, undefined, `expected failure for: ${JSON.stringify(src)}`)
    assert.equal(res.diagnostics[0]?.code, 'SOURCE_SYNTAX', JSON.stringify(res.diagnostics))
    assert.equal(res.diagnostics[0]?.path, 'source')
    assert.equal(res.diagnostics[0]?.line, expectedLine, `line mismatch for ${JSON.stringify(src)}: ${JSON.stringify(res.diagnostics)}`)
    assert.equal(res.diagnostics[0]?.column, expectedCol, `column mismatch for ${JSON.stringify(src)}: ${JSON.stringify(res.diagnostics)}`)
  }

  const invalidCases = [
    'export default defineWorkflow({ x: 010 });',
    'export default defineWorkflow({ x: 0x });',
    'export default defineWorkflow({ x: 0b2 });',
    'export default defineWorkflow({ x: 0o9 });',
    'export default defineWorkflow({ x: "\\01" });',
    'export default defineWorkflow({ x: "\\xZZ" });',
    'export default defineWorkflow({ x: "\\u123" });',
    'export default defineWorkflow({ x: "\\u{110000}" });',
    'export default defineWorkflow({ x: "line1\nline2" });',
    'export default defineWorkflow({ x: \'line1\r\nline2\' });',
  ]
  for (const src of invalidCases) {
    const res = parseSource(src)
    assert.equal(res.definition, undefined, `expected syntax error for: ${JSON.stringify(src)}`)
    assert.equal(res.diagnostics[0]?.code, 'SOURCE_SYNTAX', `expected SOURCE_SYNTAX for ${JSON.stringify(src)}: ${JSON.stringify(res.diagnostics)}`)
    assert.equal(res.diagnostics[0]?.path, 'source')
    assert.ok(res.diagnostics[0]?.line && res.diagnostics[0].line >= 1, `expected 1-based line for ${JSON.stringify(src)}`)
    assert.ok(res.diagnostics[0]?.column && res.diagnostics[0].column >= 1, `expected 1-based column for ${JSON.stringify(src)}`)
  }
})

caseTest('lightweight workflow parser enforces MAX_PARSE_DEPTH across all recursive expression entries', { category: 'unit', reason: 'Every recursive expression grammar entry must fail with SOURCE_LIMIT before exhausting the JS call stack.' }, async () => {
  const depth = 300
  const deepObject = `${'{ a: '.repeat(depth)}1${' }'.repeat(depth)}`
  const deepTemplate = `${'`${'.repeat(depth)}1${'}`'.repeat(depth)}`
  const deepArrow = `${'a => '.repeat(depth)}1`
  const deepTernary = `${'true ? '.repeat(depth)}1${' : 1'.repeat(depth)}`
  for (const expr of [deepObject, deepTemplate, deepArrow, deepTernary]) {
    const res = parseSource(`export default defineWorkflow(${expr});`)
    assert.equal(res.definition, undefined)
    assert.equal(res.diagnostics[0]?.code, 'SOURCE_LIMIT', JSON.stringify(res.diagnostics))
    assert.equal(res.diagnostics[0]?.path, 'source')
  }
})

caseTest('collaboration-workflow packed bundles exclude typescript compiler runtime and pass bundled validation smoke', { category: 'unit', reason: 'Both client and service bundles must stay free of the TypeScript compiler runtime and validate workflow definitions after bundling.' }, async () => {
  const sharedDir = fileURLToPath(new URL('../../../domain/collaboration-workflow/src/shared/', import.meta.url))
  const sharedFiles = (await readdir(sharedDir)).filter(name => name.endsWith('.ts'))
  assert.ok(sharedFiles.length > 0)
  for (const name of sharedFiles) {
    const content = await readFile(join(sharedDir, name), 'utf8')
    assert.doesNotMatch(content, /(?:from\s+['"]typescript['"]|require\(\s*['"]typescript['"]\s*\))/, `${name} must not depend on typescript`)
  }

  const dir = await mkdtemp(join(tmpdir(), 'cw-bundle-smoke-'))
  try {
    const clientSmokeVersion = `${declaredVersions.components['collaboration-workflow']}-smoke`
    const serverSmokeVersion = `${declaredVersions.components['collaboration-workflow-server']}-smoke`
    const [clientArtifact, serverArtifact] = await Promise.all([
      packCollaborationWorkflow(clientSmokeVersion, join(dir, 'client.json')),
      packCollaborationWorkflowService(serverSmokeVersion, join(dir, 'server.json')),
    ])
    const businessJs = clientArtifact.files['business.js']
    const serverJs = serverArtifact.files['server.js']
    assert.ok(businessJs && serverJs, 'packed bundles must contain business.js and server.js')
    for (const [label, code] of [['business.js', businessJs], ['server.js', serverJs]] as const) {
      assert.ok(Buffer.byteLength(code, 'utf8') < 1024 * 1024, `${label} must stay below 1 MiB`)
      assert.doesNotMatch(code, /node_modules\/typescript\//, `${label} must not bundle node_modules/typescript`)
      assert.doesNotMatch(code, /\bcreateSourceFile\b/, `${label} must not contain TypeScript compiler createSourceFile`)
      assert.doesNotMatch(code, /(?:from\s+['"]typescript['"]|require\(\s*['"]typescript['"]\s*\))/, `${label} must not reference typescript`)
    }

    const businessPath = join(dir, 'business.mjs')
    const serverPath = join(dir, 'server.mjs')
    const samplePath = fileURLToPath(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url))
    await Promise.all([
      writeFile(businessPath, businessJs, 'utf8'),
      writeFile(serverPath, serverJs, 'utf8'),
    ])
    const smokeScript = [
      'import { readFile } from "node:fs/promises";',
      'import { pathToFileURL } from "node:url";',
      'const [businessPath, serverPath, samplePath] = process.argv.slice(1);',
      'const sampleSource = await readFile(samplePath, "utf8");',
      'const invalidSource = \'export default defineWorkflow({ x: "unterminated });\';',
      'const clientMod = await import(pathToFileURL(businessPath).href);',
      'let provided;',
      'clientMod.default({',
      '  observe: { run: async (_name, _attrs, fn) => fn({ result() {} }) },',
      '  provide(_name, svc) { provided = svc; },',
      '});',
      'const clientValid = await provided.call({ action: "definition.validate", source: sampleSource });',
      'const clientInvalid = await provided.call({ action: "definition.validate", source: invalidSource });',
      'const serverMod = await import(pathToFileURL(serverPath).href);',
      'const serverValid = await serverMod.dispatch(undefined, { action: "definition.validate", source: sampleSource }, "smoke-subject", undefined);',
      'const serverInvalid = await serverMod.dispatch(undefined, { action: "definition.validate", source: invalidSource }, "smoke-subject", undefined);',
      'process.stdout.write(JSON.stringify({',
      '  clientVersion: clientMod.version,',
      '  clientValid: clientValid.valid,',
      '  clientNodes: clientValid.manifest?.nodes.length ?? 0,',
      '  clientInvalidCode: clientInvalid.diagnostics?.[0]?.code ?? null,',
      '  serverVersion: serverMod.version,',
      '  serverValid: serverValid.valid,',
      '  serverNodes: serverValid.manifest?.nodes.length ?? 0,',
      '  serverInvalidCode: serverInvalid.diagnostics?.[0]?.code ?? null,',
      '}));',
    ].join('\n')
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', smokeScript, businessPath, serverPath, samplePath])
    const smoke = JSON.parse(stdout) as {
      clientVersion: string
      clientValid: boolean
      clientNodes: number
      clientInvalidCode: string | null
      serverVersion: string
      serverValid: boolean
      serverNodes: number
      serverInvalidCode: string | null
    }
    assert.deepEqual(smoke, {
      clientVersion: clientSmokeVersion,
      clientValid: true,
      clientNodes: 4,
      clientInvalidCode: 'SOURCE_SYNTAX',
      serverVersion: serverSmokeVersion,
      serverValid: true,
      serverNodes: 4,
      serverInvalidCode: 'SOURCE_SYNTAX',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
