// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export { chmod, copyFile, createHash, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile }

export const execute = promisify(execFile)
