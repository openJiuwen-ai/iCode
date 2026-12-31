// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const words = new Intl.Segmenter('zh', {granularity:'word'})
export const queryTerms = (query?: string): string[] => [...new Set((query?.trim().toLowerCase().split(/\s+/u) ?? []).flatMap(term =>
  /^\p{Script=Han}+$/u.test(term) ? [...words.segment(term)].filter(part=>part.isWordLike).map(part=>part.segment) : [term]))]
export const queryMatch = (query: string | undefined, title: string, key?: string): 'exact-title' | 'exact-key' | 'keywords' | undefined => {
  if (query === undefined) return undefined
  const normalized = query.trim().toLowerCase()
  return normalized === title.trim().toLowerCase() ? 'exact-title' : key && normalized === key.toLowerCase() ? 'exact-key' : 'keywords'
}
export const containsTerms = (expression: string, parameter: number, db: {dialect:'postgres'|'sqlite'|'mysql'}) => {
  if (db.dialect==='mysql') return `NOT EXISTS (SELECT 1 FROM JSON_TABLE($${parameter},'$[*]' COLUMNS(term text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$')) terms WHERE instr(lower(${expression}),terms.term)=0)`
  if (db.dialect==='sqlite') return `NOT EXISTS (SELECT 1 FROM json_each($${parameter}) terms WHERE instr(lower(${expression}),terms.value)=0)`
  return `NOT EXISTS (SELECT 1 FROM unnest($${parameter}::text[]) AS term WHERE position(term in lower(${expression}))=0)`
}
