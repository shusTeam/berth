import type { AgentRoleMode, WorktreeMode } from './protocol-orchestration.ts'

export type AgentSendChannel = 'chat' | 'worker' | 'terminal' | 'none'

export interface AgentLiveRow {
  id: string
  sessionId?: string
  terminalId?: string
  terminalHandle?: string
  workspaceId?: string
  workspaceLabel?: string
  kind?: 'chat' | 'terminal' | 'worker'
  title: string
  agent: string
  model?: string
  roleLabel: string
  roleId?: string
  roleMode?: AgentRoleMode
  effort?: string
  worktreeMode?: WorktreeMode
  coordinatorWorktreeId?: string
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'unknown'
  latestStepText: string
  startedAt: number
  updatedAt: number
  isWorker: boolean
  canSendMain: boolean
  canSend?: boolean
  sendChannel?: AgentSendChannel
  canSteer?: boolean
  dispatchId?: string
  taskId?: string
  runId?: string
  parentSessionId?: string
  liveness?: string
}

export interface AgentToolStep {
  id: string
  name: string
  state: 'running' | 'completed' | 'failed'
  summary: string
  durationMs?: number
  exitCode?: number
  outputPreview?: string
}

export type AgentFeedSegment =
  | {
      kind: 'user' | 'assistant' | 'thinking'
      id: string
      text: string
      timestamp?: number
      isPreamble?: boolean
    }
  | {
      kind: 'tools'
      id: string
      tools: AgentToolStep[]
      runningCount: number
      failedCount: number
      totalDurationMs?: number
    }
  | {
      kind: 'terminal'
      id: string
      lines: string[]
      truncated?: boolean
    }

export interface AgentLiveDetail {
  ok: boolean
  id: string
  source: 'worker-transcript' | 'agent-read' | 'terminal-screen' | 'empty'
  state: 'working' | 'blocked' | 'waiting' | 'done' | 'unknown'
  phaseLabel: string
  model?: string
  canSend: boolean
  sendChannel: AgentSendChannel
  canSteer: boolean
  parentSessionId?: string
  dispatchId?: string
  sessionId?: string
  terminalHandle?: string
  segments: AgentFeedSegment[]
  totalToolCount: number
  totalMessageCount: number
  limited?: boolean
  updatedAt: number
  error?: string
}

export interface AgentReadDetailInput {
  id: string
  sessionId?: string
  dispatchId?: string
  terminalHandle?: string
  kind?: 'chat' | 'terminal' | 'worker'
  forceReset?: boolean
}

export interface AgentSendMessageInput {
  id: string
  text: string
  steer?: boolean
  sessionId?: string
  dispatchId?: string
  terminalHandle?: string
  kind?: 'chat' | 'terminal' | 'worker'
  retryRequestId?: string
}

export interface AgentSendMessageResult {
  ok: boolean
  code?: string
  channel?: Exclude<AgentSendChannel, 'none'>
  requestId?: string
  followUpDispatchId?: string
  message?: string
  error?: string
}
