// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'
import ts from 'typescript'
import { checkDeliveryInputs } from '../../../engineering/release/build/delivery-check.js'
import { deliveryPolicy } from '../../../engineering/security/delivery-dependencies.js'
import { writePackageLicenses } from '../../../engineering/release/build/package-licenses.js'
import { assertSdkOutputs, inspectSdkExports } from './sdk-exports.js'

const SDK_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(SDK_ROOT, '../..')
const SDK_SRC_DIR = join(SDK_ROOT, 'src')
const sdkFiles = ['dist', 'types', 'LICENSE', 'NOTICE']
const bundleDependencies = ['yaml']

async function stageYamlPackage(stageDir: string, version: string): Promise<string> {
  const source = dirname(fileURLToPath(import.meta.resolve('yaml/package.json')))
  const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  if (pkg.name !== 'yaml' || pkg.version !== version || Object.keys(pkg.dependencies ?? {}).length) {
    throw new Error(`Expected a standalone yaml@${version} package, received ${pkg.name}@${pkg.version}`)
  }
  const destination = join(stageDir, 'node_modules/yaml')
  await rm(destination, { recursive: true, force: true })
  await mkdir(destination, { recursive: true })
  for (const file of ['package.json', 'LICENSE', 'README.md', 'bin.mjs', 'browser', 'dist', 'util.js']) {
    await cp(join(source, file), join(destination, file), { recursive: true })
  }
  return destination
}

export interface BuiltSdkPackage {
  stageDir: string
  packageJsonPath: string
  version: string
  exportsCount: number
}

export interface PackedSdkTarball {
  tarballPath: string
  stageDir: string
  version: string
}

async function listSourceFiles(dir: string): Promise<string[]> {
  const results: string[] = []
  const visit = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await visit(full)
      } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        results.push(full)
      }
    }
  }
  await visit(dir)
  return results
}

function createSdkSelfResolvePlugin(allFiles: ReadonlySet<string>): Plugin {
  return {
    name: 'icode-sdk-self-resolve',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^@icode-teams\/plugin-sdk(?:\/.*)?$/ }, args => {
        const sub = args.path.slice('@icode-teams/plugin-sdk'.length).replace(/^\//, '')
        const candidates = [
          join(SDK_SRC_DIR, `${sub}.ts`),
          join(SDK_SRC_DIR, `${sub}.tsx`),
          join(SDK_SRC_DIR, sub, 'index.ts'),
          join(SDK_SRC_DIR, sub, 'index.tsx'),
        ]
        for (const candidate of candidates) {
          if (allFiles.has(candidate)) {
            return { path: candidate }
          }
        }
        return undefined
      })
    },
  }
}

function toPosixRelative(from: string, to: string): string {
  return relative(from, to).split(sep).join(posix.sep)
}

function collectUnexportedTypeTargets(diagnostics: readonly ts.Diagnostic[]): Map<string, Set<string>> {
  const targets = new Map<string, Set<string>>()
  for (const diag of diagnostics) {
    if (diag.code !== 4058) continue
    const text = ts.flattenDiagnosticMessageText(diag.messageText, ' ')
    const match = /name '([A-Za-z_$][A-Za-z0-9_$]*)' from external module "([^"]+)"/.exec(text)
    if (!match) continue
    const [, symbolName, modulePath] = match
    const resolved = modulePath!.endsWith('.ts') ? modulePath! : `${modulePath!}.ts`
    const normalized = resolve(resolved)
    if (!normalized.startsWith(REPO_ROOT + sep)) continue
    let set = targets.get(normalized)
    if (!set) {
      set = new Set<string>()
      targets.set(normalized, set)
    }
    set.add(symbolName!)
  }
  return targets
}

function patchUnexportedDeclarations(source: string, names: ReadonlySet<string>): string {
  let updated = source
  for (const symbolName of names) {
    const pattern = new RegExp(`^([ \\t]*)(interface|type)\\s+(${symbolName}\\b)`, 'gm')
    updated = updated.replace(pattern, '$1export $2 $3')
  }
  return updated
}

