// Copyright (c) 2025 Verdaccio contributors
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict';

const { HTPasswd } = require('./htpasswd');

function createPlugin(config, params) {
  return new HTPasswd(config, params);
}

Object.defineProperty(exports, '__esModule', { value: true });
exports.HTPasswd = HTPasswd;
exports.default = createPlugin;
