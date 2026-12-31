// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript';
import { readFileSync, existsSync, statSync, globSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';

const root = resolve(process.argv[2]);
if (process.argv[3] === '--export-keys') {
  const file = process.argv[4], exported = process.argv[5];
  const sf = ts.createSourceFile(file, readFileSync(resolve(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const matches = sf.statements.filter(ts.isVariableStatement)
    .filter(statement => statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(declaration => declaration.name.getText(sf) === exported);
  let value = matches.length === 1 ? matches[0].initializer : undefined;
  if (value && ts.isAsExpression(value)) value = value.expression;
  if (!value || !ts.isObjectLiteralExpression(value) || value.properties.some(p => !ts.isPropertyAssignment(p)
    || !(ts.isStringLiteral(p.name) || ts.isIdentifier(p.name)))) throw Error(`Unresolved component map: ${file}: ${exported}`);
  process.stdout.write(JSON.stringify(value.properties.map(p => p.name.text)));
  process.exit(0);
}
const sources = JSON.parse(readFileSync(0, 'utf8'));
const contractPath = 'engineering/architecture/runtime-inputs.json';
const contracts = JSON.parse(readFileSync(process.argv[3] ?? resolve(root, contractPath), 'utf8'));
for (const file of Object.keys(contracts)) {
  if (!existsSync(resolve(root, file)) || !statSync(resolve(root, file)).isFile()) throw Error(`Stale runtime owner: ${file}`);
}
const edges = {}, anchors = [];
const name = path => relative(root, path).replaceAll('\\', '/');
const excludedTarget = rel => /(?:^|\/)(?:node_modules|\.git|coverage|dist)(?:\/|$)/.test(rel);
const repoPrefixes = ['business/', 'framework/', 'console/', 'operations/', 'observability/', 'engineering/'];
const resolveRepoFile = (baseDir, specifier) => {
  if (!specifier || /^[a-z]+:/i.test(specifier)) return undefined;
  const relativeSpecifier = specifier.startsWith('./') || specifier.startsWith('../');
  const repoSpecifier = repoPrefixes.some(prefix => specifier.startsWith(prefix));
  if (!relativeSpecifier && !repoSpecifier) return undefined;
  const target = name(resolve(repoSpecifier ? root : baseDir, specifier));
  if (!target || target.startsWith('../') || target === '..' || excludedTarget(target)) return undefined;
  const candidates = [
    target,
    ...(/\.js$/.test(target) ? [target.slice(0, -3) + '.ts', target.slice(0, -3) + '.tsx'] : []),
    ...(/\.mjs$/.test(target) ? [target.slice(0, -4) + '.mts'] : []),
    ...(/\.cjs$/.test(target) ? [target.slice(0, -4) + '.cts'] : []),
    ...(!/\.[a-z0-9]+$/i.test(target) ? [
      `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}.mjs`,
      `${target}/index.ts`, `${target}/index.tsx`, `${target}/index.js`,
    ] : []),
  ];
  for (const candidate of candidates) {
    const absolute = resolve(root, candidate);
    if (existsSync(absolute) && statSync(absolute).isFile()) return candidate;
  }
  return undefined;
};
const unwrapExpr = node => {
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node))) {
    node = node.expression;
  }
  return node;
};
for (const file of sources) {
  if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(resolve(root, file))) continue;
  const sf = ts.createSourceFile(file, readFileSync(resolve(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const targets = new Set(), used = new Set();
  const isTestFile = /(?:^|\/)tests\//.test(file);
  let importsEsbuild = false;
  const constInitializers = new Map();
  if (isTestFile) {
    const collectMeta = node => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'esbuild') importsEsbuild = true;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'esbuild') importsEsbuild = true;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const key = node.name.text;
        constInitializers.set(key, constInitializers.has(key) ? undefined : node.initializer);
      }
      ts.forEachChild(node, collectMeta);
    };
    collectMeta(sf);
  }
  const values = node => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isConditionalExpression(node)) return [...values(node.whenTrue), ...values(node.whenFalse)];
    if (ts.isTemplateExpression(node)) {
      let result = [node.head.text];
      for (const span of node.templateSpans) {
        const parts = ts.isConditionalExpression(span.expression) || ts.isStringLiteralLike(span.expression)
          ? values(span.expression) : ['**'];
        result = result.flatMap(prefix => parts.map(part => prefix + part + span.literal.text));
      }
      return result;
    }
    if (ts.isIdentifier(node)) for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isForOfStatement(parent) && ts.isVariableDeclarationList(parent.initializer)
        && parent.initializer.declarations.some(d => d.name.getText(sf) === node.text)
        && ts.isArrayLiteralExpression(parent.expression)) return parent.expression.elements.flatMap(values);
    }
    throw Error(`Unresolved runtime URL in ${file}: ${node.getText(sf)}`);
  };
  const tryFiniteStrings = (node, seen = new Set()) => {
    node = unwrapExpr(node);
    if (!node) return [];
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isConditionalExpression(node)) return [...tryFiniteStrings(node.whenTrue, seen), ...tryFiniteStrings(node.whenFalse, seen)];
    if (ts.isTemplateExpression(node)) {
      let result = [node.head.text];
      for (const span of node.templateSpans) {
        const parts = tryFiniteStrings(span.expression, seen);
        if (!parts.length) return [];
        result = result.flatMap(prefix => parts.map(part => prefix + part + span.literal.text));
      }
      return result;
    }
    if (ts.isIdentifier(node)) {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (!ts.isForOfStatement(parent) || !ts.isVariableDeclarationList(parent.initializer)) continue;
        const iterable = unwrapExpr(parent.expression);
        if (!iterable || !ts.isArrayLiteralExpression(iterable)) continue;
        for (const decl of parent.initializer.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === node.text) {
            return iterable.elements.flatMap(el => tryFiniteStrings(el, seen));
          }
          if (ts.isArrayBindingPattern(decl.name)) {
            const index = decl.name.elements.findIndex(el => ts.isBindingElement(el) && ts.isIdentifier(el.name) && el.name.text === node.text);
            if (index >= 0) {
              return iterable.elements.flatMap(el => {
                const tuple = unwrapExpr(el);
                return tuple && ts.isArrayLiteralExpression(tuple) && tuple.elements[index]
                  ? tryFiniteStrings(tuple.elements[index], seen) : [];
              });
            }
          }
        }
      }
      const init = constInitializers.get(node.text);
      if (init && !seen.has(node.text)) {
        const next = new Set(seen); next.add(node.text);
        return tryFiniteStrings(init, next);
      }
    }
    return [];
  };
  const extractInlineText = (node, seen = new Set()) => {
    node = unwrapExpr(node);
    if (!node) return '';
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTaggedTemplateExpression(node)) return extractInlineText(node.template, seen);
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map(span => '__EXPR__' + span.literal.text).join('');
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return extractInlineText(node.left, seen) + extractInlineText(node.right, seen);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.map(el => extractInlineText(el, seen)).join('\n');
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') {
      return extractInlineText(node.expression.expression, seen);
    }
    if (ts.isIdentifier(node)) {
      const init = constInitializers.get(node.text);
      if (init && !seen.has(node.text)) {
        const next = new Set(seen); next.add(node.text);
        return extractInlineText(init, next);
      }
    }
    return '';
  };
  const resolveEsbuildBaseDir = resolveDirNode => {
    const expr = unwrapExpr(resolveDirNode);
    if (!expr) return root;
    if (ts.isStringLiteralLike(expr)) return resolve(root, expr.text);
    if (ts.isCallExpression(expr) && expr.arguments.length >= 2) {
      const callee = expr.expression.getText(sf);
      if (callee === 'join' || callee === 'resolve') {
        const first = expr.arguments[0].getText(sf);
        const rest = expr.arguments.slice(1).map(arg => unwrapExpr(arg));
        if ((first === 'process.cwd()' || first === 'root' || first === 'repository') && rest.every(arg => arg && ts.isStringLiteralLike(arg))) {
          return resolve(root, ...rest.map(arg => arg.text));
        }
      }
    }
    return root;
  };
  const addEsbuildStdinTargets = (contentsNode, baseDir) => {
    const text = extractInlineText(contentsNode);
    if (!text) return;
    const virtual = ts.createSourceFile('esbuild-stdin.tsx', text, ts.ScriptTarget.Latest, true);
    const scanVirtual = vnode => {
      if ((ts.isImportDeclaration(vnode) || ts.isExportDeclaration(vnode)) && vnode.moduleSpecifier && ts.isStringLiteral(vnode.moduleSpecifier)) {
        const found = resolveRepoFile(baseDir, vnode.moduleSpecifier.text);
        if (found) targets.add(found);
      } else if (ts.isCallExpression(vnode) && vnode.expression.kind === ts.SyntaxKind.ImportKeyword
        && vnode.arguments.length >= 1 && ts.isStringLiteral(vnode.arguments[0])) {
        const found = resolveRepoFile(baseDir, vnode.arguments[0].text);
        if (found) targets.add(found);
      }
      ts.forEachChild(vnode, scanVirtual);
    };
    scanVirtual(virtual);
  };
  const addEsbuildEntryPoints = entryPointsNode => {
    const expr = unwrapExpr(entryPointsNode);
    if (!expr) return;
    const nodes = ts.isArrayLiteralExpression(expr) ? expr.elements
      : ts.isObjectLiteralExpression(expr) ? expr.properties.filter(ts.isPropertyAssignment).map(p => p.initializer)
      : [];
    for (const item of nodes) {
      for (const value of tryFiniteStrings(item)) {
        const found = resolveRepoFile(root, value) ?? resolveRepoFile(dirname(resolve(root, file)), value);
        if (found) targets.add(found);
      }
    }
  };
  function visit(node) {
    if (importsEsbuild && ts.isCallExpression(node) && node.arguments.length > 0) {
      const options = unwrapExpr(node.arguments[0]);
      if (options && ts.isObjectLiteralExpression(options)) {
        const props = new Map(options.properties.filter(ts.isPropertyAssignment).map(p => [p.name.getText(sf), p.initializer]));
        if (props.has('stdin')) {
          const stdinObj = unwrapExpr(props.get('stdin'));
          if (stdinObj && ts.isObjectLiteralExpression(stdinObj)) {
            const stdinProps = new Map(stdinObj.properties.filter(ts.isPropertyAssignment).map(p => [p.name.getText(sf), p.initializer]));
            if (stdinProps.has('contents')) {
              addEsbuildStdinTargets(stdinProps.get('contents'), resolveEsbuildBaseDir(stdinProps.get('resolveDir')));
            }
          }
        }
        if (props.has('entryPoints')) addEsbuildEntryPoints(props.get('entryPoints'));
      }
    }
    if (ts.isNewExpression(node) && node.expression.getText(sf) === 'URL' && node.arguments?.length === 2
      && node.arguments[1].getText(sf) === 'import.meta.url') {
      const expression = node.arguments[0].getText(sf);
      const declaration = contracts[file]?.[expression];
      if (declaration) {
        used.add(expression);
        if (Object.keys(declaration).sort().join(',') !== 'inputs,reason' || !declaration.reason || !Array.isArray(declaration.inputs)) throw Error(`Invalid runtime contract: ${file}`);
        targets.add(contractPath);
        for (const input of declaration.inputs) {
          if (!existsSync(resolve(root, input)) || !statSync(resolve(root, input)).isFile()) throw Error(`Missing declared runtime input: ${input}`);
          targets.add(input);
        }
      } else for (const value of values(node.arguments[0])) {
        const target = name(resolve(dirname(resolve(root, file)), value));
        if (target.startsWith('../') || target === '..' || /^[a-z]+:/i.test(value)) throw Error(`External runtime URL: ${file}: ${value}`);
        if (value.includes('*')) {
          const matches = globSync(target, { cwd: root, exclude: ['**/node_modules/**', '**/.git/**', '**/coverage/**', '**/dist/**'] });
          if (!matches.length) throw Error(`Unresolved runtime pattern: ${file}: ${value}`);
          for (const match of matches) {
            if (statSync(resolve(root, match)).isFile()) targets.add(match.replaceAll('\\', '/'));
            else anchors.push({ file, path: match });
          }
        } else {
          const candidates = [target, ...(/\.js$/.test(target) ? [target.slice(0, -3) + '.ts', target.slice(0, -3) + '.tsx'] : [])];
          const found = candidates.find(candidate => existsSync(resolve(root, candidate)));
          if (found === undefined) throw Error(`Missing runtime input: ${file}: ${value}`);
          if (statSync(resolve(root, found)).isDirectory()) anchors.push({ file, path: found });
          else targets.add(found);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  for (const expression of Object.keys(contracts[file] ?? {})) {
    if (!used.has(expression)) throw Error(`Stale runtime contract: ${file}: ${expression}`);
  }
  if (targets.size) edges[file] = [...targets].sort();
}
process.stdout.write(JSON.stringify({ edges, anchors }));
