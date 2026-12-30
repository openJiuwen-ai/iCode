// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

exports.checkedPublicationTestExecutor = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'ref,sha'
    || typeof value.ref !== 'string' || !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value.ref)
    || value.ref.includes('..') || value.ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))
    || typeof value.sha !== 'string' || !/^[a-f0-9]{40}$/.test(value.sha)) throw new Error('TEST publication requires one exact executor branch ref and SHA')
  return value
}
