// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

function compareReleaseVersions(left, right) {
  const { parse, compare } = {
    parse(version) {
      const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/.exec(version)
      if (!match || match[4]?.split('.').some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) throw new Error(`invalid release version: ${version}`)
      return { core: match.slice(1, 4).map(value => BigInt(value)), pre: match[4]?.split('.') }
    },
    compare(x, y) { return x < y ? -1 : x > y ? 1 : 0 },
  }
  const a = parse(left), b = parse(right)
  for (let index = 0; index < 3; index++) {
    const difference = compare(a.core[index], b.core[index])
    if (difference) return difference
  }
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index], y = b.pre[index]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const numericX = /^\d+$/.test(x), numericY = /^\d+$/.test(y)
    const difference = numericX && numericY ? compare(BigInt(x), BigInt(y)) : numericX !== numericY ? numericX ? -1 : 1 : compare(x, y)
    if (difference) return difference
  }
  return 0
}

exports.compareReleaseVersions = compareReleaseVersions
