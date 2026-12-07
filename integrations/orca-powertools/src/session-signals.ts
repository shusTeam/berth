import type { SessionOrbMode, SessionPhase, SessionSubagentItem } from './protocol-session.ts'

export interface PlanToolRule {
  mode: 'replace' | 'upsert' | 'patch'
  arrayKey?: 'steps' | 'todos' | 'plan'
  source: 'update_steps' | 'TodoWrite' | 'update_plan' | 'TaskCreate'
  deleteStatus?: string
}

export const PLAN_TOOL_RULES: Readonly<Record<string, PlanToolRule>> = {
  update_steps: { mode: 'replace', arrayKey: 'steps', source: 'update_steps' },
  TodoWrite: { mode: 'replace', arrayKey: 'todos', source: 'TodoWrite' },
  update_plan: { mode: 'replace', arrayKey: 'plan', source: 'update_plan' },
  TaskCreate: { mode: 'upsert', source: 'TaskCreate' },
  TaskUpdate: { mode: 'patch', source: 'TaskCreate', deleteStatus: 'deleted' }
}

export const PHASE_TOOL_NAMES = new Set(['enter_plan_mode', 'exit_plan_mode'])

export interface SubagentToolRule {
  source: SessionSubagentItem['source']
  asyncFireAndForget: boolean
}

export const SUBAGENT_TOOL_RULES: Readonly<Record<string, SubagentToolRule>> = {
  invoke_subagent: { source: 'agy-subagent', asyncFireAndForget: true },
  run_workflow: { source: 'agy-subagent', asyncFireAndForget: true },
  Task: { source: 'claude-task', asyncFireAndForget: false },
  Agent: { source: 'claude-task', asyncFireAndForget: false },
  spawn_agent: { source: 'codex-agent', asyncFireAndForget: false }
}

export function matchSubagentToolRule(toolName: string): SubagentToolRule | null {
  if (Object.hasOwn(SUBAGENT_TOOL_RULES, toolName)) return SUBAGENT_TOOL_RULES[toolName]
  if (toolName.startsWith('external_')) return { source: 'external-api', asyncFireAndForget: false }
  return null
}

export const SEARCH_TOOL_NAMES = new Set([
  'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'find_by_name', 'grep_search', 'list_dir',
  'Read', 'Grep', 'Glob', 'LS',
  'search_web', 'WebSearch', 'WebFetch',
  'list_resources', 'read_resource'
])

// Claude 等 provider 在日志里写的是展示标题（如 "Read file"、"Find files matching ..."），按前缀识别检索类工具。
const SEARCH_TOOL_TITLE_RE = /^(?:read(?: file)?|view|find files|searched?|grep|glob|list(?: dir| files)?|fetch(?:ed)?)(?![a-z])/i

export function isSearchToolName(name: string): boolean {
  return SEARCH_TOOL_NAMES.has(name) || SEARCH_TOOL_TITLE_RE.test(name)
}

export const MONITOR_TOOL_NAMES = new Set([
  'manage_task', 'manage_subagents', 'TaskList', 'TaskGet', 'TaskOutput', 'wait_agent'
])

export const RETRY_STATUS_RE = /retrying\s+(\d+)\s*\/\s*(\d+)/i
export const TRANSIENT_ERROR_RE = /\b(429|502|503|504|rate[- ]limit|overloaded|timed? out|econnreset|socket hang up)\b|重试/i
export const COMPACTING_PRESENTATIONS = new Set(['compaction', 'history-catch-up'])

export const PHASE_THRESHOLDS = {
  stalledThinkingMs: 90_000,
  stalledFirstTokenMs: 120_000,
  settledTranscriptMs: 3_000,
  missingTranscriptWaitMs: 60_000,
  priorPlanMaxTurns: 3,
  retainedWorkerMaxAgeMs: 30 * 60_000
} as const

export interface PhaseMetaEntry {
  label: string
  orbMode: SessionOrbMode
  tone: 'accent' | 'ok' | 'warn' | 'danger' | 'neutral'
}

export const PHASE_META: Readonly<Record<SessionPhase, PhaseMetaEntry>> = {
  idle: { label: '空闲待命', orbMode: 'idle', tone: 'neutral' },
  queued: { label: '排队请求中', orbMode: 'connecting', tone: 'accent' },
  'awaiting-first-token': { label: '等待模型响应', orbMode: 'connecting', tone: 'accent' },
  thinking: { label: '深入推理思考', orbMode: 'thinking', tone: 'accent' },
  streaming: { label: '正在生成回复', orbMode: 'streaming', tone: 'accent' },
  searching: { label: '检索查阅代码', orbMode: 'searching', tone: 'accent' },
  tool: { label: '正在执行工具', orbMode: 'tool', tone: 'accent' },
  'subagent-wait': { label: '协作子代理运行中', orbMode: 'connecting', tone: 'accent' },
  'awaiting-user': { label: '等待你的确认', orbMode: 'waiting', tone: 'warn' },
  retrying: { label: '模型限流重试中', orbMode: 'connecting', tone: 'warn' },
  compacting: { label: '整理上下文历史', orbMode: 'thinking', tone: 'neutral' },
  stalled: { label: '等待响应较久', orbMode: 'stalled', tone: 'warn' },
  complete: { label: '本轮已完成', orbMode: 'complete', tone: 'ok' },
  interrupted: { label: '本轮已中断', orbMode: 'idle', tone: 'neutral' },
  error: { label: '执行出错', orbMode: 'error', tone: 'danger' }
}
