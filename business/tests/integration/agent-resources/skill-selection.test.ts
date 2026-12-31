// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import fs, { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { checkedSkillSourceManifest, inspectSkillSource, serializeSkillSourceManifest, type SkillSourceInput, withinSkillDirectory } from '@icode-teams/plugin-sdk/node/skill-source'
import { describeSkillSelection, initialSkillSelection, skillChoiceReason, skillSelectionTree, toggleSkillDirectory, type SkillSelectionModel } from '../../../domain/agent-resources/src/client/skill-selection-model.js'
import { prepareSkillSelection, type SkillSelectionContext } from '../../../domain/agent-resources/src/client/skill-selection.js'
import { publishPreviewChunkBytes } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'

const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'
const main = '---\nname: review\ndescription: 检查\n---\n[说明](refs/说明.md) [附件](doc.txt) [缺失](missing.md)'
const publish = { kind: 'publish' as const, target: 'target-A', previous: null }
const choice = (path: string) => ({ path, external: false, broken: false, bytes: 1 })
const context = (): SkillSelectionContext => ({ purpose: { kind: 'copy' }, expiresAt: Date.now() + 60_000, assertCurrent: async () => {} })

async function fixture(run: (base: string, input: SkillSourceInput) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'skill-selection-')))
  try {
    const entryRoot = join(base, 'review')
    await mkdir(entryRoot)
    await writeFile(join(entryRoot, 'SKILL.md'), main)
    await writeFile(join(entryRoot, 'doc.txt'), '本机')
    await run(base, { entryRoot, origin: { kind: 'custom' }, assertAllowed: async item => {
      if (!withinSkillDirectory(base, item.realPath)) throw new Error('归属待核对')
    } })
  } finally { await rm(base, { recursive: true, force: true }) }
}

caseTest('来源清单保留可选来源字段缺省时的摘要', {
  category: 'unit', reason: '项目和工具未提供可选信息时，清单落盘再读不能误报来源变化。',
}, async () => {
  await fixture(async (_, input) => {
    for (const origin of [{ kind: 'project', projectName: undefined }, { kind: 'agent', label: 'demo', instanceId: undefined }] as const) {
      const { snapshot, contentDigest } = await inspectSkillSource({ ...input, origin })
      const stored = JSON.parse(serializeSkillSourceManifest('source', snapshot))
      const restored = checkedSkillSourceManifest(stored, 'source', snapshot.realRoot, contentDigest)
      assert.deepEqual(restored.origin, JSON.parse(JSON.stringify(origin)))
    }
  })
})

caseTest('首发、另存和同目标发新版分别预选，排除过的与新增的普通附件不自动选入新版', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, () => {
  const ordinary = ['SKILL.md', 'docs/contest.py', 'latest.json', 'examples/example.json', '.gitignore', '.env.example', 'demo/demo.lua', 'assets/图.png']
  const local = ['test/demo.js','tests/x','__tests__/a','review.test.ts','review.spec.js','test_review.py','review_test.go','data/a.json','app/logs/run','app.log','.env','.env.local','config.local.json']
  const choices = [...ordinary, ...local].map(choice)
  choices.push({ ...choice('refs/说明.md'), external: true }, { ...choice('bad'), broken: true })
  const model: SkillSelectionModel = { choices, purpose: publish, limits: [], references: ['refs/说明.md', 'bad', 'missing'] }
  assert.deepEqual(initialSkillSelection(model), ordinary)
  assert.deepEqual(initialSkillSelection({ ...model, purpose: { kind: 'copy' } }), [...ordinary, ...local])
  const previous = ['SKILL.md', 'review.test.ts', 'refs/说明.md','bad','deleted'].map(path => ({ path, sha256: '0'.repeat(64) }))
  const update = { ...model, purpose: { ...publish, previous: { version: '1.0', files: previous } } }
  const selected = initialSkillSelection(update)
  assert.deepEqual(selected, ['SKILL.md','review.test.ts'])
  assert.equal(skillChoiceReason(choices[1], update.purpose), 'not-in-previous')
  const summary = describeSkillSelection(update, selected)
  assert.deepEqual(summary.removed, ['refs/说明.md','bad','deleted'])
  assert.deepEqual(summary.references.map(item => [item.path, item.available, item.broken]), [['refs/说明.md',true,false],['bad',true,true],['missing',false,false]])
  assert.equal(summary.directories.find(item => !item.path)?.indeterminate, true)
  const tree = skillSelectionTree(update, selected)
  const refs = tree.find(row => row.path === 'refs')
  assert.ok(refs?.kind === 'directory' && !refs.canSelectAll && !refs.children[0].checked)
  const primary = tree.find(row => row.path === 'SKILL.md')
  assert.ok(primary?.kind === 'file' && primary.checked && primary.reason === 'required')
  assert.deepEqual(toggleSkillDirectory(update, ['SKILL.md'], '', true), [...ordinary, ...local])
  assert.deepEqual(toggleSkillDirectory(update, selected, '', false), ['SKILL.md'])
  for (const invalid of [[], ['SKILL.md','SKILL.md'], ['SKILL.md','../x']]) assert.throws(() => describeSkillSelection(model, invalid), /清单/)
})

