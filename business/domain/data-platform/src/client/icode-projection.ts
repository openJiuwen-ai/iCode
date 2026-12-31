// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

type Path = Array<string | number>
export interface IcodeJsonRange { start: number; end: number }
export interface IcodeJsonObserver {
  scalar?(path: ReadonlyArray<string | number>, value: unknown, range: IcodeJsonRange, detail: { overflow: boolean; stringHasText: boolean }): void
  containerStart?(path: ReadonlyArray<string | number>, kind: 'object' | 'array', start: number): void
  containerEnd?(path: ReadonlyArray<string | number>, kind: 'object' | 'array', range: IcodeJsonRange, count: number): void
  scalarLimit?(path: ReadonlyArray<string | number>): number | undefined
}
type Frame = { kind: 'object' | 'array'; path: Path; phase: 'key' | 'colon' | 'value' | 'comma'; key?: string; count: number; keys: Set<string>; keyBytes: number; empty: boolean; start: number }
function fail(message = 'invalid JSON'): never { throw new Error(`session-projection: ${message}`) }
const selected = (p: Path) => p[0] === 'meta' || p[0] === 'session_checkpoint_id' || p[0] === 'state' && (p.length === 2 && ['turn_counter', 'total_session_tokens'].includes(String(p[1])) || ['chrys_mutations', 'chrys_trajectory'].includes(String(p[1])))
const nativeWhitespace = new Set([9, 10, 11, 12, 13, 28, 29, 30, 31, 32, 133, 160, 5760,
  8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288])
