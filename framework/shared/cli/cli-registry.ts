// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CliCommandDefinition, CliParameter, CliValues } from './cli.js'

export class CliUsageError extends Error {}

export interface CliResult {
  exitCode: number
  value: unknown
}

export interface CliCommand {
  definition: CliCommandDefinition
  execute(values: CliValues): Promise<CliResult>
  documentation?: unknown
  owner?: { componentId: string; version: string; effect: 'read' | 'write' }
}

const identifier = /^[a-z][a-z0-9-]*$/
const reserved = new Set(['help', 'json'])

function checkDefinition(value: CliCommandDefinition): void {
  if (!value.path.length || value.path.some(part => !identifier.test(part) || reserved.has(part)) || !value.description.trim()) {
    throw new Error('invalid CLI command definition')
  }
  const names = new Set<string>()
  let optionalArgument = false
  for (const parameter of [...(value.arguments ?? []), ...(value.options ?? [])]) {
    if (!identifier.test(parameter.name) || reserved.has(parameter.name) || names.has(parameter.name)
      || !['string', 'integer', 'boolean'].includes(parameter.type) || !parameter.description.trim()
      || parameter.resolvePath !== undefined && (parameter.resolvePath !== 'cwd' || parameter.type !== 'string')) {
      throw new Error(`invalid or duplicate CLI parameter: ${parameter.name}`)
    }
    const opt = parameter as CliParameter
    if (opt.repeatable !== undefined && (typeof opt.repeatable !== 'boolean' || (opt.repeatable && opt.type === 'boolean'))) {
      throw new Error(`invalid CLI parameter repeatable flag: ${parameter.name}`)
    }
    if (opt.secret !== undefined && (typeof opt.secret !== 'boolean' || (opt.secret && (opt.type !== 'string' || opt.repeatable)))) {
      throw new Error(`invalid CLI parameter secret flag: ${parameter.name}`)
    }
    if (opt.enum !== undefined && (opt.type !== 'string' || !Array.isArray(opt.enum) || !opt.enum.length || opt.enum.length > 64 || opt.enum.some(item => typeof item !== 'string' || !item || item.length > 128))) {
      throw new Error(`invalid CLI parameter enum: ${parameter.name}`)
    }
    names.add(parameter.name)
  }
  for (const argument of value.arguments ?? []) {
    if (optionalArgument && argument.required) throw new Error('required CLI argument follows an optional argument')
    if (!argument.required) optionalArgument = true
  }
}

function converted(parameter: CliParameter, value: string): string | number | boolean {
  if (parameter.type === 'string') {
    if (parameter.enum && !parameter.enum.includes(value)) {
      throw new CliUsageError(`${parameter.name} must be one of: ${parameter.enum.join(', ')}`)
    }
    return value
  }
  if (parameter.type === 'boolean') {
    if (value === 'true') return true
    if (value === 'false') return false
    throw new CliUsageError(`--${parameter.name} requires true or false`)
  }
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new CliUsageError(`${parameter.name} requires a safe integer`)
  return Number(value)
}

export class CliRegistry {
  private commands = new Map<string, CliCommand>()
  private directories: Array<{ path: string[]; description: string }> = []

  registerDirectory(directory: { path: string[]; description: string }): void {
    checkDefinition(directory)
    if (this.directories.some(item => item.path.join(' ') === directory.path.join(' ')) || this.commands.has(directory.path.join(' '))) throw new Error('conflicting CLI directory')
    this.directories.push(structuredClone(directory))
  }

  register(command: CliCommand): void {
    checkDefinition(command.definition)
    const key = command.definition.path.join(' ')
    if (this.directories.some(item => item.path.join(' ') === key)) throw new Error(`conflicting CLI command: ${key}`)
    for (const [existing, entry] of this.commands.entries()) {
      if (key === existing || key.startsWith(`${existing} `) || existing.startsWith(`${key} `)) {
        const owners = [
          entry.owner ? `${entry.owner.componentId}@${entry.owner.version}` : undefined,
          command.owner ? `${command.owner.componentId}@${command.owner.version}` : undefined,
        ].filter(Boolean)
        const conflictDetail = existing !== key
          ? ` (conflicts with ${existing}${owners.length ? `: ${owners.join(' vs ')}` : ''})`
          : owners.length ? ` (${owners.join(' vs ')})` : ''
        throw new Error(`conflicting CLI command: ${key}${conflictDetail}`)
      }
    }
    this.commands.set(key, { definition: structuredClone(command.definition), execute: command.execute, ...(command.documentation === undefined ? {} : { documentation: structuredClone(command.documentation) }), ...(command.owner ? { owner: structuredClone(command.owner) } : {}) })
  }