caseTest('列举外部目录不打开正文，预览仅按需取分块，选入同一目标的两条路径分别输出普通文件', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async t => {
  await fixture(async (base, input) => {
    const docs = join(base, 'docs'), external = join(docs, '说明.md')
    await mkdir(docs)
    const content = 'a'.repeat(publishPreviewChunkBytes) + '结尾'
    await writeFile(external, content)
    for (const name of ['refs','other']) await symlink(docs, join(input.entryRoot, name), directoryLink)
    const opened: string[] = []
    const original = fs.open
    t.mock.method(fs, 'open', async (...args: Parameters<typeof original>) => {
      opened.push(String(args[0]))
      return original(...args)
    })
    syncBuiltinESMExports()
    try {
      const source = await inspectSkillSource(input)
      const session = await prepareSkillSelection(input, source, context())
      assert.deepEqual(session.initial, ['SKILL.md','doc.txt'])
      assert.equal(opened.includes(external), false)
      const summary = describeSkillSelection(session.model, session.initial)
      assert.deepEqual(summary.references.map(item => item.path).sort(), ['missing.md', 'refs/说明.md'])
      await assert.rejects(session.preview('../docs/说明.md', 0), /候选清单/)
      const last = await session.preview('refs/说明.md', publishPreviewChunkBytes)
      assert.equal(Buffer.from(last.content, 'base64').toString(), '结尾')
      assert.equal(opened.filter(path => path === external).length, 1)
      await assert.rejects(session.preview('refs/说明.md', last.totalBytes + 1), /超出范围/)
      const paths = ['SKILL.md', 'refs/说明.md', 'other/说明.md']
      const review = await session.review(paths)
      assert.equal(review.count, 3)
      assert.equal(review.bytes, Buffer.byteLength(main) + Buffer.byteLength(content) * 2)
      assert.deepEqual(review.references.map(item => item.path).sort(), ['doc.txt', 'missing.md'])
      await assert.rejects(session.capture(session.initial, review.key), /已变化/)
      const capture = await session.capture(paths, review.key)
      assert.ok(capture.kind === 'copy')
      const files = capture.files
      assert.deepEqual(files.map(file => file.path), ['SKILL.md', 'other/说明.md', 'refs/说明.md'])
      assert.equal(JSON.stringify(files).includes('realPath'), false)
      assert.ok(Buffer.isBuffer(files[1].bytes))
      assert.equal(files[1].bytes.toString(), content)
      assert.equal(files[1].sha256, files[2].sha256)
      await session.review(session.initial)
      await assert.rejects(session.capture(paths, review.key), /先核对/)
    } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  })
})

