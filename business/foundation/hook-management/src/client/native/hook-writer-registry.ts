// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  checkedHookWriterContent, checkedHookWriterDefinition, checkedHookWriterDescription, checkedHookWriterEntries,
  checkedHookWriterEntriesRequest, checkedHookWriterPatch, checkedHookWriterReading, checkedHookWriterRepositories,
  checkedHookWriterRepositoriesRequest, checkedHookWriterRepositoryInspections, checkedHookWriterTarget, checkedHookWriterTargets,
  hookWriterRepositoryAction, hookWriterRepositoryInspectAction,
  type HookWriterDescription, type HookWriterEntries, type HookWriterEntriesRequest, type HookWriterPatch, type HookWriterReading,
  type HookWriterRepositoryInspection, type HookWriterTarget,
} from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'

export interface HookWriter {
  describe(target?: HookWriterTarget): Promise<HookWriterDescription>
  targets(): Promise<HookWriterTarget[]>
  read(target: HookWriterTarget): Promise<HookWriterReading>
  patch(request: HookWriterPatch): Promise<string>
  enabled?(definition: Record<string, unknown>, enabled: boolean): Record<string, unknown> | Promise<Record<string, unknown>>
  entries(request: HookWriterEntriesRequest): Promise<HookWriterEntries>
  repositories?(repositories: string[]): Promise<string[]>
  inspectRepositories?(): Promise<HookWriterRepositoryInspection[]>
}

export function remoteHookWriter(call: CallClientPlugin, componentId: string): HookWriter {
  return {
    async describe() { return checkedHookWriterDescription(await call(componentId, { action: 'hook-writer.describe' }), componentId) },
    async targets() { return checkedHookWriterTargets(await call(componentId, { action: 'hook-writer.targets' })) },
    async read(target) { checkedHookWriterTarget(target); return checkedHookWriterReading(await call(componentId, { action: 'hook-writer.read', target })) },
    async patch(request) {
      checkedHookWriterPatch(request)
      const value = await call(componentId, { action: 'hook-writer.patch', target: request.target, ...(request.content === undefined ? {} : { content: request.content }), id: request.id, definition: request.definition })
      return checkedHookWriterContent(value)
    },
    async enabled(definition, enabled) { return checkedHookWriterDefinition(await call(componentId, { action: 'hook-writer.enabled', definition, enabled })) },
    async entries(request) {
      checkedHookWriterEntriesRequest(request)
      return checkedHookWriterEntries(await call(componentId, { action: 'hook-writer.entries', target: request.target, content: request.content }))
    },
    async repositories(repositories) {
      checkedHookWriterRepositoriesRequest({ repositories })
      return checkedHookWriterRepositories(await call(componentId, { action: hookWriterRepositoryAction, repositories }))
    },
    async inspectRepositories() {
      return checkedHookWriterRepositoryInspections(await call(componentId, { action: hookWriterRepositoryInspectAction }))
    },
  }
}

export interface HookWriterTargetFailure {
  tool?: string
  message: string
}

export interface HookWriterTargetsResult {
  targets: HookWriterTarget[]
  failures: HookWriterTargetFailure[]
}

export class HookWriterRegistry {
  constructor(private readonly writers: HookWriter[]) {}
  async list(): Promise<HookWriterDescription[]> {
    const descriptions = await Promise.all(this.writers.map(writer => writer.describe()))
    const seenTools = new Set<string>()
    for (const description of descriptions) {
      if (seenTools.has(description.tool)) {
        throw new Error(`Multiple active Hook writers claim tool "${description.tool}"`)
      }
      seenTools.add(description.tool)
    }
    return descriptions
  }
  async resolve(tool: string): Promise<HookWriter | undefined> {
    const matches: HookWriter[] = []
    for (const writer of this.writers) {
      if ((await writer.describe()).tool === tool) matches.push(writer)
    }
    if (matches.length > 1) {
      throw new Error(`Multiple active Hook writers claim tool "${tool}"`)
    }
    return matches[0]
  }
  async targetsWithDiagnostics(): Promise<HookWriterTargetsResult> {
    const results: Array<{ targets: HookWriterTarget[] } | { failure: HookWriterTargetFailure }> = await Promise.all(this.writers.map(async writer => {
      try {
        return { targets: await writer.targets() }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          return { failure: { tool: (await writer.describe()).tool, message } satisfies HookWriterTargetFailure }
        } catch (describeError) {
          const describeMessage = describeError instanceof Error ? describeError.message : String(describeError)
          return { failure: { message: `${message} (describe failed: ${describeMessage})` } satisfies HookWriterTargetFailure }
        }
      }
    }))
    return {
      targets: results.flatMap(result => 'targets' in result ? result.targets : []),
      failures: results.flatMap(result => 'failure' in result ? [result.failure] : []),
    }
  }
  async targets(): Promise<HookWriterTarget[]> {
    return (await this.targetsWithDiagnostics()).targets
  }
}
