// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

'use strict'

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
exports.checkedPublicationEvidenceRef = (value, registry) => {
  if (!value || Object.keys(value).sort().join() !== 'reference,sha256' || !digest(value.sha256)
    || value.reference?.name !== `@icode-teams/installation-catalog-record-${value.sha256}` || value.reference.version !== '1.0.0'
    || value.reference.releaseFormat !== 2 || value.reference.registry !== registry) throw new Error('invalid publication evidence reference')
  return value
}
