// 本地费用估算用的内置价格快照（美元 / 每百万 token，按公开 API 标准单价）。
// 只用于看板估算，不代表订阅或网关的实付账单；查不到价格的模型一律返回 null，界面显示「未知」。

export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  /** 缓存写入单价；缺省时按输入单价计。 */
  cacheWrite?: number
}

export interface PricedUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export const PRICING_VERIFIED_AT = '2026-12-06'

const anthropic = (input: number, output: number, cacheRead = input / 10): ModelPrice =>
  ({ input, output, cacheRead, cacheWrite: input * 1.25 })

// 键为规范化后的模型名前缀（小写、版本号中的点改为连字符）；按最长前缀匹配。
const PRICES: Record<string, ModelPrice> = {
  // Anthropic
  'claude-opus-4-8': anthropic(5, 25),
  'claude-opus-4-7': anthropic(5, 25),
  'claude-opus-4-6': anthropic(5, 25),
  'claude-opus-4-5': anthropic(5, 25),
  'claude-opus-4-1': anthropic(15, 75),
  'claude-opus-4': anthropic(15, 75),
  'claude-sonnet-4-6': anthropic(3, 15),
  'claude-sonnet-4-5': anthropic(3, 15),
  'claude-sonnet-4': anthropic(3, 15),
  'claude-3-7-sonnet': anthropic(3, 15),
  'claude-3-5-sonnet': anthropic(3, 15),
  'claude-haiku-4-5': anthropic(1, 5),
  'claude-3-5-haiku': anthropic(0.8, 4),
  // OpenAI（缓存写入不单独计费）
  'gpt-5-2': { input: 1.75, output: 14, cacheRead: 0.175 },
  'gpt-5-1-codex-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-5-1': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-codex-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-4-1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4-1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275 },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55 },
  'o3': { input: 2, output: 8, cacheRead: 0.5 },
  // Google
  'gemini-3-pro': { input: 2, output: 12, cacheRead: 0.2 },
  'gemini-3-flash': { input: 0.5, output: 3, cacheRead: 0.05 },
  'gemini-2-5-pro': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gemini-2-5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01 },
  'gemini-2-5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03 },
  // DeepSeek
  'deepseek-chat': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-reasoner': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-v3': { input: 0.28, output: 0.42, cacheRead: 0.028 }
}

const PREFIXES = Object.keys(PRICES).sort((a, b) => b.length - a.length)

/** 规范化模型名：去掉网关前缀、括号/方括号注记、日期分隔符，版本号中的点改为连字符。 */
export function normalizeModelName(name: string): string {
  const raw = String(name ?? '').trim().toLowerCase()
  return raw
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/^.*\//, '')
    .replace(/^(?:[a-z]{2}\.)?anthropic\./, '')
    .replace(/(\d)\.(?=\d)/g, '$1-')
    .replace(/[\s_@:]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

export function findModelPrice(model: string): ModelPrice | null {
  const key = normalizeModelName(model)
  if (!key) return null
  for (const prefix of PREFIXES) {
    if (key === prefix) return PRICES[prefix]
    if (!key.startsWith(prefix + '-')) continue
    // 紧跟 1～2 位数字说明是另一个小版本（如 claude-opus-4 之后的 -7），不能套用旧价格
    if (/^\d{1,2}(?:-|$)/.test(key.slice(prefix.length + 1))) continue
    return PRICES[prefix]
  }
  return null
}

/** 估算单次或累计用量的美元费用；查不到价格返回 null（绝不返回 0 冒充）。 */
export function estimateCostUsd(model: string, usage: PricedUsage): number | null {
  const price = findModelPrice(model)
  if (!price) return null
  const n = (value: number) => Number.isFinite(value) && value > 0 ? value : 0
  const cost = (n(usage.inputTokens) * price.input + n(usage.outputTokens) * price.output +
    n(usage.cacheReadTokens) * price.cacheRead + n(usage.cacheWriteTokens) * (price.cacheWrite ?? price.input)) / 1e6
  return Number.isFinite(cost) ? cost : null
}
