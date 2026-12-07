import type { AgentRoleMode, OpenQuestion } from './protocol-orchestration.ts'

export type SessionPhase =
  | 'idle'
  | 'queued'
  | 'awaiting-first-token'
  | 'thinking'
  | 'streaming'
  | 'searching'
  | 'tool'
  | 'subagent-wait'
  | 'awaiting-user'
  | 'retrying'
  | 'compacting'
  | 'stalled'
  | 'complete'
  | 'interrupted'
  | 'error'

export type SessionOrbMode =
  | 'idle'
  | 'connecting'
  | 'thinking'
  | 'searching'
  | 'tool'
  | 'streaming'
  | 'waiting'
  | 'complete'
  | 'error'
  | 'stalled'

export type OrbMotionMode = 'auto' | 'always'

// 模型请求态：pending 为请求已发出等待首字/排队/重试，streaming 为正在流式输出（推理或正文）。
export type SessionRequestState = 'pending' | 'streaming'

export interface SessionPhaseInfo {
  phase: SessionPhase
  request?: SessionRequestState
  label: string
  detail?: string
  orbMode: SessionOrbMode
  sinceAt: number
  lastEventAt: number
  turnStartedAt?: number
  turnRequestedAt?: number
  retryAttempt?: number
  retryMax?: number
}

export interface SessionAgentLayers {
  runningToolCount: number
  activeSubagentCount: number
  activeParallelCount: number
  // 等待确认/排队中的子代理与并行会话，不计入并发数。
  waitingCount?: number
}

export interface SessionStepItem {
  id?: string
  title: string
  status: 'done' | 'in_progress' | 'pending' | 'failed' | 'skipped'
}

export interface SessionPlanSummary {
  planSource?: 'local' | 'orchestration-run'
  stale?: boolean
  sessionId: string
  sessionTitle: string
  provider: string
  turnItemId?: string
  source?: 'update_steps' | 'TodoWrite' | 'update_plan' | 'TaskCreate'
  fromPriorTurn?: boolean
  paused?: boolean
  steps: SessionStepItem[]
  doneCount: number
  totalCount: number
  updatedAt: number
}

export interface SessionSubagentItem {
  worktreeId?: string
  worktreeLabel?: string
  branch?: string
  runId?: string
  roleId?: string
  roleMode?: AgentRoleMode
  filesModified?: string[]
  hasOpenQuestion?: boolean
  openQuestion?: OpenQuestion
  lastError?: string
  suspectedSubcontract?: boolean
  unauthorizedNested?: boolean
  id: string
  canonicalId?: string
  source: 'orca-worker' | 'claude-task' | 'codex-agent' | 'agy-subagent' | 'external-api'
  role: string
  modelOrType?: string
  state: 'working' | 'waiting' | 'done' | 'failed'
  latestAction?: string
  // 子代理结束后的最终报告（原生子代理 lastMessage 或编排 worker_done 正文）。
  finalReport?: string
  childSessionId?: string
  dispatchId?: string
  taskId?: string
  parentSessionId?: string
  liveness?: string
  toolCallId?: string
  startedAt?: number
  updatedAt: number
}

export interface SessionToolTrailItem {
  id: string
  name: string
  summary: string
  state: 'running' | 'completed' | 'failed'
  count?: number
  startedAt?: number
  updatedAt?: number
}

export type SessionToolPulseItem = SessionToolTrailItem

export interface ActiveSessionOverview {
  sessionId: string
  providerConversationId?: string
  workspaceId?: string
  title: string
  provider: string
  model?: string
  sessionActive: boolean
  turnItemId?: string
  lastSequence?: number
  lastTurnCompletedAt?: number
  phase: SessionPhaseInfo
  layers: SessionAgentLayers
  plan: SessionPlanSummary | null
  subagents: SessionSubagentItem[]
  recentTools: SessionToolTrailItem[]
}
