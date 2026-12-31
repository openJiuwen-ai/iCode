// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo } from 'react'
import { Tree } from 'antd'
import type { FileSetPreviewRequest } from '../contracts/ui.js'

type Entry = FileSetPreviewRequest['files'][number]
interface Node {
  key: string
  title: string
  isLeaf: boolean
  children?: Node[]
  entry?: Entry
}

function fileNodes(files: readonly Entry[]) {
  const roots: Node[] = []
  const folders = new Map<string, Node[]>()
  for (const entry of files) {
    const parts = entry.path.split('/')
    let parent = roots
    let key = ''
    for (const title of parts.slice(0, -1)) {
      key += title + '/'
      let children = folders.get(key)
      if (!children) {
        children = []
        folders.set(key, children)
        parent.push({ key, title, isLeaf: false, children })
      }
      parent = children
    }
    parent.push({ key: entry.path, title: parts[parts.length - 1], isLeaf: true, entry })
  }
  return roots
}

export function FileTree({ files, selected, onSelect }: {
  files: readonly Entry[]; selected: string; onSelect(entry: Entry): void
}) {
  const nodes = useMemo(() => fileNodes(files), [files])
  return <Tree.DirectoryTree<Node> aria-label="文件" defaultExpandAll treeData={nodes} selectedKeys={[selected]}
    onSelect={(_, { node }) => { if (node.entry) onSelect(node.entry) }} />
}
