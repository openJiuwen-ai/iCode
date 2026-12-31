// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PiCommandConfig {
  command?: string
  script?: string
}

export interface PiCommand {
  command: string
  args: string[]
}

export function resolvePiCommand(config: PiCommandConfig = {}, environment: NodeJS.ProcessEnv = process.env): PiCommand {
  const command = config.command ?? environment.ICODE_PI_COMMAND
  const script = config.script ?? environment.ICODE_PI_SCRIPT
  if (command && script) throw new Error('Configure either ICODE_PI_COMMAND or ICODE_PI_SCRIPT, not both')
  if (script) return { command: process.execPath, args: [script] }
  return { command: command ?? 'pi', args: [] }
}
