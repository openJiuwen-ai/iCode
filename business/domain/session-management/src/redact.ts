// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const SECRET_KEY_CORE = '(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|token|password|passwd|pwd)'
const SECRET_KEY_ID = `[A-Za-z0-9_.-]{0,64}${SECRET_KEY_CORE}[A-Za-z0-9_.-]{0,64}`
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\b(?:sk-[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\b(?:AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|xox[bpas]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { pattern: /\b(Authorization\s*:\s*Basic\s+)[A-Za-z0-9+/=-]{8,}(?![A-Za-z0-9+/=-])/gi, replacement: '$1[REDACTED_TOKEN]' },
  {
    pattern: new RegExp(
      `((?:\\\\"${SECRET_KEY_ID}\\\\"|"${SECRET_KEY_ID}"|'${SECRET_KEY_ID}'|(?<![A-Za-z0-9_.-])${SECRET_KEY_ID})\\s*[:=]\\s*)(?:\\\\"(?!\\s*\\\\"|\\[REDACTED(?:_[A-Z0-9_]+)?\\]\\\\")(?:[^"\\\\\\r\\n]|\\\\(?!")[^\\r\\n])+\\\\"|"(?!\\s*"|\\[REDACTED(?:_[A-Z0-9_]+)?\\]")(?:[^"\\\\\\r\\n]|\\\\.)+"|'(?!\\s*'|\\[REDACTED(?:_[A-Z0-9_]+)?\\]')(?:[^'\\\\\\r\\n]|\\\\.)+'|(?!(?:true|false|null|undefined)(?=[\\s,;}\\]]|$))[^\\s'"\`,;{}\\[\\]]{3,})`,
      'gi',
    ),
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /((?:https?|postgres(?:ql)?|rediss?|mysql|mariadb|mongodb(?:\+srv)?|amqps?|ftp|sftp):\/\/)(?!\[REDACTED\]@)[^/\s"']+@/gi,
    replacement: '$1[REDACTED]@',
  },
]

export function redactSessionText(input: string): { text: string; redacted: boolean } {
  let text = input
  let redacted = false
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    const next = text.replace(pattern, replacement)
    if (next !== text) {
      redacted = true
      text = next
    }
  }
  return { text, redacted }
}

export function normalizeCanonicalAdapterId(raw?: string | null): string {
  const cleaned = (raw ?? '').trim().toLowerCase()
  if (!cleaned) return 'unknown'
  const stripped = cleaned.startsWith('agent-adapter-') ? cleaned.slice('agent-adapter-'.length) : cleaned
  return stripped || 'unknown'
}
