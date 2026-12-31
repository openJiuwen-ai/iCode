// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'

export const preparationReaderTool = 'read_fixed_context'
export interface PreparationReaderEndpoint { url: string; token: string }
export type PreparationRead = { operation: 'bind' } | { operation: 'confirm'; acknowledgements?: Record<string, string> } | { operation: 'read'; materialId: string; acknowledgedToken?: string }

export interface PreparationReaderStatus {
  requiresConfirmation: boolean
  confirmed: boolean
  bound?: boolean
  inline?: boolean
  requiredMaterialIds?: string[]
}

export async function preparationReader(
  read: (input: PreparationRead) => Promise<unknown>,
  options?: { status?: () => PreparationReaderStatus },
) {
  const token = randomBytes(32).toString('hex')
  const server = createServer(async (request, response) => {
    if (request.url !== '/context' || request.headers.authorization !== `Bearer ${token}`) { response.writeHead(403); response.end(); return }
    if (request.method === 'GET' || request.method === 'DELETE') { response.writeHead(405); response.end(); return }
    if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
    let id: unknown
    try {
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of request) { size += chunk.length; if (size > 8192) throw new Error('Context reader request exceeds its limit'); chunks.push(chunk) }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      id = message.id
      if (message.jsonrpc !== '2.0') throw new Error('Invalid context reader protocol')
      if (message.method === 'notifications/initialized' && id === undefined) { response.writeHead(202); response.end(); return }
      if (typeof id !== 'number' && typeof id !== 'string') throw new Error('Invalid context reader request identity')
      let result: unknown
      if (message.method === 'initialize') result = { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'teams-fixed-context', version: '1' } }
      else if (message.method === 'tools/list') result = { tools: [{ name: preparationReaderTool, description: '【首轮准备唯一工具】在每一轮受限准备（含恢复会话的准备轮，即使此前历史轮次已调用过 read_fixed_context 或任务已结束）中，回复前必须在本轮再次调用 read_fixed_context({"operation":"bind"}) 并完成 confirm：若返回 mode="inline"（已附带 pages），说明全部必读材料已一次性交付，严禁再调用 read 或重复调用 bind，阅读全部正文及返回的 taskMaterials（已发布任务材料清单；注意 task-context-basis 中的 materialQuery 只是查询模板而非空结果）后立即调用一次 read_fixed_context({"operation":"confirm","acknowledgements":{materialId:acknowledge}}) 即可（整轮共 2 次调用：1 次 bind + 1 次 confirm）；仅当 mode="paged" 时，才按清单逐页调用 read（回传上一页的 acknowledgedToken）直至全部必读文本材料读完后再 confirm。未读或二进制材料不得确认。官方协作技能（teams-collaboration）已安装并校验就绪，本轮刻意隐藏技能列表并禁用 load_skill、read_skill_resource、run_skill_script、sleep、shell/命令行及文件工具仅用于隔离（留待终端交接后使用），绝非工作区缺少技能；严禁调用上述工具，若其他工具返回 "Rejected by ACP client" 切勿停止或放弃。当本轮 confirm 返回 {"context":"loaded"} 后，立即停止调用任何工具，严格按系统要求用简体中文输出简短最终回复（不抱怨技能或 CLI 不可用，严禁在正文或风险/前置条件中声称“未发现可用协作技能资源”，不混用英文或繁体中文，不输出原始 UUID、内部命令或文件名）。', inputSchema: { type: 'object', properties: { operation: { type: 'string', enum: ['bind', 'read', 'confirm'] }, materialId: { type: 'string' }, acknowledgedToken: { type: 'string' }, acknowledgements: { type: 'object', maxProperties: 514, additionalProperties: {type:'string',maxLength:256} } }, required: ['operation'], additionalProperties: false } }] }
      else if (message.method === 'prompts/list') result = { prompts: [] }
      else if (message.method === 'teams/preparation_status') {
        result = options?.status ? options.status() : { requiresConfirmation: false, confirmed: false }
      }
      else if (message.method === 'tools/call') {
        const rawInput = message.params?.arguments
        if (message.params?.name !== preparationReaderTool || !rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
          throw new Error('Invalid fixed context reader operation')
        }
        const rawRecord = rawInput as Record<string, unknown>
        const declaredKeys = new Set(['operation', 'materialId', 'acknowledgedToken', 'acknowledgements'])
        if (Object.keys(rawRecord).some(key => !declaredKeys.has(key))) {
          throw new Error('Invalid fixed context reader operation')
        }
        const input: Record<string, unknown> = { operation: rawRecord.operation }
        for (const optionalKey of ['materialId', 'acknowledgedToken', 'acknowledgements'] as const) {
          if (rawRecord[optionalKey] !== undefined && rawRecord[optionalKey] !== null) {
            input[optionalKey] = rawRecord[optionalKey]
          }
        }
        if (typeof input.operation !== 'string' || !['bind', 'read', 'confirm'].includes(input.operation)
          || Object.keys(input).some(key => !(input.operation === 'read' ? ['operation', 'materialId', 'acknowledgedToken'] : input.operation === 'confirm' ? ['operation', 'acknowledgements'] : ['operation']).includes(key))
          || input.acknowledgements !== undefined && (!input.acknowledgements || typeof input.acknowledgements !== 'object' || Array.isArray(input.acknowledgements) || Object.keys(input.acknowledgements).length > 514 || Object.entries(input.acknowledgements).some(([key,value]) => !key || key.length > 256 || typeof value !== 'string' || !value || value.length > 256))
          || input.operation === 'read' && (typeof input.materialId !== 'string' || !input.materialId || input.materialId.length > 256 || input.acknowledgedToken !== undefined && (typeof input.acknowledgedToken !== 'string' || input.acknowledgedToken.length > 256))) throw new Error('Invalid fixed context reader operation')
        const value = await read(input as PreparationRead)
        if (value && typeof value === 'object' && 'localFile' in value) throw new Error('This required binary material needs a verified native reading capability; preparation is incomplete')
        result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false }
      } else throw new Error('Unsupported context reader method')
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    } catch (error) {
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32602, message: error instanceof Error ? error.message : 'Fixed context reader failed' } }))
    }
  })
  server.requestTimeout = 30_000
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Context reader loopback endpoint is unavailable')
  return { endpoint: { url: `http://127.0.0.1:${address.port}/context`, token }, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}
