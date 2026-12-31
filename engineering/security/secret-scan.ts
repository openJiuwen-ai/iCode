// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { writeJsonAtomic } from './atomic-io.js'

const execFileAsync = promisify(execFile)

export interface SecretRule {
  readonly id: string
  readonly label: string
  readonly severity: 'high'
  readonly pattern: RegExp
  readonly accept?: (match: RegExpExecArray) => boolean
}

export interface SecretAllowlistEntry {
  readonly file: string
  readonly ruleId: string
  readonly matchSha256: string
  readonly reason: string
}

export interface SecretAllowlist {
  readonly schemaVersion: 1
  readonly entries: readonly SecretAllowlistEntry[]
}

export interface SecretFinding {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly ruleId: string
  readonly label: string
  readonly severity: 'high'
  readonly matchSha256: string
  readonly redactedPreview: string
  readonly exempted: boolean
  readonly exemptionReason?: string
}

export interface SecretScanReport {
  readonly schemaVersion: 1
  readonly scannedAt: string
  readonly mode: 'workspace' | 'git-range'
  readonly range?: string
  readonly scannedFiles: number
  readonly totalMatches: number
  readonly exemptedCount: number
  readonly unexemptedCount: number
  readonly passed: boolean
  readonly findings: readonly SecretFinding[]
  readonly exemptedFindings: readonly SecretFinding[]
  readonly unscanned?: readonly string[]
}

export interface SecretScanOptions {
  readonly root: string
  readonly allowlistPath?: string
  readonly allowlist?: SecretAllowlist
  readonly baseRef?: string
  readonly headRef?: string
  readonly maxFileBytes?: number
}

const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.demo-data'])
const LOOPBACK_DEV_PASSWORDS = new Set([
  'icode',
  'postgres',
  'password',
  'secret',
  'fixture',
  'local-only',
  'icode_test_pw',
  'private-db',
])

function isPlaceholderCredential(password: string): boolean {
  return /^\$?\{[A-Za-z_][A-Za-z_0-9.]*\}$/.test(password)
    || /^(?:replace-with-[a-z0-9-]+|PASSWORD|CHANGE_ME|YOUR_PASSWORD)$/i.test(password)
}

export const SECRET_RULES: readonly SecretRule[] = [
  {
    id: 'private-key-pem',
    label: 'PEM 私钥头',
    severity: 'high',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    id: 'aws-access-key',
    label: 'AWS Access Key',
    severity: 'high',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: 'github-token',
    label: 'GitHub 访问令牌',
    severity: 'high',
    pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    id: 'teams-api-token',
    label: 'Teams API 令牌',
    severity: 'high',
    pattern: /\bict_[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'feishu-webhook-secret',
    label: '飞书机器人 Webhook 地址',
    severity: 'high',
    pattern: /https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  },
  {
    id: 'feishu-app-token',
    label: '飞书应用凭证/令牌',
    severity: 'high',
    pattern: /\b(?:t-[a-z0-9]{24,}|u-[a-z0-9]{24,}|cli_[a-f0-9]{16})\b/g,
  },
  {
    id: 'slack-token',
    label: 'Slack 令牌',
    severity: 'high',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    id: 'provider-api-key',
    label: '模型/服务商 API 密钥',
    severity: 'high',
    pattern: /\bsk-(?:proj-|ant-api\d{2}-|live_)[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'google-api-key',
    label: 'Google API 密钥',
    severity: 'high',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: 'bearer-jwt',
    label: 'Bearer JWT 令牌',
    severity: 'high',
    pattern: /\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    id: 'inline-uri-credential',
    label: '带明文凭据的连接串',
    severity: 'high',
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^:\s'"`<>\\]+:([^@\s'"`<>\\]{4,})@([^\s'"`<>\\]+)/g,
    accept: match => {
      const password = match[1] ?? ''
      const hostAndRest = match[2] ?? ''
      if (isPlaceholderCredential(password)) return false
      if (/^(?:127\.0\.0\.1|localhost)(?:[:/]|$)/.test(hostAndRest) && LOOPBACK_DEV_PASSWORDS.has(password)) {
        return false
      }
      return true
    },
  },
]

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function redactSecretPreview(value: string): string {
  if (value.length <= 10) return '***'
  const head = value.slice(0, 6)
  const tail = value.slice(-4)
  return `${head}...***...${tail}`
}

function normalizeRelativePath(input: string): string {
  const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!normalized || isAbsolute(normalized) || normalized.includes('*') || normalized.includes('?')) {
    throw new Error(`Invalid allowlist file path (exact repo-relative file required, no globs): "${input}"`)
  }
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid allowlist file path traversal: "${input}"`)
  }
  return posix.normalize(normalized)
}

export function parseSecretAllowlist(raw: unknown): SecretAllowlist {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid secret allowlist: expected JSON object')
  }
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.entries)) {
    throw new Error('Invalid secret allowlist: schemaVersion 1 and entries array required')
  }
  const validRuleIds = new Set(SECRET_RULES.map(rule => rule.id))
  const seen = new Set<string>()
  const entries: SecretAllowlistEntry[] = []
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid secret allowlist entry: expected object')
    }
    const row = item as Record<string, unknown>
    if (typeof row.file !== 'string' || typeof row.ruleId !== 'string' || typeof row.matchSha256 !== 'string' || typeof row.reason !== 'string') {
      throw new Error('Invalid secret allowlist entry: file, ruleId, matchSha256, and reason are required strings')
    }
    const file = normalizeRelativePath(row.file)
    if (!validRuleIds.has(row.ruleId)) {
      throw new Error(`Unknown ruleId in secret allowlist: "${row.ruleId}"`)
    }
    if (!/^[a-f0-9]{64}$/.test(row.matchSha256)) {
      throw new Error(`Invalid matchSha256 in secret allowlist for ${file}`)
    }
    if (!row.reason.trim()) {
      throw new Error(`Empty reason in secret allowlist for ${file}`)
    }
    const key = `${file}|${row.ruleId}|${row.matchSha256}`
    if (seen.has(key)) {
      throw new Error(`Duplicate secret allowlist entry: ${key}`)
    }
    seen.add(key)
    entries.push({ file, ruleId: row.ruleId, matchSha256: row.matchSha256, reason: row.reason.trim() })
  }
  return { schemaVersion: 1, entries }
}