const hasNativeText = (value: string) => {
  for (const character of value) if (!nativeWhitespace.has(character.charCodeAt(0))) return true
  return false
}
export class IcodeJsonProjection {
  constructor(private readonly prefix: string[] = [], private readonly collectRanges = false, private readonly requireNative = true, private readonly observer?: IcodeJsonObserver) {}
  private position = 0
  private importable = true
  nativeCompatible() { return this.importable && ['meta', 'state', 'state.messages', 'state.compressed_msgs'].every(key => this.containers.has(key)) }
  private unsupported(message: string) { this.importable = false; if (this.requireNative) fail(message) }
  readonly messageRanges: Array<{ start: number; end: number }> = []
  private normalized(path: Path): Path { return this.prefix.length ? this.prefix.every((part, i) => path[i] === part) ? path.slice(this.prefix.length) : ['_outside'] : path }
  private frames: Frame[] = []
  private root = false
  private retained = 0
  private activeKeyBytes = 0
  private containers = new Set<string>()
  private lex?: { kind: 'string' | 'primitive'; max: number; raw: string; overflow: boolean; escaped: boolean; unicode: number; unicodeText: string; path: Path; key: boolean; start: number; stringHasText: boolean }
  readonly document: Record<string, unknown> = {}
  earliest?: string
  private path(): Path { const p = this.frames.at(-1); return p ? [...p.path, p.kind === 'array' ? p.count : p.key!] : [] }
  private expecting() { const p = this.frames.at(-1); if (p ? p.phase !== 'value' : this.root) fail() }
  private accepted() { const p = this.frames.at(-1); if (p) { p.phase = 'comma'; p.count++; p.empty = false } else this.root = true }
  private put(path: Path, value: unknown) {
    path = this.normalized(path)
    if (!path.length || !selected(path)) return
    let parent: Record<string | number, unknown> = this.document
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i]!
      if (!Object.hasOwn(parent, key)) parent[key] = typeof path[i + 1] === 'number' ? [] : Object.create(null)
      parent = parent[key] as Record<string | number, unknown>
    }
    parent[path.at(-1)!] = value
    this.retained += 32 + (typeof value === 'string' ? value.length * 2 : 16)
    if (this.retained > 32 * 1024 * 1024) fail('metadata exceeds 32 MiB budget')
  }
  private endToken(end = this.position) {
    const t = this.lex!; this.lex = undefined
    if (t.escaped || t.unicode) fail()
    let value: unknown
    if (t.kind === 'primitive') {
      if (!/^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(t.raw)) fail()
      value = JSON.parse(t.raw)
      if (typeof value === 'number' && !Number.isFinite(value)) fail()
    } else value = t.overflow ? undefined : JSON.parse(t.raw + '"')
    if (t.key) {
      const p = this.frames.at(-1)!
      if (typeof value !== 'string' || p.keys.has(value) || p.keys.size >= 100000) fail('duplicate or excessive keys')
      const parent = this.normalized(p.path)
      if (!parent.length && !['meta', 'state', 'session_checkpoint_id'].includes(value)) this.unsupported('unknown required native state field')
      const keyBytes = 32 + value.length * 2
      if (this.activeKeyBytes + keyBytes > 4 * 1024 * 1024) fail('active object keys exceed budget')
      this.activeKeyBytes += keyBytes; p.keyBytes += keyBytes
      p.keys.add(value); p.key = value; p.phase = 'colon'
    } else {
      if (selected(this.normalized(t.path)) && t.overflow) fail('metadata scalar exceeds budget')
      const path = this.normalized(t.path)
      this.observer?.scalar?.(path, value, { start: t.start, end }, { overflow: t.overflow, stringHasText: t.stringHasText })
      const inMessage = path[0] === 'state' && ['messages', 'compressed_msgs'].includes(String(path[1]))
      if (inMessage && path.at(-1) === 'type' && path.at(-3) === 'messages' && value !== 'message') this.unsupported('invalid native message type')
      if (inMessage && path.at(-1) === 'uri' && path.at(-3) === 'contents' && !(typeof value === 'string' && value.startsWith('data:') || t.overflow && t.raw.startsWith('"data:'))) this.unsupported('external content is not included in snapshot')
      if (inMessage && path.at(-1) === 'type' && ['contents', 'inputs', 'outputs', 'items'].includes(String(path.at(-3))) && !['text', 'text_reasoning', 'function_call', 'function_result', 'usage', 'error', 'data'].includes(String(value))) this.unsupported('unsupported required content variant')
      this.put(t.path, value)
      if (path.at(-1) === '_chrys_created_at' && path.at(-2) === 'additional_properties' && (path.length === 5 && path[0] === 'state' && path[1] === 'messages' || path.length === 7 && path[0] === 'state' && path[1] === 'compressed_msgs' && path[3] === 'messages') && typeof value === 'string' && (this.earliest === undefined || value < this.earliest)) this.earliest = value
      this.accepted()
    }
  }
  write(text: string) {
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!, t = this.lex, start = this.position
      if (this.collectRanges || this.observer) { const code = c.charCodeAt(0); this.position += code < 128 ? 1 : code < 2048 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : code >= 0xdc00 && code <= 0xdfff ? 0 : 3 }
      if (t) {
        if (t.kind === 'string' && t.overflow && !t.escaped && !t.unicode) {
          const special = /["\\\p{Cc}]/gu; special.lastIndex = i
          const end = special.exec(text)?.index ?? text.length
          if (end > i) { const part = text.slice(i, end); if (this.collectRanges || this.observer) this.position = start + Buffer.byteLength(part); if (this.observer && hasNativeText(part)) t.stringHasText = true; i = end - 1; continue }
        }
        if (t.kind === 'primitive') { if (/[\s,\]}]/.test(c)) { this.endToken(start); i--; this.position = start; continue }; if (t.raw.length >= 128) fail(); t.raw += c; continue }
        if (t.unicode) { if (!/[0-9a-fA-F]/.test(c)) fail(); t.unicodeText += c; t.unicode--; if (!t.unicode && hasNativeText(String.fromCharCode(Number.parseInt(t.unicodeText, 16)))) t.stringHasText = true }
        else if (t.escaped) { if (!/^["\\/bfnrtu]$/.test(c)) fail(); t.escaped = false; if (c === 'u') { t.unicode = 4; t.unicodeText = '' } else if (!['f', 'n', 'r', 't'].includes(c)) t.stringHasText = true }
        else if (c === '"') { this.endToken(); continue }
        else if (c === '\\') t.escaped = true
        else if (c.charCodeAt(0) < 32) fail()
        else if (hasNativeText(c)) t.stringHasText = true
        if (t.raw.length < t.max) t.raw += c
        else { t.overflow = true; if (t.key) fail() }
        continue
      }
      if (/[ \t\r\n]/.test(c)) continue
      const p = this.frames.at(-1)
      if (c === '}' || c === ']') { if (!p || p.kind !== (c === '}' ? 'object' : 'array') || !(p.phase === 'comma' || p.empty && p.phase === (p.kind === 'object' ? 'key' : 'value'))) fail(); this.frames.pop(); this.activeKeyBytes -= p.keyBytes; const path = this.normalized(p.path); if (this.collectRanges && path.length === 3 && path[0] === 'state' && path[1] === 'messages') { if (this.messageRanges.length >= 1000000) fail('message range budget exceeded'); this.messageRanges.push({ start: p.start, end: this.position }) }; this.observer?.containerEnd?.(path, p.kind, { start: p.start, end: this.position }, p.count); this.accepted(); continue }
      if (c === ',') { if (!p || p.phase !== 'comma') fail(); p.phase = p.kind === 'object' ? 'key' : 'value'; continue }
      if (c === ':') { if (!p || p.kind !== 'object' || p.phase !== 'colon') fail(); p.phase = 'value'; continue }
      if (c === '"') { const key = p?.kind === 'object' && p.phase === 'key'; if (!key) this.expecting(); const path = this.path(), limit = this.observer?.scalarLimit?.(this.normalized(path)); if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 65536)) fail('invalid observer scalar budget'); this.lex = { kind: 'string', max: key || selected(this.normalized(path)) || ['uri', 'type', '_chrys_created_at'].includes(String(path.at(-1))) ? 65536 : limit ?? 256, raw: '"', overflow: false, escaped: false, unicode: 0, unicodeText: '', path, key, start, stringHasText: false }; continue }
      this.expecting()
      if (c === '{' || c === '[') { const path = this.path(), kind = c === '{' ? 'object' : 'array'; if (!path.length && kind !== 'object' || this.frames.length >= 64) fail(); if (['meta', 'state'].includes(this.normalized(path).join('.')) && kind !== 'object' || ['state.messages', 'state.compressed_msgs'].includes(this.normalized(path).join('.')) && kind !== 'array') this.unsupported('invalid native container'); if (['meta', 'state', 'state.messages', 'state.compressed_msgs'].includes(this.normalized(path).join('.'))) this.containers.add(this.normalized(path).join('.')); this.put(path, kind === 'array' ? [] : Object.create(null)); this.observer?.containerStart?.(this.normalized(path), kind, start); this.frames.push({ kind, path, phase: kind === 'object' ? 'key' : 'value', count: 0, keys: new Set(), keyBytes: 0, empty: true, start }); continue }
      this.lex = { kind: 'primitive', max: 128, raw: c, overflow: false, escaped: false, unicode: 0, unicodeText: '', path: this.path(), key: false, start, stringHasText: false }
    }
  }
  finish() {
    if (this.lex?.kind === 'primitive') this.endToken()
    if (this.lex || this.frames.length || !this.root) fail('incomplete JSON')
    if (this.requireNative && !this.nativeCompatible()) fail('native state containers missing')
    return this.document
  }
}
