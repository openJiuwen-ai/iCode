// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const builtinTaskTypeVersions = [
  { id: 'default', revision: 1, name: '普通任务', template: { id: 'builtin.task.default', version: '1.0.0', manifestSha256: '699fdc4db56a4055eadac14b94118e69632aecf916369788569b0436d5426330' } },
  { id: 'feature', revision: 1, name: '功能开发', template: { id: 'builtin.task.feature', version: '1.0.0', manifestSha256: 'ba19292a5236e8adf565615f928b9ddbffa72941710d7f4f1c026c519fc1c4e2' } },
  { id: 'bug', revision: 1, name: '问题修复', template: { id: 'builtin.task.bug', version: '1.0.0', manifestSha256: '6ce514d4ec0ada49c420c7396662ec0d20e5d88a53bbd4205bc09b765a0bcf8f' } },
  { id: 'feature', revision: 2, name: '功能开发', template: { id: 'builtin.task.feature', version: '1.1.0', manifestSha256: '4eca89455cd0eb73c576926755c8b894109d832d2c107ef405745b2b1870db9c' } },
  { id: 'bug', revision: 2, name: '问题修复', template: { id: 'builtin.task.bug', version: '1.1.0', manifestSha256: '18d6378267bc18ac15c09c1ab0cc76c33c225d09ddd73c9513d70bf5824c78e3' } },
  { id: 'default', revision: 2, name: '普通任务', template: { id: 'builtin.task.default', version: '2.0.0', manifestSha256: 'b367e0ec8b1082f1ce87e0f8fc23452dbb12b1dea5047c7c9144393dd328ce1d' } },
  { id: 'feature', revision: 3, name: '功能开发', template: { id: 'builtin.task.feature', version: '2.0.0', manifestSha256: '0d0a3d6c1e6af75b9bac42f8deee578aac5dae0829da8b02ded25aa96329a25a' } },
  { id: 'feature', revision: 4, name: '功能开发', template: { id: 'builtin.task.feature', version: '2.1.0', manifestSha256: 'e06b2d7c2f2a3fc28479234cf3e616c141e2a8adf5632da68e3fda99fb1dd260' } },
  { id: 'bug', revision: 3, name: '问题修复', template: { id: 'builtin.task.bug', version: '2.0.0', manifestSha256: '7839e241d4800fcff21dad1c7297d40d4d456c460f7ba517252da09a7c86f00f' } },
  { id: 'default', revision: 3, name: '通用任务', template: { id: 'builtin.task.default', version: '3.0.0', manifestSha256: '26b882012b0edff471877548886bba20626f0588451992a4402994a0382fc9df' } },
  { id: 'feature', revision: 5, name: '功能开发', template: { id: 'builtin.task.feature', version: '3.0.0', manifestSha256: 'a71506cbbc27ad1d62685119eaaa25426bc98095fb09530ace44bcf82ed9e82e' } },
  { id: 'bug', revision: 4, name: '问题修复', template: { id: 'builtin.task.bug', version: '3.0.0', manifestSha256: '5de99117b98c8d927533c2076099045d0a6bbc0ec829f5e9cf50b24cf745d7df' } },
] as const

export const defaultTaskTypes = builtinTaskTypeVersions.filter(item => !builtinTaskTypeVersions.some(next => next.id === item.id && next.revision > item.revision))