export async function loadSecretAllowlist(filePath: string): Promise<SecretAllowlist> {
  const text = await readFile(filePath, 'utf8')
  return parseSecretAllowlist(JSON.parse(text))
}

function buildAllowlistIndex(allowlist?: SecretAllowlist): Map<string, string> {
  const index = new Map<string, string>()
  if (!allowlist) return index
  for (const entry of allowlist.entries) {
    index.set(`${entry.file}|${entry.ruleId}|${entry.matchSha256}`, entry.reason)
  }
  return index
}

export function scanTextForSecrets(
  text: string,
  filePath: string,
  allowlist?: SecretAllowlist,
): SecretFinding[] {
  if (!text) return []
  const normalizedFile = filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  const allowIndex = buildAllowlistIndex(allowlist)
  const findings: SecretFinding[] = []
  const lines = text.split('\n')

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx]!
    for (const rule of SECRET_RULES) {
      const regex = new RegExp(rule.pattern.source, rule.pattern.flags)
      let match: RegExpExecArray | null
      while ((match = regex.exec(lineText)) !== null) {
        if (rule.accept && !rule.accept(match)) continue
        const matched = match[0]
        const digest = sha256Hex(matched)
        const key = `${normalizedFile}|${rule.id}|${digest}`
        const exemptionReason = allowIndex.get(key)
        findings.push({
          file: normalizedFile,
          line: lineIdx + 1,
          column: match.index + 1,
          ruleId: rule.id,
          label: rule.label,
          severity: rule.severity,
          matchSha256: digest,
          redactedPreview: redactSecretPreview(matched),
          exempted: exemptionReason !== undefined,
          ...(exemptionReason !== undefined ? { exemptionReason } : {}),
        })
      }
    }
  }
  return findings
}