caseTest('已选外部文本在另存时要求明确确认，发布时阻断，未选时不进入最终文件', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (base, input) => {
    const docs = join(base, 'docs')
    await mkdir(docs)
    await writeFile(join(docs,'说明.md'), 'sk-proj-' + 'z'.repeat(24))
    await symlink(docs, join(input.entryRoot,'refs'), directoryLink)
    const checked = await inspectSkillSource(input)
    const copy = await prepareSkillSelection(input, checked, context())
    const paths = [...copy.initial, 'refs/说明.md']
    const review = await copy.review(paths)
    assert.deepEqual(review.risks.map(item => item.path), ['refs/说明.md'])
    await assert.rejects(copy.capture(paths, review.key), /疑似敏感凭据/)
    assert.equal((await copy.capture(paths, review.key, true)).files.length, 3)
    const release = await prepareSkillSelection(input, checked, { ...context(), purpose: publish })
    const risk = await release.review(paths)
    await assert.rejects(release.capture(paths, risk.key, true), /禁止发布/)
    const clean = await release.review(release.initial)
    const published = await release.capture(release.initial, clean.key)
    assert.ok(published.kind === 'publish')
    assert.equal(published.files.length, 2)
    assert.equal(Buffer.from(published.files[0].content, 'base64').toString(), main)
  })
})

caseTest('内部链接默认选入，外部附件同内容改指、文件变化或归属失效均停止提交', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (base, input) => {
    const link = join(input.entryRoot, 'refs')
    const local = join(input.entryRoot, 'local')
    await mkdir(local)
    await writeFile(join(local, 'doc.md'), 'hi')
    await symlink(local, join(input.entryRoot, 'alias'), directoryLink)
    for (const name of ['one','two']) {
      await mkdir(join(base, name))
      await writeFile(join(base, name, 'file'), '一样')
    }
    await symlink(join(base,'one'), link, directoryLink)
    const session = await prepareSkillSelection(input, await inspectSkillSource(input), context())
    assert.deepEqual(session.initial, ['SKILL.md','alias/doc.md','doc.txt','local/doc.md'])
    const paths = [...session.initial,'refs/file']
    const first = await session.review(paths)
    await unlink(link)
    await symlink(join(base, 'two'), link, directoryLink)
    await assert.rejects(session.capture(paths, first.key), /变化/)
    const next = await prepareSkillSelection(input, await inspectSkillSource(input), context())
    const second = await next.review(paths)
    await writeFile(join(base, 'two', 'file'), '变更')
    await assert.rejects(next.capture(paths, second.key), /变化/)
    input.assertAllowed = async () => { throw new Error('归属失效') }
    await assert.rejects(next.preview('doc.txt', 0), /归属失效/)
  })
})

caseTest('断链附件保留选中状态，重试恢复目录后仍需逐个勾选，改指不能沿用旧确认', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (base, input) => {
    const docs = join(base, 'external'), link = join(input.entryRoot, 'refs')
    await symlink(docs, link, directoryLink)
    const session = await prepareSkillSelection(input, await inspectSkillSource(input), context())
    const selected = [...session.initial, 'refs']
    await assert.rejects(session.retry('refs', selected), /无法读取/)
    await assert.rejects(session.review(selected), /取消勾选/)
    assert.deepEqual(describeSkillSelection(session.model, selected).blocked, ['refs'])
    await session.review(session.initial)
    await mkdir(docs)
    await writeFile(join(docs, '说明.md'), '说明')
    const recovered = await session.retry('refs', selected)
    assert.deepEqual(recovered.selected, session.initial)
    assert.ok(session.model.choices.some(item => item.path === 'refs/说明.md' && item.external))
    await unlink(link)
    await symlink(join(base, 'absent'), link, directoryLink)
    const another = await prepareSkillSelection(input, await inspectSkillSource(input), context())
    await unlink(link)
    await symlink(docs, link, directoryLink)
    await assert.rejects(another.retry('refs', selected), /改指/)
  })
})

caseTest('修复断链后若其他已选附件仍失效，原选择保持可重试', {
  category: 'unit', reason: '两个独立断链仅修复其一，整次核对失败时不提前提交新清单。'
}, async () => {
  await fixture(async (base, input) => {
    for (const path of ['one', 'two']) await symlink(join(base, path), join(input.entryRoot, path), directoryLink)
    const session = await prepareSkillSelection(input, await inspectSkillSource(input), context())
    const original = session.model
    await mkdir(join(base, 'one'))
    await writeFile(join(base, 'one', 'file'), 'ready')
    await assert.rejects(session.retry('one', [...session.initial, 'one', 'two']), /取消勾选/)
    assert.deepEqual(session.model, original)
    const retry = await session.retry('one', [...session.initial, 'one'])
    assert.deepEqual(retry.selected, session.initial)
    assert.ok(session.model.choices.some(item => item.path === 'one/file'))
  })
})

