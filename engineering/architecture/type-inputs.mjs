// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import ts from 'typescript';

const root = resolve(process.argv[2]);
const paths = JSON.parse(readFileSync(0, 'utf8'));
if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || isAbsolute(path)
  || relative(root, resolve(root, path)).startsWith('..'))) throw Error('Invalid type input paths');
const config = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
if (config.error) throw Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
if (parsed.errors.length) throw Error(ts.formatDiagnostics(parsed.errors, {
  getCanonicalFileName: file => file, getCurrentDirectory: () => root, getNewLine: () => '\n',
}));
const owned = new Set(parsed.fileNames.map(file => resolve(file)));
const hasEnum = node => ts.isEnumDeclaration(node) || Boolean(ts.forEachChild(node, hasEnum));
const languageVersion = parsed.options.target ?? ts.ScriptTarget.Latest;
const inputs = [];
const candidates = [];
for (const path of paths) {
  if (!/\.tsx?$/.test(path)) continue;
  const fullPath = resolve(root, path);
  if (!owned.has(fullPath)) continue;
  const text = ts.sys.readFile(fullPath);
  if (text === undefined) continue;
  const source = ts.createSourceFile(fullPath, text, languageVersion, false);
  if (source.parseDiagnostics?.length) continue;
  if (hasEnum(source)) continue;
  if (source.isDeclarationFile) { inputs.push(path); continue; }
  if (source.statements.some(statement => !ts.isInterfaceDeclaration(statement)
    && !ts.isTypeAliasDeclaration(statement) && !ts.isImportDeclaration(statement)
    && !ts.isExportDeclaration(statement))) continue;
  candidates.push({ path, fullPath });
}
if (candidates.length) {
  const program = ts.createProgram(candidates.map(item => item.fullPath), { ...parsed.options, noEmit: false,
    declaration: false, declarationMap: false, emitDeclarationOnly: false,
    sourceMap: false, inlineSourceMap: false, inlineSources: false });
  for (const { path, fullPath } of candidates) {
    const source = program.getSourceFile(fullPath);
    if (!source || source.parseDiagnostics?.length) continue;
    let output;
    const result = program.emit(source, (fileName, text) => {
      if (/\.[cm]?jsx?$/.test(fileName)) output = text;
    });
    if (result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) continue;
    if (result.emitSkipped || output === undefined) continue;
    const emitted = ts.createSourceFile('module.js', output, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (emitted.statements.every(statement => ts.isExportDeclaration(statement) && !statement.moduleSpecifier
      && statement.exportClause && ts.isNamedExports(statement.exportClause) && statement.exportClause.elements.length === 0)) {
      inputs.push(path);
    }
  }
}
inputs.sort();
process.stdout.write(JSON.stringify(inputs));
