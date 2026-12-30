// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

module.exports = {
  forbidden: [],
  options: {
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    includeOnly: ['^src/', '^tools/', '^deploy/', '^tests/', '^examples/',
      '^business/', '^framework/', '^operations/', '^observability/', '^engineering/', '^console/', '^packages/'],
    exclude: {
      path: '(^|/)(node_modules|coverage|dist)(/|$)|^(?:business|framework|operations|observability|engineering|console)/tests/\\.[^/]+(/|$)',
    },
    doNotFollow: { dependencyTypes: ['npm', 'npm-dev', 'npm-optional', 'npm-peer', 'core'] },
  },
}
