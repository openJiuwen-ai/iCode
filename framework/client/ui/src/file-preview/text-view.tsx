// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy } from '../contracts/context-menu.js'
import { useMemo, useState } from 'react'
import { Button, Input, Space } from 'antd'
import hljs from 'highlight.js/lib/common'
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { type ReactNode } from 'react'

function tokens(node: Tree.ChildNode, key: number): ReactNode {
  if ('value' in node) return node.value
  if (!('tagName' in node) || node.tagName !== 'span') throw new Error('无效的代码高亮标记')
  const type = node.attrs.find(a => a.name === 'class')?.value
  const color = type?.includes('comment') ? 'var(--ui-color-muted)' : type?.includes('string') ? 'var(--ui-color-success)' : 'var(--ui-color-primary)'
  return <span key={key} style={{ color }}>{node.childNodes.map(tokens)}</span>
}
function lineContent(line: string, language?: string) {
  if (!language || !hljs.getLanguage(language) || line.length > 2000) return line
  return parseFragment(hljs.highlight(line, { language }).value).childNodes.map(tokens)
}

export function TextView({ text, language }: { text: string; language?: string }) {
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [wrap, setWrap] = useState(true)
  const lines = useMemo(() => text.split(/\r?\n/), [text])
  const matches = useMemo(() => {
    const query = search.toLowerCase()
    return query ? lines.flatMap((line, i) => line.toLowerCase().includes(query) ? [i] : []) : undefined
  }, [lines, search])
  const count = matches?.length ?? lines.length
  const size = 250
  const pages = Math.ceil(count / size)
  return <>
    <Space wrap>
      <Input.Search aria-label="查找行" placeholder="查找行" allowClear onSearch={value => { setSearch(value); setPage(0) }} />
      <Button onClick={() => setWrap(!wrap)}>{wrap ? '取消换行' : '自动换行'}</Button>
      <Button disabled={!page} onClick={() => setPage(page - 1)}>上一页</Button>
      {pages ? (page + 1) + ' / ' + pages : '未匹配'}
      <Button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</Button>
    </Space>
    <pre key={page + search} ref={textCopy([
      { label: '复制全文', copy: text },
      ...(matches?.length ? [{ label: '复制匹配行', copy: () => matches.map(i => lines[i]).join('\n') }] : []),
    ], { block: true })} style={{ flex: 1, overflow: 'auto', margin: 0, fontFamily: 'var(--ui-font-family-mono)', lineHeight: 1.65, whiteSpace: wrap ? 'pre-wrap' : 'pre', overflowWrap: 'anywhere' }}>
      {Array.from({ length: Math.min(size, count - page * size) }, (_, offset) => {
        const i = matches?.[page * size + offset] ?? page * size + offset
        return <div key={i}><span style={{ userSelect: 'none', color: 'var(--ui-color-muted)', marginRight: 16 }}>{i + 1}</span>{lineContent(lines[i], language)}</div>
      })}
    </pre>
  </>
}
