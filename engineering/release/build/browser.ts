// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { parseControlAssetManifest, type ControlAssetManifest } from '../contracts/ui-assets.js'
import { controlAssetDigest } from '../src/ui-assets.js'
import { javascriptWithNotices } from './package-licenses.js'

export interface ControlBrowserBuild {
  manifest: ControlAssetManifest
  files: ReadonlyMap<string, Buffer>
  metafile: import('esbuild').Metafile
}

const controlTokenCss = (source: string) => {
  const block = (selector: string) => {
    const start = source.indexOf(`${selector}{`)
    const end = source.indexOf('}', start)
    if (start < 0 || end < 0) throw new Error(`missing Control token block: ${selector}`)
    return source.slice(start, end + 1)
  }
  return `${block(':root')}\n${block(":root[data-theme='dark']")}\n`
}

export async function buildControlBrowserAssets(options: { write?: boolean; root?: string; outdir?: string } = {}): Promise<ControlBrowserBuild> {
  const root = options.root ?? process.cwd()
  const outputDirectory = options.outdir && isAbsolute(options.outdir) ? options.outdir : join(root, options.outdir ?? 'dist/server/ui')
  const { build } = await import('esbuild')
  const result = await build({
    absWorkingDir: root,
    entryPoints: { app: 'console/src/ui/app.tsx', style: 'console/src/ui/app.css' },
    outdir: outputDirectory,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    jsx: 'automatic',
    minify: true,
    write: false,
    metafile: true,
    entryNames: '[name]',
    assetNames: '[name]',
    legalComments: 'eof',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const files = new Map<string, Buffer>()
  for (const output of result.outputFiles ?? []) {
    const name = basename(output.path)
    if (name !== 'app.js' && name !== 'style.css') throw new Error(`unexpected Control UI build output: ${output.path}`)
    files.set(name, name === 'app.js'
      ? Buffer.from(await javascriptWithNotices(output.text, result.metafile, root))
      : Buffer.from(output.contents))
  }
  const app = files.get('app.js')
  const style = files.get('style.css')
  if (!app || !style) throw new Error('Control UI build did not emit app.js and style.css')
  const tokenSource = await readFile(join(root, 'console/src/ui/styles.ts'), 'utf8')
  files.set('style.css', Buffer.concat([Buffer.from(controlTokenCss(tokenSource)), style]))
  const theme = await readFile(join(root, 'console/src/ui/theme-bootstrap.js'))
  const shell = await readFile(join(root, 'console/src/ui/shell-script.js'))
  files.set('theme.js', theme)
  files.set('shell.js', shell)
  const styled = files.get('style.css')!
  const revision = controlAssetDigest(Buffer.concat([app, styled, theme, shell]))
  const manifest: ControlAssetManifest = {
    schemaVersion: 1,
    revision,
    assets: [
      { path: `/ui/${revision}/app.js`, file: 'app.js', sha256: controlAssetDigest(app), contentType: 'text/javascript; charset=utf-8' },
      { path: `/ui/${revision}/style.css`, file: 'style.css', sha256: controlAssetDigest(styled), contentType: 'text/css; charset=utf-8' },
      { path: `/ui/${revision}/theme.js`, file: 'theme.js', sha256: controlAssetDigest(theme), contentType: 'text/javascript; charset=utf-8' },
      { path: `/ui/${revision}/shell.js`, file: 'shell.js', sha256: controlAssetDigest(shell), contentType: 'text/javascript; charset=utf-8' },
    ],
  }
  parseControlAssetManifest(manifest)
  if (options.write) {
    await mkdir(outputDirectory, { recursive: true })
    for (const [name, body] of files) await writeFile(join(outputDirectory, name), body)
    await writeFile(join(outputDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }
  return { manifest, files, metafile: result.metafile! }
}
