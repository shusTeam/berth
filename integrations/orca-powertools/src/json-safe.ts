export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

export type StrictJsonLog = (message: string) => void

const MAX_LOGGED_PATHS = 8

// 把值清洗成严格 JSON：NaN/Infinity → null，对象内 undefined 键删除，数组内 undefined → null，
// 并把被清洗的路径交给可选 log 回调；bigint、函数、非普通对象、循环引用与根值 undefined 属于编程错误，仍抛 TypeError。
function sanitizeStrictJsonNode(value: unknown, trail: string, seen: WeakSet<object>, coerced: string[]): JsonValue {
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value as string | boolean
  if (t === 'number') {
    if (Number.isFinite(value)) return value as number
    coerced.push(`${trail}(${String(value)})`)
    return null
  }
  if (t !== 'object') {
    throw new TypeError(`Cannot serialize ${t} to strict JSON at ${trail}`)
  }
  const obj = value as object
  if (seen.has(obj)) {
    throw new TypeError(`Cannot serialize circular reference to strict JSON at ${trail}`)
  }
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      const out: JsonValue[] = []
      for (let i = 0; i < obj.length; i += 1) {
        const item: unknown = obj[i]
        if (item === undefined) {
          coerced.push(`${trail}[${i}](undefined)`)
          out.push(null)
        } else {
          out.push(sanitizeStrictJsonNode(item, `${trail}[${i}]`, seen, coerced))
        }
      }
      return out
    }
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`Cannot serialize non-plain object (${obj.constructor?.name || 'object'}) to strict JSON at ${trail}`)
    }
    const out: { [key: string]: JsonValue } = {}
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue
      out[k] = sanitizeStrictJsonNode(v, `${trail}.${k}`, seen, coerced)
    }
    return out
  } finally {
    seen.delete(obj)
  }
}

export function toStrictJson<T>(value: T, log?: StrictJsonLog): T {
  if (value === undefined) {
    throw new TypeError('Cannot serialize undefined to strict JSON at $')
  }
  const coerced: string[] = []
  const clean = sanitizeStrictJsonNode(value, '$', new WeakSet(), coerced)
  if (coerced.length > 0 && log) {
    const shown = coerced.slice(0, MAX_LOGGED_PATHS).join(', ')
    const more = coerced.length > MAX_LOGGED_PATHS ? ` 等 ${coerced.length} 处` : ''
    log(`严格 JSON 已清洗非法值: ${shown}${more}`)
  }
  return clean as T
}

export function assertStrictJson(value: unknown, trail = '$'): void {
  if (value === null) return
  if (value === undefined) {
    throw new Error(`Strict JSON violation at ${trail}: unexpected undefined value`)
  }
  const t = typeof value
  if (t === 'string' || t === 'boolean') return
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Strict JSON violation at ${trail}: non-finite number`)
    }
    return
  }
  if (t !== 'object') {
    throw new Error(`Strict JSON violation at ${trail}: unsupported type ${t}`)
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertStrictJson(value[i], `${trail}[${i}]`)
    }
    return
  }
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) {
      throw new Error(`Strict JSON violation at ${trail}.${k}: property value is undefined`)
    }
    assertStrictJson(v, `${trail}.${k}`)
  }
}
