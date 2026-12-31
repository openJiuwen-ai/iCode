// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const picomatch = require('picomatch/posix')

exports.minimatch = function matchPackage(name, pattern, options) {
  if (options?.nocase !== true || Object.keys(options).length !== 1) throw new TypeError('Unexpected Verdaccio matcher options')
  if (!/^[a-zA-Z0-9@_.*?/-]+$/.test(pattern)) throw new TypeError('Unsupported Verdaccio package pattern')
  const matcher = picomatch.makeRe(pattern, { flags: 'is', strictSlashes: true, debug: true })
  return matcher.test(name.replace(/\/+/g, '/').replace(/\/$/, ''))
}
