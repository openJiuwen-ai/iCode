// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function publicationDiagnostic(stdout: string, stderr: string, environment: NodeJS.ProcessEnv = process.env): string {
  let text = stderr || stdout
  for (const [key, value] of Object.entries(environment)) if (value && value.length >= 8 && /TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY/i.test(key)) text = text.replaceAll(value, '[redacted]')
  text = text.replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted-jwt]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(/\u001b\[[0-9;]*m/g, '')
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^at\s|^Command failed:|^Node\.js v|^\^+$/.test(line))
  const diagnostic = lines.filter(line => /error|failed|unexpected|expected|denied|refused|unavailable|mismatch|conflict|E[A-Z]{3,}|HTTP|503|403|409/i.test(line))
  return (diagnostic.length ? diagnostic : lines).slice(0, 6).join(' | ').slice(0, 1200) || 'Subprocess failed without diagnostic output'
}