caseTest('列举预算明确报告未列全的分支，不全选、不允许嵌套链接扩展到无关目录', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (base, input) => {
    const docs = join(base, 'docs')
    await mkdir(join(docs, 'nested'), { recursive: true })
    await writeFile(join(docs, 'file'), 'a')
    await writeFile(join(docs, 'nested', 'deep'), 'b')
    await symlink(docs, join(input.entryRoot, 'refs'), directoryLink)
    const source = await inspectSkillSource(input)
    for (const budget of [{ depth: 1, entries: 8 }, { depth: 8, entries: 1 }]) {
      const session = await prepareSkillSelection(input, source, { ...context(), budget })
      assert.ok(session.model.limits.length)
      assert.throws(() => toggleSkillDirectory(session.model, session.initial, '', true), /不能全选/)
      const review = await session.review(session.initial)
      assert.equal((await session.capture(session.initial, review.key)).files.length, 2)
    }
    const next = join(docs,'next')
    const unrelated = join(base, 'unrelated')
    await mkdir(unrelated)
    await writeFile(join(unrelated, 'secret'), 'private')
    await mkdir(join(docs, '.git'))
    await writeFile(join(docs, '.git', 'config'), 'private')
    await symlink(unrelated, next, directoryLink)
    const partial = await prepareSkillSelection(input, source, context())
    assert.deepEqual(partial.model.limits.map(row => row.reason).sort(), ['outside', 'unsupported-path'])
    assert.ok(!partial.model.choices.some(item => item.path.includes('secret') || item.path.includes('.git')))
    const permitted = [...partial.initial, 'refs/file']
    const allowed = await partial.review(permitted)
    assert.equal((await partial.capture(permitted, allowed.key)).files.length, 3)
    await unlink(next)
    await symlink(input.entryRoot, next, directoryLink)
    await assert.rejects(prepareSkillSelection(input, source, context()), /超出|循环/)
    await unlink(next)
    await symlink(docs, next, directoryLink)
    await assert.rejects(prepareSkillSelection(input, source, context()), /循环/)
  })
})

caseTest('操作过期、取消、身份切换和无效的上一版对照不会沿用预选或确认', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (_, input) => {
    const source = await inspectSkillSource(input)
    const controller = new AbortController()
    const state = context()
    let valid = true
    state.assertCurrent = async () => { if (!valid) throw new Error('身份已切换') }
    const session = await prepareSkillSelection({ ...input, signal: controller.signal }, source, state)
    await assert.rejects(prepareSkillSelection(input, source, { ...state, purpose: { ...publish, previous: { version: '1', files: [] } } }), /对照无效/)
    await assert.rejects(prepareSkillSelection(input, source, { ...state, expiresAt: 0 }), /过期/)
    valid = false
    await assert.rejects(session.review(session.initial), /身份已切换/)
    valid = true
    controller.abort()
    await assert.rejects(session.preview('SKILL.md', 0), /abort/i)
  })
})

caseTest('较晚返回的旧选择不能覆盖当前核对，同样路径重新选择也不沿用旧确认', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (_, input) => {
    const state = context()
    const session = await prepareSkillSelection(input, await inspectSkillSource(input), state)
    const original = await session.review(session.initial)
    let resume!: () => void
    const delay = new Promise<void>(resolve => { resume = resolve })
    let first = true
    state.assertCurrent = async () => {
      if (first) {
        first = false
        await delay
      }
    }
    const pending = session.review(['SKILL.md'])
    const current = await session.review(session.initial)
    resume()
    await assert.rejects(pending, /选择已变化/)
    await assert.rejects(session.capture(session.initial, original.key), /先核对/)
    assert.equal((await session.capture(session.initial, current.key)).files.length, 2)
  })
})

