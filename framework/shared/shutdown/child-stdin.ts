// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface ChildStdinWritable {
  readonly writableEnded?: boolean
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): this
  end(chunk?: string | Uint8Array, encoding?: BufferEncoding): this
}

export interface EndChildStdinOptions {
  encoding?: BufferEncoding
  onError: (error: NodeJS.ErrnoException) => void
  ignoreEpipe?: boolean
  ignoreCodes?: readonly string[]
}

export function endChildStdin(
  stdin: ChildStdinWritable | null | undefined,
  input: string | Uint8Array | undefined,
  options: EndChildStdinOptions,
): void {
  if (!stdin) return
  const ignoreEpipe = options.ignoreEpipe ?? true
  const ignoreCodes = options.ignoreCodes
  stdin.on('error', (error: NodeJS.ErrnoException) => {
    const code = error.code
    if (ignoreEpipe && code === 'EPIPE') return
    if (code && ignoreCodes?.includes(code)) return
    options.onError(error)
  })
  if (stdin.writableEnded) return
  const hasContent = typeof input === 'string'
    ? input.length > 0
    : input !== undefined && input.byteLength > 0
  if (!hasContent) {
    stdin.end()
    return
  }
  if (typeof input === 'string' && options.encoding !== undefined) {
    stdin.end(input, options.encoding)
    return
  }
  stdin.end(input)
}