function validateGitRef(ref: string, label: string): string {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid ${label} git ref: "${ref}"`)
  }
  return trimmed
}

async function listFilesViaWalk(root: string): Promise<string[]> {
  const results: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      const fullPath = resolve(dir, entry.name)
      const rel = relative(root, fullPath).split(sep).join('/')
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else {
        results.push(rel)
      }
    }
  }
  await walk(root)
  return results.sort()
}

async function isGitRepository(root: string): Promise<boolean> {
  try {
    const info = await stat(resolve(root, '.git'))
    return info.isDirectory() || info.isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

interface ScanFile {
  path: string
  blob?: string
}

async function collectTargetFiles(
  root: string,
  baseRef?: string,
  headRef?: string,
): Promise<{ mode: 'workspace' | 'git-range'; range?: string; files: ScanFile[] }> {
  if (headRef && !baseRef) throw new Error('A base ref is required when scanning a head ref')
  if (baseRef) {
    const safeBase = validateGitRef(baseRef, 'base')
    const safeHead = headRef ? validateGitRef(headRef, 'head') : 'HEAD'
    const commit = async (ref: string) => (await execFileAsync(
      'git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: root },
    )).stdout.trim()
    const range = `${await commit(safeBase)}..${await commit(safeHead)}`
    const { stdout } = await execFileAsync(
      'git',
      ['log', '--format=', '--raw', '--no-abbrev', '--no-renames', '--root', '-m', '--diff-filter=AMT', '-z', range, '--'],
      { cwd: root, maxBuffer: 16 * 1024 * 1024 },
    )
    const records = stdout.split('\0')
    const files = new Map<string, ScanFile>()
    for (let i = 0; i < records.length - 1; i += 2) {
      const match = /^:\d{6} 100(?:644|755) [a-f0-9]+ ([a-f0-9]+) [AMT]$/.exec(records[i]!)
      const path = records[i + 1]
      if (!match || !path) throw new Error('Expected a regular file in the Git revision range')
      files.set(`${match[1]}:${path}`, { path, blob: match[1]! })
    }
    return { mode: 'git-range', range, files: [...files.values()] }
  }
  if (await isGitRepository(root)) {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, maxBuffer: 32 * 1024 * 1024 },
    )
    const files = stdout
      .split('\0')
      .filter(Boolean)
      .sort()
    return { mode: 'workspace', files: files.map(path => ({ path })) }
  }
  return { mode: 'workspace', files: (await listFilesViaWalk(root)).map(path => ({ path })) }
}

export async function scanWorkspaceSecrets(options: SecretScanOptions): Promise<SecretScanReport> {
  const root = await realpath(options.root)
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const allowlist = options.allowlist
    ?? (options.allowlistPath ? await loadSecretAllowlist(resolve(root, options.allowlistPath)) : undefined)

  const target = await collectTargetFiles(root, options.baseRef, options.headRef)
  const findings: SecretFinding[] = []
  const exemptedFindings: SecretFinding[] = []
  let scannedFiles = 0

  const unscanned: string[] = []
  for (const { path: relPath, blob } of target.files) {
    let buf: Buffer
    if (blob) {
      buf = (await execFileAsync('git', ['cat-file', 'blob', blob], {
        cwd: root, maxBuffer: maxFileBytes, encoding: 'buffer',
      })).stdout
    } else {
      const absPath = resolve(root, relPath)
      let info
      try {
        info = await lstat(absPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!info.isFile() || info.size > maxFileBytes || await realpath(absPath) !== absPath) {
        unscanned.push(relPath)
        continue
      }
      buf = await readFile(absPath)
    }
    if (buf.includes(0)) {
      unscanned.push(relPath)
      continue
    }
    scannedFiles += 1
    const matches = scanTextForSecrets(buf.toString('utf8'), relPath, allowlist)
    for (const item of matches) {
      if (item.exempted) {
        exemptedFindings.push(item)
      } else {
        findings.push(item)
      }
    }
  }

  return {
    schemaVersion: 1,
    scannedAt: new Date().toISOString(),
    mode: target.mode,
    ...(target.range ? { range: target.range } : {}),
    scannedFiles,
    totalMatches: findings.length + exemptedFindings.length,
    exemptedCount: exemptedFindings.length,
    unexemptedCount: findings.length,
    passed: findings.length === 0 && unscanned.length === 0,
    unscanned,
    findings,
    exemptedFindings,
  }
}

export async function runSecretScanCli(argv: string[]): Promise<SecretScanReport> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      allowlist: { type: 'string' },
      'no-allowlist': { type: 'boolean' },
      base: { type: 'string' },
      head: { type: 'string' },
      output: { type: 'string' },
      json: { type: 'boolean' },
    },
  })
  const root = resolve(values.root ?? process.cwd())
  const defaultAllowlistPath = resolve(root, 'engineering/security/secret-allowlist.json')
  let allowlistPath: string | undefined
  if (!values['no-allowlist']) {
    if (values.allowlist) {
      allowlistPath = resolve(values.allowlist)
    } else {
      try {
        await stat(defaultAllowlistPath)
        allowlistPath = defaultAllowlistPath
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  const report = await scanWorkspaceSecrets({
    root,
    allowlistPath,
    baseRef: values.base,
    headRef: values.head,
  })
  if (values.output) {
    await writeJsonAtomic(resolve(values.output), report)
  }
  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `[secret-scan] files=${report.scannedFiles} findings=${report.unexemptedCount} exempted=${report.exemptedCount} status=${report.passed ? 'PASS' : 'FAIL'}`,
    )
    for (const hit of report.findings) {
      console.error(
        `  ${hit.file}:${hit.line}:${hit.column} [${hit.ruleId}] ${hit.label} (${hit.redactedPreview}) sha256=${hit.matchSha256}`,
      )
    }
  }
  if (!report.passed) {
    for (const path of report.unscanned ?? []) console.error(`  [unscanned] ${path}`)
    process.exitCode = 1
  }
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSecretScanCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  })
}
