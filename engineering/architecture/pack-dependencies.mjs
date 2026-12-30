// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';

const root = resolve(process.argv[2]);
const requested = process.argv[3] === undefined ? undefined : new Set(JSON.parse(process.argv[3]));
const pluginRoots = [resolve(root, 'business/foundation'), resolve(root, 'business/domain'), resolve(root, 'framework/tests/fixtures')];
const edges = {};
const excludedDirectories = new Set(['node_modules', 'coverage', 'dist']);
function* packFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (excludedDirectories.has(entry.name)) continue;
      yield* packFiles(path);
    }
    else if (/(?:^|\/)(?:[^/]+-)?pack\.ts$/.test(entry.name)) yield path;
  }
}
const buildTargetsDirectory = resolve(root, 'engineering/release/build/targets');
const hasTargetModules = existsSync(buildTargetsDirectory);
function scanBuildFile(file, requireEntries) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  let entries;
  const targets = new Set();
  const add = value => {
    if (!ts.isStringLiteral(value)) throw Error('Unresolved build entry');
    const target = resolve(root, value.text);
    const name = relative(root, target).replaceAll('\\', '/');
    if (name.startsWith('../') || !existsSync(target)) throw Error(`Missing build entry: ${name}`);
    targets.add(name);
  };
  const addLiteral = value => {
    if (ts.isObjectLiteralExpression(value)) for (const property of value.properties) {
      if (!ts.isPropertyAssignment(property)) throw Error('Unresolved build entry');
      add(property.initializer);
    }
    else if (ts.isArrayLiteralExpression(value)) for (const entry of value.elements) add(entry);
    else throw Error('Unresolved build entryPoints');
  };
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'entries') {
      if (entries) throw Error('Duplicate build entry declarations');
      const value = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (!ts.isObjectLiteralExpression(value)) throw Error('Build entries are not a literal map');
      entries = value;
      addLiteral(value);
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'entryPoints') {
      if (ts.isObjectLiteralExpression(node.initializer) || ts.isArrayLiteralExpression(node.initializer)) addLiteral(node.initializer);
      else if (!(entries && ts.isIdentifier(node.initializer) && node.initializer.text === 'entryPoints'))
        throw Error('Unresolved build entryPoints');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (requireEntries && !targets.size) throw Error('Build entries not found');
  if (targets.size) edges[relative(root, file).replaceAll('\\', '/')] = [...targets].sort();
  return targets.size;
}
let totalBuildEntries = 0;
const buildFile = resolve(root, 'engineering/release/build/package.ts');
if (existsSync(buildFile) && (!requested || requested.has('engineering/release/build/package.ts'))) {
  totalBuildEntries += scanBuildFile(buildFile, !hasTargetModules);
  const pluginTargetsFile = resolve(root, 'engineering/release/build/plugin-targets.json');
  if (existsSync(pluginTargetsFile)) {
    const manifest = JSON.parse(readFileSync(pluginTargetsFile, 'utf8'));
    if (!manifest || manifest.schemaVersion !== 1 || !manifest.plugins || typeof manifest.plugins !== 'object' || Array.isArray(manifest.plugins)) {
      throw Error('Invalid plugin build targets declaration');
    }
    const pluginPacks = new Set(edges['engineering/release/build/package.ts'] ?? []);
    for (const [id, spec] of Object.entries(manifest.plugins)) {
      if (!spec || typeof spec.source !== 'string' || !spec.source) throw Error(`Invalid plugin build target: ${id}`);
      const target = resolve(root, `business/${spec.source}/pack.ts`);
      const name = relative(root, target).replaceAll('\\', '/');
      if (name.startsWith('../') || !existsSync(target)) throw Error(`Missing plugin build entry: ${name}`);
      pluginPacks.add(name);
    }
    if (pluginPacks.size) edges['engineering/release/build/package.ts'] = [...pluginPacks].sort();
  }
}
if (hasTargetModules) {
  for (const entry of readdirSync(buildTargetsDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const absolute = resolve(buildTargetsDirectory, entry.name);
    const name = relative(root, absolute).replaceAll('\\', '/');
    if (requested && !requested.has(name)) continue;
    totalBuildEntries += scanBuildFile(absolute, false);
  }
  if (!requested && !totalBuildEntries) throw Error('Build entries not found');
}
for (const pluginRoot of pluginRoots.filter(existsSync)) for (const absolute of packFiles(pluginRoot)) {
  if (requested && !requested.has(relative(root, absolute).replaceAll('\\', '/'))) continue;
  const source = readFileSync(absolute, 'utf8');
  const sf = ts.createSourceFile(absolute, source, ts.ScriptTarget.Latest, true);
  const directories = new Set();
  const targets = new Set();
  const visit = (node, callback) => { callback(node); ts.forEachChild(node, child => visit(child, callback)); };
  visit(sf, node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && /^dirname\(fileURLToPath\(import\.meta\.url\)\)$/.test(node.initializer.getText(sf))) directories.add(node.name.text);
  });
  const path = node => {
    if (ts.isStringLiteral(node)) return resolve(root, node.text);
    if (ts.isTemplateExpression(node) && node.head.text === '' && node.templateSpans.length === 1) {
      const span = node.templateSpans[0];
      if (ts.isIdentifier(span.expression) && directories.has(span.expression.text)) return resolve(dirname(absolute), '.' + span.literal.text);
    }
    throw Error(`Unresolved pack entry in ${relative(root, absolute)}: ${node.getText(sf)}`);
  };
  visit(sf, node => {
    if (ts.isPropertyAssignment(node) && node.name.getText(sf) === 'entryPoints') {
      const entries = node.initializer;
      if (ts.isObjectLiteralExpression(entries)) for (const entry of entries.properties) {
        if (!ts.isPropertyAssignment(entry)) throw Error('Computed pack entryPoints are not classified');
        targets.add(path(entry.initializer));
      }
      else if (ts.isArrayLiteralExpression(entries)) for (const entry of entries.elements) targets.add(path(entry));
      else throw Error(`Unresolved pack entryPoints in ${absolute}`);
    }
    if (ts.isNewExpression(node) && node.expression.getText(sf) === 'URL' && node.arguments?.length === 2
      && node.arguments[1].getText(sf) === 'import.meta.url') {
      if (!ts.isStringLiteral(node.arguments[0])) throw Error(`Computed pack asset in ${absolute}`);
      targets.add(resolve(dirname(absolute), node.arguments[0].text));
    }
  });
  edges[relative(root, absolute).replaceAll('\\', '/')] = [...targets].map(target => {
    const name = relative(root, target).replaceAll('\\', '/');
    if (name.startsWith('../') || !existsSync(target)) throw Error(`Missing or external pack input: ${name}`);
    return name;
  }).sort();
}
process.stdout.write(JSON.stringify(edges));
