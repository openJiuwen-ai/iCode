// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import ts from 'typescript'
import { sourceReferences } from './source-boundaries.js'

const BUSINESS_ENV_KEY_PATTERNS = [
  /^ICODE_GITHUB_/,
  /^ICODE_CODEHUB_/,
  /^ICODE_GITCODE_/,
  /^ICODE_FEISHU_/,
  /^ICODE_INTAKE_/,
  /^ICODE_DATA_PLATFORM_/,
  /^ICODE_CHRYS_/,
] as const

const STATIC_CATALOG_FORBIDDEN_FILES = new Set([
  'operations/applications/deployment/src/environment-plugins.ts',
  'operations/applications/deployment/src/runtime/plugin-selection.ts',
])

const LEGACY_CONVERTER_ALLOWED_FILES = new Set([
  'operations/applications/deployment/install/business/legacy-conversion.ts',
])

function isBusinessEnvKey(value: string): boolean {
  return BUSINESS_ENV_KEY_PATTERNS.some(pattern => pattern.test(value))
}

function collectStringLiterals(file: string, source: string): Array<{ text: string; line: number }> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const literals: Array<{ text: string; line: number }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      literals.push({ text: node.text, line })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return literals
}

export function deploymentHardcodingViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = []

  for (const [file, source] of sources) {
    if (!file.startsWith('operations/') && !file.startsWith('console/')) continue
    if (LEGACY_CONVERTER_ALLOWED_FILES.has(file)) continue

    if (
      file.startsWith('operations/applications/src/')
      || file.startsWith('operations/applications/deployment/contracts/')
      || file.startsWith('console/src/')
    ) {
      for (const literal of collectStringLiterals(file, source)) {
        if (literal.text === 'chrys-release-catalog-server') {
          violations.push(`${file}:${literal.line}: must not hardcode optional business component 'chrys-release-catalog-server'`)
        }
      }
    }

    if (file === 'operations/applications/deployment/src/environment-plugins.ts') {
      if (/\brequiredCompanionPlugins\b/.test(source)) {
        violations.push(`${file}: environment-plugins.ts must not hardcode requiredCompanionPlugins; resolve companions from manifest dependencies`)
      }
    }

    if (STATIC_CATALOG_FORBIDDEN_FILES.has(file)) {
      for (const { specifier } of sourceReferences(file, source)) {
        if (specifier.includes('plugin-catalog.generated')) {
          violations.push(`${file}: must not depend on compile-time plugin-catalog.generated; use dynamic Control catalog (batches-v1 + feeds)`)
        }
      }
    }

    if (file === 'operations/applications/deployment/install/business/runtime-inputs.ts') {
      for (const literal of collectStringLiterals(file, source)) {
        if (isBusinessEnvKey(literal.text)) {
          violations.push(`${file}:${literal.line}: runtime-inputs.ts must not whitelist business plugin env key '${literal.text}'; route via plugins.config / plugins.secrets`)
        }
      }
    }

    if (
      file.startsWith('console/src/')
      || file.startsWith('operations/applications/deployment/src/')
    ) {
      for (const literal of collectStringLiterals(file, source)) {
        if (isBusinessEnvKey(literal.text)) {
          violations.push(`${file}:${literal.line}: ${file.startsWith('console/') ? 'console' : 'operations/deployment'} must not hardcode business plugin env key '${literal.text}'`)
        }
      }
    }
  }

  return violations
}
