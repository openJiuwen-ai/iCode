// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const reservedSchema = /^(public|information_schema|service_host|pg_.*)$/
const schemaName = /^[a-z][a-z0-9_]{0,62}$/

export function checkedPluginSchema(schema: string): string {
  if (!schemaName.test(schema) || reservedSchema.test(schema)) throw new Error(`invalid plugin database schema: ${schema}`)
  return schema
}
