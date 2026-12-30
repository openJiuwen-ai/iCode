// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import componentInventory from '../release-components.json' with { type: 'json' }

export const releaseComponentIds = Object.keys(componentInventory.components).filter(id => id !== 'server-install')
export const derivedReleaseComponentIds = ['server-install', ...componentInventory.derived]
export const excludedReleaseComponentIds: string[] = componentInventory.excluded
if (excludedReleaseComponentIds.some(id => [...releaseComponentIds, ...derivedReleaseComponentIds].includes(id))) throw new Error('release inventory cannot both retain and exclude a component')
export const nonDeploymentReleaseComponentIds = new Set<string>(['control-cli', 'server-runtime', 'server-deployment', 'server-install'])
export type ReleaseChannel = 'test' | 'prod'
export interface ReleaseRequest {
  ref: string
  channel: ReleaseChannel
  scope: string
  components: string[]
  testIteration?: string
}
const refPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const scopes = new Set(['all', 'catalog', 'components', 'client-full', 'server-full'])
const componentIds = new Set<string>(releaseComponentIds)

export function parseReleaseRequest(args: string[]): ReleaseRequest {
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    if (!['--ref', '--channel', '--scope', '--test-iteration'].includes(key) || values.has(key) || !args[index + 1] || args[index + 1].startsWith('--')) {
      throw new Error('usage: --ref GIT_REF --channel prod|test --scope SCOPE[,COMPONENT...] [--test-iteration N]')
    }
    values.set(key, args[index + 1])
  }
  const ref = values.get('--ref')
  const channel = values.get('--channel')
  const scope = values.get('--scope')
  if (channel === 'stable') throw new Error('release channel stable was renamed to prod; use --channel prod')
  if (!ref || !refPattern.test(ref) || ref.includes('..') || ref.includes('//') || !channel || !['test', 'prod'].includes(channel) || !scope) throw new Error('invalid release ref, channel or scope; use --channel prod|test')
  if (channel === 'prod' && ref !== 'main' && ref !== 'refs/heads/main') throw new Error('prod releases must be published from main')
  const testIteration = values.get('--test-iteration')
  if (testIteration !== undefined && (channel !== 'test' || !/^[1-9]\d*$/.test(testIteration))) throw new Error('--test-iteration requires the test channel and a positive integer')
  const components: string[] = []
  if (!scopes.has(scope)) {
    for (const entry of scope.split(',')) {
      const id = entry
      if (!componentIds.has(id) || components.includes(id)) {
        throw new Error(`invalid or duplicate scoped component: ${entry}`)
      }
      components.push(id)
    }
  }
  return { ref, channel: channel as ReleaseChannel, scope, components, ...(testIteration === undefined ? {} : { testIteration }) }
}
