// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface SecretFinding {
  readonly ruleId: string
  readonly label: string
}

interface SecretRule {
  readonly id: string
  readonly label: string
  readonly pattern: RegExp
  readonly accept?: (match: RegExpExecArray) => boolean
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    id: 'private-key-pem',
    label: 'PEM 私钥头',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    id: 'aws-access-key',
    label: 'AWS Access Key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: 'github-token',
    label: 'GitHub 个人访问令牌',
    pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})\b/,
  },
  {
    id: 'slack-token',
    label: 'Slack 令牌',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    id: 'provider-api-key',
    label: '模型/服务商 API 密钥',
    pattern: /\bsk-(?:proj-|ant-api\d{2}-|live_)[A-Za-z0-9_-]{20,}\b/,
  },
  {
    id: 'google-api-key',
    label: 'Google API 密钥',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    id: 'bearer-jwt',
    label: 'Bearer JWT 令牌',
    pattern: /\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    id: 'inline-uri-credential',
    label: '带内嵌密码的连接串',
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^:\s'"`<>]+:([^@\s'"`<>]{4,})@[^\s'"`<>]+/,
    accept: match => {
      const password = match[1] ?? ''
      return !password.includes('${credential:')
        && !password.includes('${parameter:')
        && !password.includes('<')
        && !password.includes('>')
    },
  },
]

export function scanTextForSecrets(text: string): SecretFinding | undefined {
  if (!text) return undefined
  for (const rule of SECRET_RULES) {
    const match = rule.pattern.exec(text)
    if (match && (!rule.accept || rule.accept(match))) {
      return { ruleId: rule.id, label: rule.label }
    }
  }
  return undefined
}

export interface StreamingSecretScanner {
  push(chunk: Uint8Array): SecretFinding | undefined
  finish(): SecretFinding | undefined
}

export function createStreamingSecretScanner(overlapBytes = 512): StreamingSecretScanner {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let binary = false
  let tail = ''

  const scanWindow = (text: string): SecretFinding | undefined => {
    const finding = scanTextForSecrets(text)
    if (finding) return finding
    tail = text.length > overlapBytes ? text.slice(text.length - overlapBytes) : text
    return undefined
  }

  return {
    push(chunk: Uint8Array): SecretFinding | undefined {
      if (binary || chunk.length === 0) return undefined
      if (chunk.includes(0)) {
        binary = true
        tail = ''
        return undefined
      }
      const combined = tail + decoder.decode(chunk, { stream: true })
      return scanWindow(combined)
    },
    finish(): SecretFinding | undefined {
      if (binary) return undefined
      const flushed = decoder.decode()
      if (!flushed && !tail) return undefined
      return scanTextForSecrets(tail + flushed)
    },
  }
}
