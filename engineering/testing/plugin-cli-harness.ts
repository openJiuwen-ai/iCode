// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv'
import { performance } from 'node:perf_hooks'
import type { CliValues } from '../../framework/shared/cli/cli.js'
import { CliRegistry, CliUsageError } from '../../framework/shared/cli/cli-registry.js'
import {
  pluginCliBindingHeader,
  type PluginCliCommand,
  type PluginCliContribution,
  type PluginCliOutput,
  type PluginCliResult,
} from '../../framework/shared/plugin-contracts/cli-contribution.js'
import {
  checkedCliContributions,
  checkedCliValues,
  checkedPluginCliResult,
} from '../../framework/shared/plugin-validation/cli-contribution.js'
import { formatPluginCliOutput, registerPluginCommands } from '../../framework/client/cli/src/plugin-commands.js'
import { CoreHttpError, type MarketRequest } from '../../framework/client/cli/src/plugin-market.js'

export interface PluginCliExecutionRequest {
  componentId: string
  commandId: string
  action: string
  values: CliValues
}

export interface PluginCliRunOptions {
  env?: Record<string, string | undefined>
}

export interface PluginCliRunResult<T = unknown> {
  exitCode: number
  stdout: string
  stderr: string
  parsed: T | undefined
  durationMs: number
  commandLine: string
}

export interface PluginCliInProcessHarnessOptions {
  componentId: string
  componentVersion?: string
  contributions: readonly PluginCliContribution[]
  execute: (request: PluginCliExecutionRequest) => PluginCliResult | Promise<PluginCliResult>
  application?: string
  validateValues?: boolean
  validateSchemas?: boolean
}

export interface PluginCliTransportHarnessOptions {
  request: MarketRequest
  application?: string
  cacheInventory?: boolean
}

export type PluginCliHarnessOptions = PluginCliInProcessHarnessOptions | PluginCliTransportHarnessOptions

export interface PluginCliHarness {
  run<T = unknown>(argv: readonly string[], options?: PluginCliRunOptions): Promise<PluginCliRunResult<T>>
}

export interface CoreCliTransportOptions {
  coreUrl: string
  credential: string
  binding?: unknown
  timeoutMs?: number
}

export class ContractSchemaError extends Error {
  constructor(
    readonly phase: 'schema' | 'input' | 'output' | 'handler',
    readonly action: string,
    message: string,
    readonly errors?: ErrorObject[],
  ) {
    super(message)
    this.name = 'ContractSchemaError'
  }
}

export interface ContractSchemaValidator {
  validateInput(action: string, input: unknown): void
  validateOutput(action: string, output: unknown): void
  hasAction(action: string): boolean
  actions(): string[]
}

export type ContractCallHandler = (input: Record<string, unknown>) => unknown | Promise<unknown>
export type ContractCallHandlers =
  | Record<string, ContractCallHandler>
  | ((action: string, input: Record<string, unknown>) => unknown | Promise<unknown>)

export interface ContractCheckedCallHandler {
  (action: string, input: Record<string, unknown>): Promise<unknown>
  (request: { action: string } & Record<string, unknown>): Promise<unknown>
  readonly validator: ContractSchemaValidator
}

const safeShellToken = /^[A-Za-z0-9_./:@=+-]+$/

function quoteShellToken(token: string): string {
  if (token.length > 0 && safeShellToken.test(token)) return token
  return `'${token.replaceAll("'", "'\\''")}'`
}

export function formatCliCommandLine(application: string, argv: readonly string[]): string {
  return [application, ...argv].map(quoteShellToken).join(' ')
}

