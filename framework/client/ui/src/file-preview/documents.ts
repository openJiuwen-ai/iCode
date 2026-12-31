// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import parseCSS from 'css-tree/parser'
import generate from 'css-tree/generator'
import walk from 'css-tree/walker'
import { embeddedImageValidator } from '../components/document-images.js'

const elements = new Set(('html head body style main article section header footer aside nav div span details summary p a strong em b i u s del ins sub sup small mark abbr kbd samp var cite time figure figcaption blockquote hr br h1 h2 h3 h4 h5 h6 table caption thead tbody tfoot tr th td col colgroup ul ol li dl dt dd pre code img svg g circle ellipse rect path line polygon polyline text tspan').split(' '))
const attrs = new Set(('class id alt title dir lang colspan rowspan width height start open viewBox x y x1 x2 y1 y2 cx cy r rx ry d points transform text-anchor stroke-width opacity').split(' '))
const functions = new Set('rgb rgba hsl hsla calc clamp min max repeat minmax linear-gradient radial-gradient translate translateX translateY scale rotate'.split(' '))
const staticStyle = 'body{font:16px/1.75 system-ui,sans-serif;margin:24px;overflow-wrap:anywhere}pre,table{overflow:auto}pre{white-space:pre-wrap}table{border-collapse:collapse}th,td{padding:6px 12px;border:1px solid currentColor}img,svg{max-width:100%}blockquote{border-left:3px solid;padding-left:1em}code{font-size:.92em}'

function safeStyle(source: string, inline: boolean, limit: { nodes: number; restricted: boolean }) {
  const tree = parseCSS(source, { context: inline ? 'declarationList' : 'stylesheet' })
  walk(tree,
    function (node, entry, list) {
      if (++limit.nodes > 50_000) throw new Error('样式过于复杂')
      if (node.type === 'Atrule' || node.type === 'Raw') {
        if (node.type === 'Atrule' && ['import', 'font-face'].includes(node.name.toLowerCase())) limit.restricted = true
        if (list && entry) list.remove(entry)
        return this.skip
      }
      if (node.type !== 'Declaration') return
      let reject = node.property.startsWith('--')
      walk(node.value, value => {
        if (++limit.nodes > 50_000) throw new Error('样式过于复杂')
        if (value.type === 'Url') limit.restricted = true
        if (value.type === 'Url' || value.type === 'Raw' || value.type === 'Function' && !functions.has(value.name)) reject = true
      })
      if (reject) list.remove(entry)
      return this.skip
    }
  )
  return generate(tree).replaceAll('<', '\\3c ')
}

export function documentHeader(active: boolean) {
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; connect-src 'none'; media-src 'none'; style-src 'unsafe-inline'; img-src data:; " +
    (active ? "script-src 'unsafe-inline'; font-src data:" : "script-src 'none'; font-src 'none'")
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '"><meta name="referrer" content="no-referrer">'
}

const textOf = (node: Tree.ChildNode): string =>
  'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(textOf).join('') : ''

export function readingDocument(text: string) {
  const styles = { nodes: 0, restricted: false }
  const allowImage = embeddedImageValidator()
  const tree = parse(text)
  let nodes = 0, visible = false, restricted = false
  const anchors: { id: string; title: string }[] = []
  const clean = (parent: Tree.ParentNode, depth: number) => {
    if (depth > 100) throw new Error('文档嵌套过深')
    parent.childNodes = parent.childNodes.filter(node => {
      if (++nodes > 50_000) throw new Error('文档节点过多')
      if (node.nodeName === '#text' && 'value' in node) {
        if (node.value.trim()) visible = true
        return true
      }
      if (!('tagName' in node)) return false
      if (node.attrs.length > 128) throw new Error('文档元素属性过多')
      const tag = node.tagName
      if (!elements.has(tag)) {
        if (['iframe', 'link', 'embed', 'object'].includes(tag) || tag === 'script' && node.attrs.some(a => a.name === 'src')) restricted = true
        return false
      }
      if (tag === 'style') {
        const first = node.childNodes[0]
        if (!first || !('value' in first)) return false
        first.value = safeStyle(first.value, false, styles)
        node.childNodes = [first]
        node.attrs = []
        return true
      }
      node.attrs = node.attrs.filter(attr => {
        if (attr.namespace) return false
        if (attr.name === 'style') {
          attr.value = safeStyle(attr.value, true, styles)
          return true
        }
        if (attr.name === 'stroke' || attr.name === 'fill') return /^[a-zA-Z0-9# .,%()-]+$/.test(attr.value) && !/url/i.test(attr.value)
        if (tag === 'img' && attr.name === 'src') {
          if (!allowImage(attr.value)) { restricted = true; return false }
          visible = true
          return true
        }
        return attrs.has(attr.name)
      })
      clean(node, depth + 1)
      if (tag === 'svg') visible = true
      if (/^h[1-4]$/.test(tag) && anchors.length < 100) {
        const title = node.childNodes.map(textOf).join('').trim().slice(0, 80)
        if (title) {
          const id = 'section-' + anchors.length
          node.attrs = node.attrs.filter(attr => attr.name !== 'id')
          node.attrs.push({ name: 'id', value: id })
          anchors.push({ title, id })
        }
      }
      return true
    })
  }
  clean(tree, 0)
  const body = serialize(tree)
  if (serialize(parse(body)) !== body) throw new Error('文档结构不稳定，无法安全排版')
  const header = documentHeader(false) + '<style>' + staticStyle + '</style>'
  return { html: header + body, visible, restricted: restricted || styles.restricted, anchors }
}