async function emitSdkDeclarations(entryFiles: readonly string[], typesOutDir: string): Promise<void> {
  const tsconfigPath = join(SDK_ROOT, 'tsconfig.build.json')
  const rawConfig = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
  if (rawConfig.error) {
    throw new Error(ts.flattenDiagnosticMessageText(rawConfig.error.messageText, '\n'))
  }
  const parsed = ts.parseJsonConfigFileContent(rawConfig.config, ts.sys, SDK_ROOT)
  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: false,
    emitDeclarationOnly: true,
    declaration: true,
    allowImportingTsExtensions: false,
    rootDir: REPO_ROOT,
    outDir: typesOutDir,
    noEmitOnError: false,
  }

  const runEmit = (overrides: ReadonlyMap<string, ReadonlySet<string>>) => {
    const baseHost = ts.createCompilerHost(compilerOptions)
    const written = new Map<string, string>()
    const host: ts.CompilerHost = {
      ...baseHost,
      getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
        const normalized = resolve(fileName)
        const symbolNames = overrides.get(normalized)
        if (symbolNames) {
          const text = ts.sys.readFile(normalized)
          if (text !== undefined) {
            return ts.createSourceFile(fileName, patchUnexportedDeclarations(text, symbolNames), languageVersion)
          }
        }
        return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
      },
      writeFile(fileName, data) {
        written.set(fileName, data)
      },
    }
    const program = ts.createProgram(entryFiles, compilerOptions, host)
    const emitResult = program.emit()
    const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitResult.diagnostics]
    return { diagnostics, written }
  }

  let result = runEmit(new Map())
  const unexportedTargets = collectUnexportedTypeTargets(result.diagnostics)
  if (unexportedTargets.size > 0) {
    result = runEmit(unexportedTargets)
  }

  if (result.diagnostics.length > 0) {
    const formatted = result.diagnostics
      .map(d => {
        const loc = d.file && d.start !== undefined
          ? `${toPosixRelative(REPO_ROOT, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}`
          : 'tsconfig'
        return `${loc} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`
      })
      .join('\n')
    throw new Error(`plugin-sdk declaration emit failed:\n${formatted}`)
  }

  await Promise.all(
    [...result.written.entries()].map(async ([filePath, content]) => {
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(filePath, content, 'utf8')
    }),
  )
}

