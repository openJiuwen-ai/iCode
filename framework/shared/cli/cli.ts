// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface CliParameter {
  name: string
  description: string
  type: 'string' | 'boolean' | 'integer'
  required?: boolean
  resolvePath?: 'cwd'
  repeatable?: boolean
  enum?: string[]
  secret?: boolean
}

export interface CliCommandDefinition {
  path: string[]
  description: string
  arguments?: Array<Omit<CliParameter, 'type' | 'repeatable' | 'secret'> & { type: 'string' | 'integer' }>
  options?: CliParameter[]
}

export type CliValues = Record<string, string | number | boolean | string[] | number[]>

function validScalar(field: { type: string; enum?: string[] }, value: unknown): boolean {
  if (typeof value !== (field.type === 'integer' ? 'number' : field.type)) return false
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return false
  if (typeof value === 'string' && value.length > 128_000) return false
  if (field.enum && (typeof value !== 'string' || !field.enum.includes(value))) return false
  return true
}

export function checkedCliValues(definition: CliCommandDefinition, input: unknown): CliValues {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid CLI values')
  const fields = [...(definition.arguments ?? []), ...(definition.options ?? [])]
  for (const [key, value] of Object.entries(input)) {
    const field = fields.find(v => v.name === key)
    if (!field) throw new Error('Invalid or undeclared CLI parameter')
    if ('repeatable' in field && field.repeatable) {
      if (!Array.isArray(value) || !value.length || value.length > 64 || !value.every(item => validScalar(field, item))) {
        throw new Error('Invalid or undeclared CLI parameter')
      }
    } else if (!validScalar(field, value)) {
      throw new Error('Invalid or undeclared CLI parameter')
    }
  }
  for (const field of fields) if (field.required && !Object.hasOwn(input, field.name)) throw new Error(`Missing CLI parameter: ${field.name}`)
  return structuredClone(input) as CliValues
}