  private catalog(prefix: string[]) {
    const matches = (path: string[]) => prefix.every((part, index) => path[index] === part)
    const commands = [...this.commands.values()].filter(({ definition }) => matches(definition.path)).map(({ definition, owner }) => ({ path: definition.path, description: definition.description, ...(owner ?? {}) }))
    const directories = this.directories.filter(item => item.path.length > prefix.length && matches(item.path))
    if (!commands.length && !directories.length) throw new CliUsageError(`unknown command: ${prefix.join(' ')}`)
    return { commands, ...(directories.length ? { directories } : {}) }
  }

  help(application: string, prefix: string[] = []): string {
    const exact = this.commands.get(prefix.join(' '))
    if (!exact) {
      const catalog = this.catalog(prefix)
      return [...catalog.commands.map(item => `${application} ${item.path.join(' ')}${'effect' in item ? ` [${item.effect}]` : ''}\n  ${item.description}${'componentId' in item ? ` (${item.componentId}@${item.version})` : ''}`), ...(catalog.directories ?? []).map(item => `${application} ${item.path.join(' ')} --help\n  ${item.description}`)].join('\n\n') + '\n\nUse a command path with --help [--json] for parameters; --kind <action> for action details.\n'
    }
    const entries = [...this.commands.values()].filter(({ definition }) => prefix.every((part, index) => definition.path[index] === part))
    if (!entries.length) throw new CliUsageError(`unknown command: ${prefix.join(' ')}`)
    return entries.map(({ definition }) => {
      const args = (definition.arguments ?? []).map(arg => arg.required ? `<${arg.name}>` : `[${arg.name}]`)
      const lines = [`${application} ${[...definition.path, ...args].join(' ')}`, `  ${definition.description}`]
      for (const option of definition.options ?? []) {
        const flag = option.secret ? `--${option.name}-env <ENV_VAR>` : `--${option.name}${option.type === 'boolean' ? '' : ` <${option.type}>`}`
        const meta = [option.required ? 'required' : '', option.repeatable ? 'repeatable' : '', option.enum ? option.enum.join('|') : ''].filter(Boolean).join(', ')
        lines.push(`  ${flag}${meta ? ` (${meta})` : ''}  ${option.description}`)
      }
      return lines.join('\n')
    }).join('\n\n') + '\n\n  --help  Show help\n  --json  Output JSON\n'
  }

