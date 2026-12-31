// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { boolYaml11Tag, floatYaml11Tag, intYaml11Tag, load, NOT_RESOLVED, YAML11_SCHEMA } from 'js-yaml'

const integer = /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/
const floating = /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/
const schema = YAML11_SCHEMA.withTags(
  { ...boolYaml11Tag, resolve: (source, explicit, tag) => /^[yYnN]$/.test(source) ? NOT_RESOLVED : boolYaml11Tag.resolve(source, explicit, tag) },
  { ...intYaml11Tag, resolve: (source, explicit, tag) => !explicit && !integer.test(source) ? NOT_RESOLVED : intYaml11Tag.resolve(source, explicit, tag) },
  { ...floatYaml11Tag, resolve: (source, explicit, tag) => !explicit && !floating.test(source) ? NOT_RESOLVED : floatYaml11Tag.resolve(source, explicit, tag) },
)

export function loadChrysYaml(content: string): unknown {
  return load(content.replace(/^\uFEFF/, ''), { schema, json: true })
}