caseTest('外部列举与输出分别受限，超出 500 项时明确报告，未选的内容不写出', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (base, input) => {
    const external = join(base, 'external')
    await mkdir(external)
    for (let i = 0; i < 501; i += 25) {
      await Promise.all(Array.from({ length: Math.min(25, 501 - i) }, (_, n) => writeFile(join(external, 'doc-' + (i + n)), 'a')))
    }
    await symlink(external, join(input.entryRoot, 'refs'), directoryLink)
    const source = await inspectSkillSource(input)
    const session = await prepareSkillSelection(input, source, context())
    assert.deepEqual(session.model.limits, [{ path: 'refs', reason: 'entries', limit: 500 }])
    assert.equal(session.model.choices.length, 502)
    const externalPaths = session.model.choices.filter(item => item.external).map(item => item.path)
    await assert.rejects(session.review([...session.initial, ...externalPaths.slice(0, 127)]), /128/)
    const paths = [...session.initial, externalPaths[0]]
    const review = await session.review(paths)
    assert.equal((await session.capture(paths, review.key)).files.length, 3)
  })
})

caseTest('最终复核期间外部目录的嵌套链接改指同内容文件不能沿旧父目录提交', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (base, input) => {
    const external = join(base, 'external'), alias = join(external, 'sub')
    for (const folder of ['one', 'two']) {
      await mkdir(join(external, folder), { recursive: true })
      await writeFile(join(external, folder, 'doc'), '相同内容')
    }
    await symlink(join(external, 'one'), alias, directoryLink)
    await symlink(external, join(input.entryRoot, 'refs'), directoryLink)
    const session = await prepareSkillSelection(input, await inspectSkillSource(input), context())
    const paths = [...session.initial, 'refs/sub/doc']
    const reviewed = await session.review(paths)
    const allowed = input.assertAllowed
    let checkedLeaf = false, changed = false
    input.assertAllowed = async item => {
      await allowed(item)
      if (item.path === 'refs/sub/doc') checkedLeaf = true
      if (checkedLeaf && !changed && item.path === 'SKILL.md') {
        await unlink(alias)
        await symlink(join(external, 'two'), alias, directoryLink)
        changed = true
      }
    }
    await assert.rejects(session.capture(paths, reviewed.key), /变化/)
    assert.ok(changed)
  })
})

caseTest('身份核实等待中被取消或过期时不能返回预览', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (_, input) => {
    const source = await inspectSkillSource(input)
    for (const expire of [true, false]) {
      const controller = new AbortController(), state = context()
      const session = await prepareSkillSelection({ ...input, signal: controller.signal }, source, state)
      let calls = 0
      state.assertCurrent = async () => {
        if (++calls !== 2) return
        if (expire) state.expiresAt = 0
        else controller.abort()
      }
      await assert.rejects(session.preview('SKILL.md', 0), expire ? /过期/ : /abort/i)
    }
  })
})

caseTest('内部别名不会使首发默认选入本机数据，主动另存仍保留两条路径', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (_, input) => {
    const data = join(input.entryRoot, 'data')
    await mkdir(data)
    await writeFile(join(data, 'part.json'), '{}')
    await symlink(data, join(input.entryRoot, 'docs'), directoryLink)
    const source = await inspectSkillSource(input)
    const release = await prepareSkillSelection(input, source, { ...context(), purpose: publish })
    assert.deepEqual(release.initial, ['SKILL.md', 'doc.txt'])
    const copy = await prepareSkillSelection(input, source, context())
    assert.deepEqual(copy.initial, ['SKILL.md', 'data/part.json', 'doc.txt', 'docs/part.json'])
  })
})

caseTest('上版正文不进入文件树，主文件解码后识别的凭据同样禁止发布', { category: 'unit', reason: '用临时目录验证文件选择、读取和复核，独立于发布和卡片存储' }, async () => {
  await fixture(async (_, input) => {
    const secret = 'sk-proj-' + 'z'.repeat(24)
    await writeFile(join(input.entryRoot, 'SKILL.md'), main + '\n[说明](%73' + secret.slice(1) + ')')
    const previous = { version: 'v1', files: [{ path: 'SKILL.md', sha256: '0'.repeat(64), content: 'old-private-content' }] }
    const session = await prepareSkillSelection(input, await inspectSkillSource(input), { ...context(), purpose: { ...publish, previous } })
    const review = await session.review(session.initial)
    assert.equal(JSON.stringify(session.model).includes('old-private-content'), false)
    assert.equal(JSON.stringify(review).includes(secret), false)
    assert.equal(review.risks.length, 1)
    await assert.rejects(session.capture(session.initial, review.key, true), /禁止发布/)
  })
})
