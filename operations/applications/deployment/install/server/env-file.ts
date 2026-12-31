// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const serverInstallationDerivedKeys = new Set(['ICODE_TEAMS_IMAGE', 'ICODE_TEAMS_VERSION', 'ICODE_CONTROL_VERSION', 'ICODE_CONTROL_SHA256', 'ICODE_BUSINESS_VERSION', 'ICODE_BUSINESS_SHA256', 'ICODE_SERVER_RUNTIME_VERSION', 'ICODE_SERVER_RUNTIME_SHA256', 'ICODE_SERVER_INSTALL_MATERIALS', 'ICODE_SERVER_DEPLOYMENT_VERSION', 'ICODE_SERVER_DEPLOYMENT_SHA256', 'ICODE_STACK_ENV', 'ICODE_COMPOSE_FILE'])

export function composeEnvironment(source: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const declared = new Set(source.split(/\r?\n/).flatMap(line => {
    const key = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]
    return key === undefined ? [] : [key]
  }))
  return Object.fromEntries(Object.entries(inherited).filter(([key]) => !declared.has(key)))
}

export function replaceEnv(source: string, values: Record<string, string>): string {
  const pending = new Map(Object.entries(values))
  const lines = source.split('\n').filter((line, index, all) => index < all.length - 1 || line)
  const output = lines.map(line => {
    const key = line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1]
    if (!key || !pending.has(key)) return line
    const value = pending.get(key)!
    pending.delete(key)
    return `${key}=${value}`
  })
  for (const [key, value] of pending) output.push(`${key}=${value}`)
  return `${output.join('\n')}\n`
}
