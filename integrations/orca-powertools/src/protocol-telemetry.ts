export interface QuotaWeeklyPace {
  dayIndex: number
  totalCycleDays: number
  expectedRemainingPercent: number
  deltaPercent: number
  status: 'untouched' | 'early' | 'surplus' | 'steady' | 'fast'
  dailyBudgetPercent: number
  projectedDaysLeft?: number
  willLastUntilReset?: boolean
  isFinalDay: boolean
}

export interface QuotaWindowPill {
  label: string
  remainingPercent: number
  usedPercent: number
  tone: 'ok' | 'warn' | 'danger'
  resetsAt?: number
  resetText?: string
  windowKind?: '5h' | 'weekly' | 'monthly' | 'other'
  pace?: QuotaWeeklyPace
}

export interface QuotaAccountCard {
  id: string
  name: string
  source: 'custom-api' | 'orca-official' | 'direct-harness' | 'magpie'
  routeRole?: string
  active: boolean
  kind: 'windows' | 'balance' | 'metered'
  windows: QuotaWindowPill[]
  balanceText?: string
  usageSummaryText?: string
  updatedAt: number
  error?: string
}

export interface ModelSpeedItem {
  model: string
  provider: string
  avgTps: number
  peakTps: number
  avgTtftMs?: number
  cacheHitPercent?: number
  outputTokens: number
  requests?: number
  inputTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
}

export interface TelemetryRequestPoint {
  t: number
  model: string
  provider: string
  source: 'app' | 'cli'
  outputTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 按内置价格表估算的美元费用；模型无价格时为 null。 */
  costUsd: number | null
  tps: number
  ttftMs?: number
  tpsMode: 'stream' | 'whole'
  cacheHitPercent?: number
}

/**
 * 看板按「本地日 × 来源 × 模型」聚合的一行用量（只输出有请求的行）。
 * inputTokens 为未命中缓存的输入（不含缓存写入）；Token 合计 = input + cacheRead + cacheWrite + output。
 */
export interface UsageDayRow {
  ymd: string
  /** 来源/账号：claude-code、codex、antigravity 或网关供应商 ID。 */
  provider: string
  model: string
  /** 设备标识；当前数据源只有本机，不输出该键。 */
  device?: string
  requests: number
  success: number
  errors: number
  /** 来源会记录失败请求的请求数；为 0 时错误数与成功率显示「未知」。 */
  errorTracked: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  /** 未提供缓存字段的请求数；全部未知时缓存命中显示「未知」。 */
  cacheUnknown: number
  /** 已定价请求的费用合计；pricedRequests 为 0 时为 null。 */
  costUsd: number | null
  pricedRequests: number
  /** 可测速样本的输出 Token 与耗时，用于加权平均速度。 */
  speedOutputTokens: number
  speedMs: number
  peakTps: number | null
}

export interface UsageHealthPoint {
  t: number
  ok: boolean
}

export interface UsageHealthItem {
  provider: string
  model: string
  /** 最近至多 32 次请求，按时间升序。 */
  recent: UsageHealthPoint[]
  /** 来源是否会记录失败请求；false 时成功率显示「未知」。 */
  errorTracked: boolean
}

export interface UsageDashboard {
  /** 覆盖 371 天（53 周）的本地日期区间。 */
  startYmd: string
  endYmd: string
  days: number
  rows: UsageDayRow[]
  health: UsageHealthItem[]
}

export interface OrchestratorModelContext {
  key: string
  shortName: string
  fullName: string
  role?: 'planner' | 'execution'
  isCurrent: boolean
  usedTokens: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  maxTokens?: number
  usedPercent?: number
}

export interface ActiveContextSummary {
  sessionId?: string
  model: string
  usedTokens: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  cacheHitPercent?: number
  maxTokens?: number
  usedPercent?: number
  models?: OrchestratorModelContext[]
}

export interface TelemetryTotals {
  requests: number
  totalTokens: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  cacheHitPercent?: number
  avgTps?: number
  peakTps?: number
  avgTtftMs?: number
}

export interface TelemetrySummary {
  latestTps?: number
  latestTtftMs?: number
  latestCacheHitPercent?: number
  latestModel?: string
  recentTpsSeries: number[]
  byModel: ModelSpeedItem[]
  discoveredModels: string[]
  quotas: QuotaAccountCard[]
  updatedAt: number
  recentRequests?: TelemetryRequestPoint[]
  usage?: UsageDashboard
  totals?: TelemetryTotals
  activeContext?: ActiveContextSummary
}
