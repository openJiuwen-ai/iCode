// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = join(import.meta.dirname, '..', '..')
const scanRoots = process.argv.slice(2).length ? process.argv.slice(2) : [
  'business/domain', 'business/foundation', 'packages/plugin-sdk/src/ui',
  'packages/internal-data-tools/src', 'packages/internal-session-ui/src', 'packages/internal-collab-ui/src', 'packages/internal-agent-domain/src', 'packages/internal-agent-adapter-ui/src',
  'framework/client',
  'observability/diagnostics/ui', 'observability/telemetry/src',
  'console/src/ui/shell', 'console/src/ui/data', 'console/src/ui/pages',
  'console/src/ui/app.tsx', 'console/src/ui/production-clients-page.tsx', 'console/src/ui/production-server-page.tsx', 'console/src/ui/production-business-page.tsx', 'console/src/ui/production-dependencies-page.tsx', 'console/src/ui/production-versions-page.tsx', 'console/src/ui/app.css',
  'console/src/ui-assets.ts', 'console/src/ui-dev-assets.ts',
]
const allowed = new Set(['framework/client/ui/src/contracts/theme-palettes.ts'])
const hexPattern = /(?<![\w])(?<!\bPR )(?<!\bpr )#[0-9a-fA-F]{3,8}\b/g

const excludedDirectories = new Set(['node_modules', 'coverage', 'dist'])
function* walk(target) {
  if (statSync(target).isFile()) { yield target; return }
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const path = join(target, entry.name)
    if (entry.isDirectory()) {
      if (excludedDirectories.has(entry.name)) continue
      yield* walk(path)
    }
    else if (/\.(ts|tsx|css)$/.test(entry.name)) yield path
  }
}

const violations = []
for (const scanRoot of scanRoots) {
  for (const path of walk(join(root, ...scanRoot.split('/')))) {
    const rel = relative(root, path).split(sep).join('/')
    if (allowed.has(rel)) continue
    readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
      for (const match of line.matchAll(hexPattern)) {
        violations.push(`${rel}:${index + 1} 裸色值 ${match[0]}（应改用 design-system.ts 中的 --ui-color-* 变量）`)
      }
    })
  }
}

async function designSystemStyles(path, content) {
  if (!content.includes('${')) return content
  const { tsImport } = await import('tsx/esm/api')
  const module = await tsImport(pathToFileURL(path).href, import.meta.url)
  if (typeof module.designSystemCss !== 'string') throw new Error(`${path} 必须导出字符串 designSystemCss，主题完整性检查才能读取生成后的样式`)
  return module.designSystemCss
}
const namesOf = (block) => new Set([...block.matchAll(/(--ui-(?:color|shadow)-[a-z0-9-]+)\s*:/g)].map(match => match[1]))
for (const scanRoot of scanRoots) {
  for (const path of walk(join(root, ...scanRoot.split('/')))) {
    if (!path.endsWith('design-system.ts')) continue
    const rel = relative(root, path).split(sep).join('/')
    const css = await designSystemStyles(path, readFileSync(path, 'utf8'))
    const light = namesOf(css.match(/:root\{([^}]*)\}/)?.[1] ?? '')
    const expectComplete = (label, block) => {
      const names = namesOf(block ?? '')
      for (const name of light) {
        if (!names.has(name)) violations.push(`${rel} 变量 ${name} 缺少${label}覆写（必须覆写全部 --ui-color-*/--ui-shadow-* 变量）`)
      }
    }
    expectComplete('暗色', css.match(/:root\[data-theme='dark'\]\{([^}]*)\}/)?.[1])
    for (const [, palette, block] of css.matchAll(/:root\[data-palette='([a-z0-9-]+)'\]\{([^}]*)\}/g)) {
      expectComplete(`调色板 ${palette} 亮色`, block)
      expectComplete(`调色板 ${palette} 暗色`, css.match(new RegExp(`:root\\[data-palette='${palette}'\\]\\[data-theme='dark'\\]\\{([^}]*)\\}`))?.[1])
    }
  }
}

if (violations.length) {
  console.error(`样式门禁失败，发现 ${violations.length} 处裸色值：\n${violations.join('\n')}`)
  process.exit(1)
}
console.log(`样式门禁通过：${scanRoots.join(' 与 ')} 无裸色值。`)
