// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function portableSkillPart(value: string): boolean {
  if (value.length > 128 || !/^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/.test(value)) return false
  return !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i.test(value.split('.')[0])
}

export const portableSkillPath = (value: string): boolean => value.split('/').every(portableSkillPart)

const pathBytes = new TextEncoder()
export function compareSkillPaths(a: { path: string }, b: { path: string }) {
  const left = pathBytes.encode(a.path), right = pathBytes.encode(b.path)
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = left[index]! - right[index]!
    if (difference) return difference
  }
  return left.length - right.length
}
export const extendedSkillPaths = (files: readonly { path: string }[]) => files.some(file => !portableSkillPath(file.path))

export const reservedSkillPart = (value: string): boolean =>
  /^(?:\.teams-resource\.json|\.teams-builtin-skill\.json|\.teams-.+\.lock)$/i.test(value)

function validSkillPart(value: string): boolean {
  return value.length <= 128 && /^[A-Za-z0-9_\p{Script=Han}](?:[A-Za-z0-9._ \p{Script=Han}-]*[A-Za-z0-9_\p{Script=Han}-])?$/u.test(value)
    && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i.test(value.split('.')[0].trimEnd())
}

export const skillDirectoryPartV2 = (value: string): boolean => validSkillPart(value)

export const skillFilePartV2 = (value: string): boolean => value.startsWith('.')
  ? value.length <= 128 && !reservedSkillPart(value) && validSkillPart(value.slice(1))
  : validSkillPart(value)

export function skillPathV2(value: string): boolean {
  const parts = value.split('/')
  return skillFilePartV2(parts.pop()!) && parts.every(skillDirectoryPartV2)
}

export function checkSkillPathsV2(paths: Iterable<string>): void {
  const files = new Set<string>(), directories = new Map<string, string>()
  for (const path of paths) {
    if (!skillPathV2(path)) throw new Error('Skill 文件路径无效：' + path)
    const key = path.toLowerCase()
    if (files.has(key) || directories.has(key)) throw new Error('Skill 文件路径冲突：' + path)
    files.add(key)
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      const directory = path.slice(0, i), parent = directory.toLowerCase()
      if (files.has(parent) || directories.has(parent) && directories.get(parent) !== directory) {
        throw new Error('Skill 目录路径冲突：' + directory)
      }
      directories.set(parent, directory)
    }
  }
}