export function createCoreCliTransport(options: CoreCliTransportOptions): MarketRequest {
  if (!options.credential) throw new Error('Core CLI transport requires a non-empty credential')
  const timeoutMs = options.timeoutMs ?? 180_000
  return async (path: string, input?: unknown, binary?: Buffer) => {
    const target = new URL(path, options.coreUrl)
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.credential}`,
      ...(binary ? { 'content-type': 'application/octet-stream' } : input === undefined ? {} : { 'content-type': 'application/json' }),
    }
    if (options.binding !== undefined) {
      headers[pluginCliBindingHeader] = Buffer.from(JSON.stringify(options.binding)).toString('base64url')
    }
    const response = await fetch(target, {
      method: input === undefined && !binary ? 'GET' : 'POST',
      headers,
      body: binary ? Uint8Array.from(binary) : input === undefined ? undefined : JSON.stringify(input),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const result = await response.json() as { error?: string }
    if (!response.ok) {
      throw new CoreHttpError(response.status, result.error ?? `Core CLI request failed (${response.status})`)
    }
    return result
  }
}

interface CompiledActionSchemas {
  validateInput: ValidateFunction
  validateOutput: ValidateFunction
}

function formatAjvErrors(ajv: Ajv.Ajv, errors: ErrorObject[] | null | undefined): string {
  return ajv.errorsText(errors ?? undefined, { separator: '; ' })
}

export function createContractSchemaValidator(contributions: readonly PluginCliContribution[]): ContractSchemaValidator {
  const validated = checkedCliContributions(contributions)
  const ajv = new Ajv({ allErrors: true })
  const schemas = new Map<string, CompiledActionSchemas>()

  const register = (key: string, inputSchema: Record<string, unknown>, outputSchema: Record<string, unknown>) => {
    const compiled: CompiledActionSchemas = {
      validateInput: ajv.compile(inputSchema),
      validateOutput: ajv.compile(outputSchema),
    }
    schemas.set(key, compiled)
  }

  for (const contribution of validated) {
    const docs = contribution.documentation
    if (!docs) continue
    register(contribution.action, docs.inputSchema, docs.outputSchema)
    if (contribution.id !== contribution.action && !schemas.has(contribution.id)) {
      register(contribution.id, docs.inputSchema, docs.outputSchema)
    }
    if (docs.actions) {
      for (const [actionName, actionDoc] of Object.entries(docs.actions)) {
        register(actionName, actionDoc.inputSchema, actionDoc.outputSchema)
      }
    }
  }

  const lookup = (action: string): CompiledActionSchemas => {
    const entry = schemas.get(action)
    if (!entry) {
      throw new ContractSchemaError('schema', action, `No documented input/output schema registered for CLI action "${action}"`)
    }
    return entry
  }

  return {
    validateInput(action: string, input: unknown): void {
      const entry = lookup(action)
      if (!entry.validateInput(input)) {
        const errors = entry.validateInput.errors ? structuredClone(entry.validateInput.errors) : undefined
        throw new ContractSchemaError(
          'input',
          action,
          `Contract input schema validation failed for "${action}": ${formatAjvErrors(ajv, errors)}`,
          errors,
        )
      }
    },
    validateOutput(action: string, output: unknown): void {
      const entry = lookup(action)
      if (!entry.validateOutput(output)) {
        const errors = entry.validateOutput.errors ? structuredClone(entry.validateOutput.errors) : undefined
        throw new ContractSchemaError(
          'output',
          action,
          `Contract output schema validation failed for "${action}": ${formatAjvErrors(ajv, errors)}`,
          errors,
        )
      }
    },
    hasAction(action: string): boolean {
      return schemas.has(action)
    },
    actions(): string[] {
      return [...schemas.keys()].sort()
    },
  }
}

export function createContractCheckedCallHandler(
  contributions: readonly PluginCliContribution[],
  handlers: ContractCallHandlers,
): ContractCheckedCallHandler {
  const validator = createContractSchemaValidator(contributions)

  const invoke = async (
    actionOrRequest: string | ({ action: string } & Record<string, unknown>),
    maybeInput?: Record<string, unknown>,
  ): Promise<unknown> => {
    let action: string
    let payload: Record<string, unknown>
    if (typeof actionOrRequest === 'string') {
      action = actionOrRequest
      if (!maybeInput || typeof maybeInput !== 'object' || Array.isArray(maybeInput)) {
        throw new ContractSchemaError('input', action, `Contract call input for "${action}" must be a plain object`)
      }
      payload = maybeInput
    } else if (
      actionOrRequest
      && typeof actionOrRequest === 'object'
      && !Array.isArray(actionOrRequest)
      && typeof actionOrRequest.action === 'string'
      && actionOrRequest.action.length > 0
    ) {
      const { action: extractedAction, ...rest } = actionOrRequest
      action = extractedAction
      payload = rest
    } else {
      throw new ContractSchemaError('input', '', 'Contract call requires an action name or a request object with a non-empty string action')
    }

    validator.validateInput(action, payload)

    let response: unknown
    if (typeof handlers === 'function') {
      response = await handlers(action, payload)
    } else {
      const handler = Object.hasOwn(handlers, action) ? handlers[action] : undefined
      if (typeof handler !== 'function') {
        throw new ContractSchemaError('handler', action, `No mock call handler registered for action "${action}"`)
      }
      response = await handler(payload)
    }

    validator.validateOutput(action, response)
    return response
  }

  return Object.assign(invoke as ContractCheckedCallHandler, { validator })
}

async function withTemporaryEnv<T>(
  env: Record<string, string | undefined> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!env) return fn()
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, oldValue] of previous) {
      if (oldValue === undefined) delete process.env[key]
      else process.env[key] = oldValue
    }
  }
}

export function createPluginCliHarness(options: PluginCliHarnessOptions): PluginCliHarness {
  const application = options.application ?? 'icode-teams'
  let transport: MarketRequest

  if ('contributions' in options) {
    if (!/^[a-z][a-z0-9-]*$/.test(options.componentId)) {
      throw new Error(`Invalid plugin componentId: ${options.componentId}`)
    }
    const componentVersion = options.componentVersion ?? '1.0.0'
    if (!componentVersion.trim()) throw new Error('Invalid plugin componentVersion')
    const validated = checkedCliContributions(options.contributions)
    const byId = new Map(validated.map(item => [item.id, item]))
    const commands: PluginCliCommand[] = validated.map(item => ({
      ...item,
      componentId: options.componentId,
      componentVersion,
    }))
    const validateValues = options.validateValues ?? true
    const schemaValidator = options.validateSchemas ? createContractSchemaValidator(validated) : undefined

    transport = async (path: string, body?: unknown) => {
      if (path === '/api/cli/commands') return { commands: structuredClone(commands) }
      if (path === '/api/cli/execute') {
        const request = body as { componentId?: string; commandId?: string; values?: unknown }
        if (!request || typeof request.commandId !== 'string') throw new Error('Invalid CLI execution request')
        const contribution = byId.get(request.commandId)
        if (!contribution) throw new Error(`Unknown plugin CLI commandId: ${request.commandId}`)
        const values = validateValues
          ? checkedCliValues(contribution.definition, request.values)
          : (structuredClone(request.values) as CliValues)
        if (schemaValidator && schemaValidator.hasAction(contribution.action)) {
          schemaValidator.validateInput(contribution.action, values)
        }
        const rawResult = await options.execute({
          componentId: request.componentId ?? options.componentId,
          commandId: contribution.id,
          action: contribution.action,
          values,
        })
        const checkedResult = checkedPluginCliResult(rawResult)
        if (schemaValidator && schemaValidator.hasAction(contribution.action)) {
          schemaValidator.validateOutput(contribution.action, checkedResult)
        }
        return { result: checkedResult }
      }
      throw new Error(`Unexpected plugin CLI transport path: ${path}`)
    }
  } else {
    const cacheInventory = options.cacheInventory ?? true
    let cachedInventory: unknown
    transport = async (path: string, body?: unknown, binary?: Buffer) => {
      if (cacheInventory && path === '/api/cli/commands' && body === undefined && !binary) {
        if (cachedInventory === undefined) {
          cachedInventory = await options.request(path, body, binary)
        }
        return structuredClone(cachedInventory)
      }
      return options.request(path, body, binary)
    }
  }

  return {
    async run<T = unknown>(argv: readonly string[], runOptions?: PluginCliRunOptions): Promise<PluginCliRunResult<T>> {
      const effectiveArgv = argv[0] === 'business' ? [...argv] : ['business', ...argv]
      const commandLine = formatCliCommandLine(application, effectiveArgv)
      const startedAt = performance.now()
      const elapsedMs = () => Math.max(0, Number((performance.now() - startedAt).toFixed(3)))

      try {
        const registry = new CliRegistry()
        registry.registerDirectory({
          path: ['business'],
          description: 'Discover commands from the currently installed business plugins',
        })
        let outputHint: PluginCliOutput | undefined
        await registerPluginCommands(registry, transport, hint => { outputHint = hint })

        const result = await withTemporaryEnv(runOptions?.env, () => registry.run(effectiveArgv, application))
        let stdout = ''
        let parsed: T | undefined

        if (result.value !== undefined) {
          if (!result.json && outputHint && result.value && typeof result.value === 'object' && 'status' in result.value) {
            const pluginResult = result.value as PluginCliResult
            stdout = formatPluginCliOutput(pluginResult, outputHint)
            if (pluginResult.status !== 'ok' || outputHint.kind === 'raw') {
              parsed = JSON.parse(stdout) as T
            }
          } else if (result.json || typeof result.value !== 'string') {
            stdout = JSON.stringify(result.value, null, 2)
            parsed = JSON.parse(stdout) as T
          } else {
            stdout = result.value
          }
        }

        return {
          exitCode: result.exitCode,
          stdout,
          stderr: '',
          parsed,
          durationMs: elapsedMs(),
          commandLine,
        }
      } catch (error) {
        const exitCode = error instanceof CliUsageError ? 2 : 1
        const stderr = JSON.stringify({ error: error instanceof Error ? error.message : String(error) })
        return {
          exitCode,
          stdout: '',
          stderr,
          parsed: undefined,
          durationMs: elapsedMs(),
          commandLine,
        }
      }
    },
  }
}
