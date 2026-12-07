import type { ReviewRunRecord, ReviewScope, ReviewVerdict, WorkspaceSnapshot } from './protocol.ts'

export type AgentEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | ''
export type AgentRoleMode = 'implement' | 'plan-review' | 'diff-review'
export type WhenOrchPolicy = 'inline-only' | 'inline-preferred' | 'dispatch'
export type WorktreeMode = 'new-child' | 'new-top-level' | 'current' | 'existing'
export type SubagentState = 'working' | 'waiting' | 'done' | 'failed' | 'unknown'
export interface AgentRoleProfile {
  id: string
  mode: AgentRoleMode
  label: string
  short: string
  agent: string
  model: string
  effort: AgentEffort
  worktree?: Exclude<WorktreeMode, 'existing'>
  baseBranch?: string
  setup?: 'run' | 'skip' | 'inherit'
  keepOpen?: boolean
  namePrefix?: string
  brief?: string[]
  inlineBrief?: string[]
  whenOrch?: WhenOrchPolicy
  nested?: { allow: boolean; maxDepth?: number }
  premiumAck?: boolean
  builtin?: boolean
  blockers?: string[]
  costTier?: 'premium' | 'standard'
}
export interface AgentLaunchAlias { agent: string; model: string; effort?: AgentEffort }
export interface CostGuardConfig { premiumAgents: string[]; premiumFreeModes: AgentRoleMode[] }
export interface RolesSnapshot {
  schemaVersion: 2
  revision: number
  updatedAt: number
  filePath: string
  roles: Record<string, AgentRoleProfile>
  aliases: Record<string, AgentLaunchAlias>
  costGuard: CostGuardConfig
  error?: string
  code?: string
}
export interface OrchContext {
  callerSessionId?: string
  callerSource: 'explicit' | 'env' | 'workspace' | 'unknown'
  provider?: string
  model?: string
  isOrch: boolean | null
  phase: 'planning' | 'executing' | 'unknown'
  phaseSeq?: number
  worker: { isWorker: boolean; depth: number; creatorDispatchId?: string }
  confidence: 'high' | 'low' | 'unknown'
  reasons: string[]
}
export interface OpenQuestion { messageId: string; subject: string; body: string; createdAt: number }
export interface SubagentTaskRow {
  dispatchId: string
  taskId: string
  runId: string
  runObjective?: string
  runCoordinatorSessionId?: string
  title: string
  roleId: string
  roleLabel: string
  roleShort: string
  roleMode: AgentRoleMode
  agent: string
  model?: string
  effort?: string
  state: SubagentState
  rawStatus: string
  worktreeId?: string
  worktreeLabel?: string
  branch?: string
  worktreeMode?: WorktreeMode
  baseBranch?: string
  parentWorktreeId?: string | null
  coordinatorWorktreeId?: string
  sessionId?: string
  parentSessionId?: string
  terminalHandle?: string
  deps?: string[]
  startedAt: number
  updatedAt: number
  progressNote?: string
  finalReport?: string
  filesModified?: string[]
  outcome?: string
  lastError?: string
  hasOpenQuestion: boolean
  openQuestion?: OpenQuestion
  latestReviewId?: string
  latestReviewVerdict?: ReviewVerdict
  suspectedSubcontract?: boolean
  unauthorizedNested?: boolean
  forceParallelReason?: string
}
export interface WorktreeTreeNode {
  worktreeId: string
  displayName: string
  branch: string
  path: string
  isMainWorktree: boolean
  isPinned: boolean
  isActive: boolean
  liveTerminalCount: number
  workspaceStatus: string
  parentWorktreeId: string | null
  inferredParentWorktreeId?: string
  childWorktreeIds: string[]
  children: WorktreeTreeNode[]
  roleId?: string
  roleLabel?: string
  roleShort?: string
  roleMode?: AgentRoleMode
  model?: string
  effort?: string
  agent?: string
  state?: SubagentState
  dispatchId?: string
  sessionId?: string
  childStats?: { working: number; waiting: number; done: number; total: number }
  hasOpenQuestion?: boolean
}
export interface AdoptCandidate {
  childWorktreeId: string
  childName: string
  childBranch: string
  parentWorktreeId: string
  parentName: string
  dispatchId?: string
  sessionId?: string
  isParentMainWorktree?: boolean
}
export interface CleanupPlan {
  worktreeId: string
  branch: string
  path: string
  digest: string
  expiresAt: number
  canClean: boolean
  blockers: string[]
  warnings: string[]
  aheadCount: number
  unmergedCommits: string[]
  canDeleteMergedBranch: boolean
  modifiedCount: number
}
export interface OrchestrationSnapshot {
  available: boolean
  stamp: string
  tasks: SubagentTaskRow[]
  tree: WorktreeTreeNode[]
  adoptCandidates: AdoptCandidate[]
  orchContext?: OrchContext
  todayClaudeImplementCount?: number
  error?: string
}
export interface SubagentStartInput {
  roleId: string
  task: string
  worktree?: Exclude<WorktreeMode, 'existing'> | { worktreeId: string }
  name?: string
  displayName?: string
  baseBranch?: string
  aliasName?: string
  agent?: string
  model?: string
  effort?: AgentEffort
  callerSessionId?: string
  allowPremium?: boolean
  forceParallel?: boolean
  reason?: string
  dryRun?: boolean
}
export interface SubagentStartResult {
  ok: boolean
  task?: SubagentTaskRow
  error?: string
  field?: string
  code?: string
  orch?: OrchContext
  inlineBrief?: string
  warnings?: string[]
  cliArgs?: string[]
  reviewBaseline?: WorkspaceSnapshot
}
export interface SubagentActionInput {
  dispatchId: string
  action: 'open' | 'review' | 'handoff' | 'answer' | 'stop' | 'release'
  text?: string
  reviewScope?: ReviewScope
  questionMessageId?: string
  allowPremium?: boolean
}
export interface AdoptInput { pairs: Array<{ childWorktreeId: string; parentWorktreeId: string }> }
export interface RolesUpdateInput {
  revision: number
  roles?: Record<string, AgentRoleProfile>
  aliases?: Record<string, AgentLaunchAlias>
  costGuard?: CostGuardConfig
}
export interface RolesResult { ok: boolean; roles?: RolesSnapshot; error?: string; code?: string }

declare module 'orca' {
  export interface PluginRequests {
    'subagent.start': { input: SubagentStartInput; output: SubagentStartResult }
    'subagent.action': { input: SubagentActionInput; output: { ok: boolean; message?: string; error?: string; code?: string; reviewRun?: ReviewRunRecord } }
    'subagent.cleanupPlan': { input: { worktreeId: string }; output: { ok: boolean; plan?: CleanupPlan; error?: string } }
    'subagent.cleanupExecute': { input: { worktreeId: string; planDigest: string; deleteMergedBranch?: boolean }; output: { ok: boolean; removed?: boolean; error?: string } }
    'worktree.tree': { output: { ok: boolean; tree: WorktreeTreeNode[]; adoptCandidates: AdoptCandidate[]; error?: string } }
    'worktree.adopt': { input: AdoptInput; output: { ok: boolean; applied: number; failed: Array<{ childWorktreeId: string; error: string }> } }
    'roles.update': { input: RolesUpdateInput; output: RolesResult }
    'roles.reset': { output: RolesResult }
  }
}