export async function buildPluginSdkPackage(outDir: string): Promise<BuiltSdkPackage> {
  const stageDir = resolve(outDir)
  const distDir = join(stageDir, 'dist')
  const typesDir = join(stageDir, 'types')
  const sourcePkg = JSON.parse(await readFile(join(SDK_ROOT, 'package.json'), 'utf8')) as {
    name: string
    version: string
    type?: string
    license: string
    sideEffects?: boolean
    exports: unknown
    dependencies: { yaml: string }
    peerDependencies: Record<string, string>
  }

  const allFiles = await listSourceFiles(SDK_SRC_DIR)
  const plan = inspectSdkExports(sourcePkg.exports, allFiles.map(file => './' + toPosixRelative(SDK_ROOT, file)))
  if (plan.errors.length) throw new Error(plan.errors.join('\n'))
  await rm(distDir, { recursive: true, force: true })
  await rm(typesDir, { recursive: true, force: true })
  await mkdir(stageDir, { recursive: true })
  const fileSet = new Set(allFiles)
  const selfResolve = createSdkSelfResolvePlugin(fileSet)
  const { dependencies, peerDependencies } = sourcePkg

  const uiEntries = allFiles.filter(file => toPosixRelative(SDK_SRC_DIR, file).startsWith('ui/'))
  const portableEntries = allFiles.filter(file => {
    const rel = toPosixRelative(SDK_SRC_DIR, file)
    return rel.startsWith('host/') || rel.startsWith('foundation/')
  })
  const nodeEntries = allFiles.filter(file => toPosixRelative(SDK_SRC_DIR, file).startsWith('node/'))

  const [ui, portable, node, yamlDir] = await Promise.all([
    uiEntries.length
      ? build({
        entryPoints: uiEntries,
        outbase: join(SDK_SRC_DIR, 'ui'),
        outdir: join(distDir, 'ui'),
        bundle: true,
        metafile: true,
        splitting: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2023',
        jsx: 'automatic',
        external: [...Object.keys(peerDependencies), ...bundleDependencies],
        plugins: [selfResolve],
        logLevel: 'silent',
      })
      : undefined,
    portableEntries.length
      ? build({
        entryPoints: portableEntries,
        outbase: SDK_SRC_DIR,
        outdir: distDir,
        bundle: true,
        metafile: true,
        splitting: true,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        target: 'es2023',
        external: ['node:*', ...bundleDependencies],
        plugins: [selfResolve],
        logLevel: 'silent',
      })
      : undefined,
    nodeEntries.length
      ? build({
        entryPoints: nodeEntries,
        outbase: join(SDK_SRC_DIR, 'node'),
        outdir: join(distDir, 'node'),
        bundle: true,
        metafile: true,
        splitting: true,
        format: 'esm',
        platform: 'node',
        mainFields: ['module', 'main'],
        target: 'node22',
        external: ['node:*', ...bundleDependencies],
        banner: {
          js: "import { createRequire as __icodeSdkCreateRequire } from 'node:module'; const require = __icodeSdkCreateRequire(import.meta.url);",
        },
        plugins: [selfResolve],
        logLevel: 'silent',
      })
      : undefined,
    stageYamlPackage(stageDir, dependencies.yaml),
    emitSdkDeclarations([...allFiles, join(REPO_ROOT, 'framework/shared/archive/tar-stream.d.ts')], typesDir),
  ])

  const metafiles = [ui, portable, node].flatMap(result => result ? [result.metafile] : [])
  await checkDeliveryInputs(metafiles)
  await writePackageLicenses(stageDir, metafiles, [yamlDir])
  assertSdkOutputs(plan.outputs, path => statSync(join(stageDir, path), { throwIfNoEntry: false })?.isFile() === true)
  const peerDependenciesMeta = Object.fromEntries(
    Object.keys(peerDependencies).map(name => [name, { optional: true }]),
  )

  const stagedPkg = {
    name: sourcePkg.name,
    version: sourcePkg.version,
    license: sourcePkg.license,
    private: false,
    type: sourcePkg.type ?? 'module',
    sideEffects: sourcePkg.sideEffects ?? false,
    files: sdkFiles,
    exports: plan.staged,
    dependencies,
    bundleDependencies,
    peerDependencies,
    peerDependenciesMeta,
  }

  const packageJsonPath = join(stageDir, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify(stagedPkg, null, 2) + '\n', { flush: true })

  return {
    stageDir,
    packageJsonPath,
    version: sourcePkg.version,
    exportsCount: Object.keys(plan.staged).length,
  }
}

async function packStagedSdk(stageDir: string, destination: string) {
  const root = await mkdtemp(join(tmpdir(), 'icode-sdk-pack-'))
  try {
    for (const name of ['package.json', ...sdkFiles, ...bundleDependencies.map(dep => join('node_modules', dep))]) {
      await cp(join(stageDir, name), join(root, name), { recursive: true })
    }
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue
      const path = join(entry.parentPath, entry.name)
      if (!entry.isFile()) throw new Error(`Unexpected SDK package entry: ${path}`)
      await chmod(path, statSync(path).mode & 0o111 ? 0o755 : 0o644)
    }
    return execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', destination, '--json'], {
      cwd: root, encoding: 'utf8',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export async function packPluginSdkTarball(outDir: string): Promise<PackedSdkTarball> {
  const destination = resolve(outDir)
  const stageDir = join(destination, 'stage')
  await mkdir(destination, { recursive: true })
  const built = await buildPluginSdkPackage(stageDir)
  deliveryPolicy(REPO_ROOT).checkInstalled(stageDir)
  const stdout = await packStagedSdk(stageDir, destination)
  const parsed = JSON.parse(stdout) as Array<{ filename?: string }>
  const filename = parsed[0]?.filename
  if (!filename) {
    throw new Error('npm pack did not report an output tarball filename')
  }
  return {
    tarballPath: join(destination, filename),
    stageDir,
    version: built.version,
  }
}

const isEntrypoint = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isEntrypoint) {
  const outIdx = process.argv.indexOf('--out')
  const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1]! : join(REPO_ROOT, 'dist', 'plugin-sdk')
  const packed = await packPluginSdkTarball(outDir)
  console.log(JSON.stringify(packed))
}
