// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { parseInline, parseMarkdown } from '../../../domain/workflow-designer/src/client/ui/ui-markdown.js'

caseTest('parseMarkdown splits headings, paragraphs, lists (with nesting), quotes, fenced code and rules', { category: 'unit', reason: 'The block splitter is the whole contract of the view: the detail pane must reproduce heading/paragraph/list/quote/code/rule boundaries exactly, including one level of indented list children, or the rendered text drifts from what the user wrote.' }, () => {
  const source = [
    '# 标题一',
    '',
    '第一段',
    '第二行',
    '',
    '- 甲',
    '- 乙',
    '  - 乙一',
    '  - 乙二',
    '',
    '> 引用一',
    '> 引用二',
    '',
    '```js',
    'const a = 1',
    '```',
    '',
    '---',
  ].join('\n')

  assert.deepEqual(parseMarkdown(source), [
    { kind: 'heading', level: 1, text: '标题一' },
    { kind: 'paragraph', lines: ['第一段', '第二行'] },
    { kind: 'list', ordered: false, items: ['甲', '乙', '  乙一', '  乙二'] },
    { kind: 'quote', lines: ['引用一', '引用二'] },
    { kind: 'code', language: 'js', text: 'const a = 1' },
    { kind: 'rule' },
  ])

  assert.deepEqual(parseMarkdown('### 三级'), [{ kind: 'heading', level: 3, text: '三级' }])
  assert.deepEqual(parseMarkdown('***'), [{ kind: 'rule' }])
  assert.deepEqual(parseMarkdown('___'), [{ kind: 'rule' }])
  assert.deepEqual(parseMarkdown('#没有空格'), [{ kind: 'paragraph', lines: ['#没有空格'] }])
})

caseTest('parseMarkdown keeps an ordered list ordered and folds a plain continuation line into the same item', { category: 'unit', reason: 'Ordered and unordered lists render to different elements, and a wrapped line between items must belong to the previous item instead of becoming a stray paragraph, otherwise pasted notes lose their structure.' }, () => {
  const source = ['1. 第一步', '2. 第二步', '继续说明', '3. 第三步'].join('\n')
  assert.deepEqual(parseMarkdown(source), [
    { kind: 'list', ordered: true, items: ['第一步', '第二步\n继续说明', '第三步'] },
  ])
})

caseTest('parseMarkdown does not swallow the rest of the document when a fence is never closed', { category: 'unit', reason: 'A truncated paste can end mid-fence; the reader must consume to the end without throwing and without eating the text that follows a properly closed fence, or the whole detail view would break on one stray backtick.' }, () => {
  assert.deepEqual(parseMarkdown(['```', 'a', 'b'].join('\n')), [
    { kind: 'code', text: 'a\nb' },
  ])
  assert.deepEqual(parseMarkdown(['```js', 'x', '```', 'after'].join('\n')), [
    { kind: 'code', language: 'js', text: 'x' },
    { kind: 'paragraph', lines: ['after'] },
  ])
})

caseTest('parseMarkdown returns no blocks for empty or whitespace-only text', { category: 'unit', reason: 'An empty description must render nothing rather than a phantom empty block, so the caller can render an absent note as an absent note.' }, () => {
  assert.deepEqual(parseMarkdown(''), [])
  assert.deepEqual(parseMarkdown('   '), [])
  assert.deepEqual(parseMarkdown('\n\n  \n'), [])
})

caseTest('parseInline structures code, strong, emphasis, deletion and links', { category: 'unit', reason: 'Inline formatting is security-relevant and is what makes a description readable; the pure tokenizer must tag each construct correctly, including `**` winning over `*` and nested inline inside strong.' }, () => {
  assert.deepEqual(parseInline('a `code` b'), [
    { kind: 'text', text: 'a ' },
    { kind: 'code', text: 'code' },
    { kind: 'text', text: ' b' },
  ])
  assert.deepEqual(parseInline('**粗**'), [{ kind: 'strong', children: [{ kind: 'text', text: '粗' }] }])
  assert.deepEqual(parseInline('*斜*'), [{ kind: 'em', children: [{ kind: 'text', text: '斜' }] }])
  assert.deepEqual(parseInline('~~删除~~'), [{ kind: 'del', children: [{ kind: 'text', text: '删除' }] }])
  assert.deepEqual(parseInline('[站](https://example.com/a)'), [{ kind: 'link', text: '站', href: 'https://example.com/a' }])
  assert.deepEqual(parseInline('**a `b`**'), [
    { kind: 'strong', children: [{ kind: 'text', text: 'a ' }, { kind: 'code', text: 'b' }] },
  ])
})

caseTest('parseInline only emits a link for http(s) URLs and downgrades every other scheme to plain text', { category: 'unit', reason: 'A `javascript:`/`data:` or relative target must never become an anchor with an href; the tokenizer itself proves safety by never producing a link node for an untrusted scheme.' }, () => {
  assert.deepEqual(parseInline('[x](javascript:alert(1))'), [{ kind: 'text', text: '[x](javascript:alert(1))' }])
  assert.deepEqual(parseInline('[x](data:text/html,<b>x</b>)'), [{ kind: 'text', text: '[x](data:text/html,<b>x</b>)' }])
  assert.deepEqual(parseInline('[x](./relative)'), [{ kind: 'text', text: '[x](./relative)' }])
  assert.deepEqual(parseInline('[x]()'), [{ kind: 'text', text: '[x]()' }])
  assert.deepEqual(parseInline('[x](http://example.com)'), [{ kind: 'link', text: 'x', href: 'http://example.com' }])
  assert.ok(parseInline('[x](HTTP://Example.com)').every(token => token.kind === 'link'), '大小写不敏感地放行 http(s)')
})
