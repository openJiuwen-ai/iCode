// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { encode, encodePax } from 'tar-stream/headers.js'

const types = {
  File: 'file', Directory: 'directory', Link: 'link', SymbolicLink: 'symlink', FIFO: 'fifo',
  NextFileHasLongPath: 'gnu-long-path', Pax: 'pax-header',
}

export function tarHeader(options: { path: string; size?: number; type?: keyof typeof types; linkpath?: string; mode?: number }) {
  const header = encode({
    name: options.path, size: options.size ?? 0, type: types[options.type ?? 'File'], linkname: options.linkpath,
    uid: 0, gid: 0, mtime: new Date(0), mode: options.mode ?? 0o644,
  })
  if (!header) throw new Error('fixture requires an explicit PAX header')
  if (options.type === 'NextFileHasLongPath') {
    header[156] = 76
    header.fill(32, 148, 156)
    const checksum = header.reduce((sum, byte) => sum + byte, 0)
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  }
  return header
}

export function paxPath(name: string) {
  const data = encodePax({ name })
  return Buffer.concat([tarHeader({ path: 'PaxHeader', size: data.length, type: 'Pax' }), data, Buffer.alloc((512 - data.length % 512) % 512)])
}