  async run(argv: string[], application: string): Promise<CliResult & { json: boolean }> {
    if (!argv.length) return { exitCode: 0, value: this.help(application), json: false }
    const prefix: string[] = []
    let command: CliCommand | undefined
    let offset = 0
    for (; offset < argv.length; offset++) {
      if (argv[offset].startsWith('-')) break
      prefix.push(argv[offset])
      command = this.commands.get(prefix.join(' '))
      if (command) { offset++; break }
    }
    if (!command) {
      const flags = argv.slice(offset)
      if (flags.includes('--help') && flags.every(flag => flag === '--help' || flag === '--json') && new Set(flags).size === flags.length) {
        const json = flags.includes('--json')
        const help = this.help(application, prefix)
        return { exitCode: 0, value: json ? this.catalog(prefix) : help, json }
      }
      if (offset < argv.length && argv[offset].startsWith('-')) {
        const prefixText = prefix.length ? `${prefix.join(' ')} ` : ''
        throw new CliUsageError(`unknown command: ${prefix.join(' ') || argv[0]} — options such as ${argv[offset]} must follow the full command path (e.g. ${application} ${prefixText}<subcommand> ... ${argv[offset]})`)
      }
      throw new CliUsageError(`unknown command: ${prefix.join(' ') || argv[0]}`)
    }
    const { definition } = command
    const values: CliValues = Object.create(null)
    const positional: string[] = []
    const seen = new Set<string>()
    let literal = false
    let json = false
    let help = false
    for (let index = offset; index < argv.length; index++) {
      const token = argv[index]
      if (!literal && token === '--') { literal = true; continue }
      if (literal || !token.startsWith('--')) { positional.push(token); continue }
      const separator = token.indexOf('=')
      const name = token.slice(2, separator < 0 ? undefined : separator)
      if (reserved.has(name)) {
        if (seen.has(name)) throw new CliUsageError(`duplicate option: --${name}`)
        seen.add(name)
        if (separator >= 0) throw new CliUsageError(`--${name} does not take a value`)
        if (name === 'json') json = true
        else help = true
        continue
      }
      let option = definition.options?.find(item => item.name === name)
      let fromSecretEnv = false
      if (!option && name.endsWith('-env')) {
        const baseName = name.slice(0, -4)
        const candidate = definition.options?.find(item => item.name === baseName && item.secret)
        if (candidate) { option = candidate; fromSecretEnv = true }
      }
      if (!option) throw new CliUsageError(`unknown option: --${name}`)
      if (option.secret && !fromSecretEnv) {
        throw new CliUsageError(`--${option.name} is a secret option; pass its value via --${option.name}-env <ENV_VAR>`)
      }
      if (!option.repeatable && seen.has(option.name)) throw new CliUsageError(`duplicate option: --${name}`)
      seen.add(option.name)
      let raw: string
      if (separator >= 0) raw = token.slice(separator + 1)
      else if (option.type === 'boolean') raw = 'true'
      else {
        const next = argv[++index]
        if (next === undefined || next.startsWith('--')) throw new CliUsageError(`missing value: --${name}`)
        raw = next
      }
      if (fromSecretEnv) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) throw new CliUsageError(`invalid environment variable name: ${raw}`)
        const secretValue = process.env[raw]
        if (!secretValue) throw new CliUsageError(`environment variable ${raw} is required for --${option.name}-env`)
        values[option.name] = converted(option, secretValue)
        continue
      }
      const parsed = converted(option, raw)
      if (option.repeatable) {
        const list = (values[option.name] as Array<string | number> | undefined) ?? []
        list.push(parsed as string | number)
        values[option.name] = list as string[] | number[]
      } else {
        values[option.name] = parsed
      }
    }
    if (help) {
      const docs = command.documentation as { actions?: Record<string, unknown> } | undefined
      const selected = typeof values.kind === 'string' && docs?.actions && Object.hasOwn(docs.actions, values.kind) ? docs.actions[values.kind] : undefined
      if (typeof values.kind === 'string' && !selected) throw new CliUsageError(`action documentation unavailable: ${values.kind}`)
      const documentation = selected ?? (docs?.actions ? { summary: (docs as { summary?: unknown }).summary, actions: Object.fromEntries(Object.entries(docs.actions).map(([kind, action]) => [kind, { summary: (action as { summary?: unknown }).summary }])) } : command.documentation)
      const value = { definition, ...(command.owner ?? {}), ...(documentation === undefined ? {} : { documentation }), ...(selected ? { kind: values.kind } : {}) }
      return { exitCode: 0, value: json ? value : this.help(application, definition.path) + (documentation === undefined ? '' : `\nDocumentation:\n${JSON.stringify(documentation, null, 2)}\n`), json }
    }
    const args = definition.arguments ?? []
    if (positional.length > args.length) throw new CliUsageError('too many arguments')
    for (let index = 0; index < positional.length; index++) values[args[index].name] = converted(args[index], positional[index])
    const hasInputFile = Object.hasOwn(values, 'input-file')
    for (const parameter of [...args, ...(definition.options ?? [])]) {
      if (hasInputFile && parameter.name === 'input') continue
      if (parameter.required && !Object.hasOwn(values, parameter.name)) throw new CliUsageError(`missing required parameter: ${parameter.name}`)
    }
    const result = await command.execute(values)
    if (!Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255) throw new Error('invalid command exit code')
    return { ...result, json }
  }
}
