// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CliRegistry, CliResult } from './registry.js'
import { CliUsageError } from './registry.js'
import { hookPayloadFileEnv, hookResultFileEnv, readHookPayload, requestHookDelivery, resolveHookDeliveryUrl, type HookDeliveryBinding } from './hooks-deliver.js'
import { checkedHookDeliveryRequest } from '../../../shared/hook-delivery/hook-delivery.js'
import { hookHandlerExitTimeout, hookHandlerExitUnavailable } from '../../../shared/hook-delivery/contracts/hook-handler.js'
import { checkedHookDeliveryResult } from '../../../shared/hook-delivery/hook-delivery.js'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

const hookHandlerBackstopMs = 600_000
const waitSlackMs = 3_000

export function registerHooksHandler(registry: CliRegistry, binding: HookDeliveryBinding): void {
  registry.register({definition:{path:['hooks','handler'],description:'Run a registered synchronous Hook through the local Core execution service',options:[
    {name:'registration',type:'string',required:true,description:'Stable Hook registration id'},
    {name:'event',type:'string',required:true,description:'Native Hook event'},
    {name:'deadline-ms',type:'integer',description:`Blocking budget recorded by the registration, in milliseconds (default ${hookHandlerBackstopMs})`},
    {name:'payload-file',type:'string',description:`JSON payload file, or - to read stdin (defaults to ${hookPayloadFileEnv})`},
    {name:'context-env',type:'string',description:'Explicit environment variable carrying bounded invocation correlation'},
    {name:'context-required',type:'boolean',description:'Skip outside the explicitly correlated invocation'},
    {name:'result-file',type:'string',description:`Existing result file of this local native Hook invocation (defaults to ${hookResultFileEnv})`},
  ]},async execute(values):Promise<CliResult>{
    const envName = values['context-env']
    if (envName !== undefined && (typeof envName !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(envName))) throw new CliUsageError('Invalid --context-env name')
    const context = typeof envName === 'string' ? process.env[envName] : undefined
    if (values['context-required'] && !context) return {exitCode:0,value:undefined}
    const declared = values['deadline-ms'] === undefined ? undefined : Number(values['deadline-ms'])
    if (declared !== undefined && (!Number.isSafeInteger(declared) || declared <= 0 || declared > hookHandlerBackstopMs)) throw new CliUsageError(`--deadline-ms must be a positive integer up to ${hookHandlerBackstopMs}`)
    const budget = declared === undefined ? hookHandlerBackstopMs : declared - Math.round(process.uptime() * 1000)
    if (budget <= 0) return {exitCode:hookHandlerExitTimeout,value:{error:`The declared wait budget of ${declared} ms elapsed before the Hook could be dispatched`}}
    const payload=await readHookPayload(typeof values['payload-file'] === 'string' ? values['payload-file'] : process.env[hookPayloadFileEnv])
    const request=checkedHookDeliveryRequest({registrationId:values.registration,event:values.event,deadlineMs:budget,...(context ? {context} : {}),...(payload===undefined?{}:{payload})})
    const outcome=await requestHookDelivery(await resolveHookDeliveryUrl(binding),request,budget+waitSlackMs)
    if(outcome.exitCode!==0)return {exitCode:outcome.exitCode===2&&outcome.failure!=='unavailable'?hookHandlerExitTimeout:hookHandlerExitUnavailable,value:{error:outcome.error}}
    const result=checkedHookDeliveryResult(outcome.value)
    if (result.decision !== undefined && (result.exitCode ?? 0) === 0) {
      const path = values['result-file'] ?? process.env[hookResultFileEnv]
      if (typeof path !== 'string' || !isAbsolute(path)) throw new CliUsageError('A synchronous decision requires the local absolute --result-file')
      const handle = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Hook result must be a regular invocation file with a single link')
        await handle.truncate(0)
        await handle.writeFile(JSON.stringify(result.decision))
        await handle.sync()
      } finally { await handle.close() }
    }
    if(result.stdout)process.stdout.write(result.stdout)
    if(result.stderr)process.stderr.write(result.stderr)
    return {exitCode:result.exitCode??0,value:undefined}
  }})
}
