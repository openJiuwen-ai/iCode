// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

function checkDimensions(width: number, height: number) {
  if (width <= 0 || height <= 0 || width * height > 16_000_000) throw new Error('图片尺寸无效或超过 1600 万像素')
  return width * height
}
export function checkImage(bytes: Uint8Array, mime: string) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (n: number) => String.fromCharCode(...bytes.subarray(n, n + 4))
  if (bytes.length < 24) throw new Error('图片不完整')
  if (mime === 'image/png' && v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a && tag(12) === 'IHDR') {
    for (let i = 8; i + 12 <= bytes.length; i += 12 + v.getUint32(i)) {
      if (tag(i + 4) === 'acTL') throw new Error('暂不支持动图')
      if (tag(i + 4) === 'IDAT') return checkDimensions(v.getUint32(16), v.getUint32(20))
    }
  }
  if (mime === 'image/jpeg' && v.getUint16(0) === 0xffd8) {
    for (let i = 2; i + 9 <= bytes.length && bytes[i] === 255;) {
      const marker = bytes[i + 1]
      if (marker === 255) { i++; continue }
      if ([192, 193, 194].includes(marker)) return checkDimensions(v.getUint16(i + 7), v.getUint16(i + 5))
      if (marker === 218) break
      i += 2 + v.getUint16(i + 2)
    }
  }
  if (mime === 'image/webp' && tag(0) === 'RIFF' && tag(8) === 'WEBP' && bytes.length >= 30) {
    if (tag(12) === 'VP8X' && !(bytes[20] & 2)) {
      const width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1
      const height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1
      return checkDimensions(width, height)
    }
    if (tag(12) === 'VP8 ') return checkDimensions(v.getUint16(26, true) & 16383, v.getUint16(28, true) & 16383)
    if (tag(12) === 'VP8L') return checkDimensions((v.getUint16(21, true) & 16383) + 1, ((v.getUint32(21, true) >>> 14) & 16383) + 1)
  }
  throw new Error('图片格式不匹配或不受支持')
}

export function embeddedImageValidator() {
  let imageBytes = 0, pixels = 0
  return (source: string) => {
    const data = /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/]+=*)$/i.exec(source)
    if (!data) return false
    imageBytes += data[2].length
    if (imageBytes > 6_000_000) throw new Error('内嵌图片过大')
    pixels += checkImage(Uint8Array.from(atob(data[2]), x => x.charCodeAt(0)), data[1].toLowerCase())
    if (pixels > 16_000_000) throw new Error('内嵌图片累计超过 1600 万像素')
    return true
  }
}
