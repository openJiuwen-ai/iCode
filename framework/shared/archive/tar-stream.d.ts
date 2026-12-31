// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

declare module 'tar-stream/headers.js' {
  interface Header {
    name: string
    size: number
    type: string
    mode: number
    mtime: Date
    linkname?: string | null
    uid: number
    gid: number
  }
  export function decode(block: Buffer, encoding: 'utf-8', allowUnknownFormat?: boolean): Header | null
  export function encode(header: Header): Buffer | null
  export function encodePax(header: { name: string }): Buffer
  export function decodeLongPath(bytes: Buffer, encoding: 'utf-8'): string
}

declare module 'tar-stream' {
  import type { Readable, Writable } from 'node:stream'
  import type { Header } from 'tar-stream/headers.js'

  interface Entry extends AsyncIterable<Buffer> {
    header: Header & { byteOffset: number }
  }
  export function extract(): Writable & AsyncIterable<Entry>
  export function pack(): Readable & {
    entry(header: Header): Writable
    finalize(): void
  }
}
