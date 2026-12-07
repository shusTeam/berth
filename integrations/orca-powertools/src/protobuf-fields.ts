// Antigravity 会话库里的 protobuf 片段只需按字段号取值；这里是不依赖 schema 的最小解码器。

export type PbFields = Map<number, Array<number | Buffer>>

export function readVarint(bytes: Buffer, offset: number): { value: bigint; next: number } {
  let value = 0n
  for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
    const byte = bytes[offset++]
    value |= BigInt(byte & 127) << shift
    if (!(byte & 128)) return { value, next: offset }
  }
  throw new Error('varint')
}

export function pbFields(bytes: Buffer): PbFields {
  const out = new Map<number, Array<number | Buffer>>()
  let off = 0
  const varint = (): bigint => {
    const { value, next } = readVarint(bytes, off)
    off = next
    return value
  }
  while (off < bytes.length) {
    const k = Number(varint())
    const num = k >>> 3
    const wire = k & 7
    if (!num) break
    let v: number | Buffer
    if (wire === 0) v = Number(BigInt.asIntN(64, varint()))
    else if (wire === 1 || wire === 2 || wire === 5) {
      const len = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4
      if (len < 0 || off + len > bytes.length) break
      v = bytes.subarray(off, off + len)
      off += len
    } else break
    const arr = out.get(num) ?? []
    arr.push(v)
    out.set(num, arr)
  }
  return out
}

export const pbFirstNum = (m: PbFields, n: number, fb = 0): number => {
  const v = m.get(n)?.[0]
  return typeof v === 'number' ? v : fb
}
export const pbNested = (m: PbFields, n: number): PbFields => {
  const v = m.get(n)?.[0]
  return v instanceof Buffer ? pbFields(v) : new Map()
}
export const pbStr = (m: PbFields, n: number): string => {
  const v = m.get(n)?.[0]
  return v instanceof Buffer ? v.toString('utf8') : ''
}
export const pbMs = (m: PbFields, n: number): number | undefined => {
  const v = m.get(n)?.[0]
  if (!(v instanceof Buffer)) return undefined
  const sub = pbFields(v)
  return pbFirstNum(sub, 1, 0) * 1000 + pbFirstNum(sub, 2, 0) / 1e6
}

export function pbTimestampMs(fields: PbFields, field: number): number | undefined {
  const timestamp = pbNested(fields, field)
  const seconds = pbFirstNum(timestamp, 1)
  const nanos = pbFirstNum(timestamp, 2)
  return seconds > 1_000_000_000 && nanos >= 0 && nanos < 1e9
    ? Math.round(seconds * 1000 + nanos / 1e6)
    : undefined
}

export function pbStepIndices(fields: PbFields): number[] {
  const indices: number[] = []
  for (const part of fields.get(2) ?? []) {
    if (typeof part === 'number') indices.push(part)
    else {
      for (let offset = 0; offset < part.length;) {
        const { value, next } = readVarint(part, offset)
        indices.push(Number(value))
        offset = next
      }
    }
  }
  return indices.filter((index) => Number.isSafeInteger(index) && index >= 0)
}
