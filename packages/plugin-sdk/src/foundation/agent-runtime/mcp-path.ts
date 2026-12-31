// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function portableMcpPath(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.split('/').every(part => part.length > 0 && part.length <= 180 && part !== '.' && part !== '..'
    && !/[<>:"\\|?*]/.test(part) && ![...part].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) && !/[. ]$/.test(part) && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(part))
}
