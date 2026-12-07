import type { ActiveSessionOverview, OrbMotionMode } from './protocol-session.ts'
import type { TelemetrySummary } from './protocol-telemetry.ts'
import type { AgentLiveRow, AgentLiveDetail, AgentReadDetailInput, AgentSendMessageInput, AgentSendMessageResult } from './protocol-agents.ts'
import type { RolesSnapshot, OrchestrationSnapshot } from './protocol-orchestration.ts'
export type * from './protocol-agents.ts'
export type * from './protocol-orchestration.ts'
export type * from './protocol-session.ts'
export type * from './protocol-telemetry.ts'

export type TargetLang = 'zh-CN' | 'en'
export type TranslateMode = 'bilingual' | 'replace'
export type TranslateEnginePref = 'auto' | 'google' | 'edge'
export type ProxyMode = 'auto' | 'custom' | 'direct'
export type ReviewScope = 'diff' | 'plan' | 'audit-perf' | 'audit-security' | 'audit-arch'
export type ReviewSeverity = 'P0' | 'P1' | 'P2'
export type ReviewVerdict = 'PENDING' | 'PASS' | 'NEEDS_CHANGES' | 'ERROR'
export type WorkspacePageTab = 'overview' | 'quotas' | 'collab' | 'providers' | 'settings'

export type AiProtocol = 'openai' | 'openai-responses' | 'anthropic' | 'gemini'

export interface PowertoolsSettings {
  enabled: boolean
  claudeModelPicker: boolean
  pinnedComposerModels: string
  sleekScrollbar: boolean
  autoExpandReasoning: boolean
  progressOrb: boolean
  progressOrbMotion: OrbMotionMode
  composerSpeedPill: boolean
  statusBarQuotas: boolean
  hideIdleOfficialQuotas: boolean
  effortRheostatStyle: 'rheostat' | 'minimal'
  effortRheostatSound: boolean
  composerContextRing: boolean
  composerQuotaRing: boolean
  composerIndicatorTone: 'semantic' | 'muted'
  composerIndicatorCompact: boolean
  selectionTranslateFab: boolean
  translateConsent: boolean
  autoTranslateReasoning: boolean
  targetLang: TargetLang
  translateMode: TranslateMode
  translateEngine: TranslateEnginePref
  proxyMode: ProxyMode
  customProxyUrl: string
  sidebarWorktreeView?: 'native' | 'tree'
  chatScrollGuard?: boolean
  dismissedAdoptHash?: string
  compactCompletedSubtrees?: boolean
  clearProxyAuth?: boolean
  [key: string]: string | boolean | undefined
}

export const DEFAULT_SETTINGS: PowertoolsSettings = {
  enabled: true,
  claudeModelPicker: false,
  pinnedComposerModels: 'gpt-5.4-codex,gpt-5.3-codex,claude-opus-4-6[1m],claude-opus-4-6,gemini-2.5-pro,gemini-pro-orchestrator',
  sleekScrollbar: true,
  autoExpandReasoning: false,
  progressOrb: true,
  progressOrbMotion: 'auto',
  composerSpeedPill: true,
  statusBarQuotas: true,
  hideIdleOfficialQuotas: true,
  effortRheostatStyle: 'rheostat',
  effortRheostatSound: false,
  composerContextRing: true,
  composerQuotaRing: true,
  composerIndicatorTone: 'semantic',
  composerIndicatorCompact: false,
  selectionTranslateFab: false,
  translateConsent: false,
  autoTranslateReasoning: true,
  targetLang: 'zh-CN',
  translateMode: 'replace',
  translateEngine: 'auto',
  proxyMode: 'auto',
  customProxyUrl: '',
  sidebarWorktreeView: 'native',
  chatScrollGuard: true,
  dismissedAdoptHash: '',
  compactCompletedSubtrees: true
}

export const CLAUDE_FULL_PRESET: Partial<PowertoolsSettings> = {
  enabled: true,
  claudeModelPicker: true,
  sleekScrollbar: true,
  autoExpandReasoning: true,
  progressOrb: true,
  composerSpeedPill: true,
  statusBarQuotas: true,
  hideIdleOfficialQuotas: true,
  effortRheostatSound: false,
  composerContextRing: true,
  composerQuotaRing: true,
  composerIndicatorCompact: false
}

export const RESPECTFUL_DEFAULTS_PRESET: Partial<PowertoolsSettings> = {
  enabled: DEFAULT_SETTINGS.enabled,
  claudeModelPicker: DEFAULT_SETTINGS.claudeModelPicker,
  sleekScrollbar: DEFAULT_SETTINGS.sleekScrollbar,
  autoExpandReasoning: DEFAULT_SETTINGS.autoExpandReasoning,
  progressOrb: DEFAULT_SETTINGS.progressOrb,
  progressOrbMotion: DEFAULT_SETTINGS.progressOrbMotion,
  composerSpeedPill: DEFAULT_SETTINGS.composerSpeedPill,
  statusBarQuotas: DEFAULT_SETTINGS.statusBarQuotas,
  hideIdleOfficialQuotas: DEFAULT_SETTINGS.hideIdleOfficialQuotas,
  effortRheostatSound: DEFAULT_SETTINGS.effortRheostatSound,
  composerContextRing: DEFAULT_SETTINGS.composerContextRing,
  composerQuotaRing: DEFAULT_SETTINGS.composerQuotaRing,
  composerIndicatorCompact: DEFAULT_SETTINGS.composerIndicatorCompact,
  selectionTranslateFab: DEFAULT_SETTINGS.selectionTranslateFab,
  translateConsent: DEFAULT_SETTINGS.translateConsent
}

export interface TranslateInput {
  text: string
  targetLang?: TargetLang
  mode?: TranslateMode
  forceFresh?: boolean
  ephemeral?: boolean
  autoFromPage?: boolean
}

export interface TranslateResult {
  ok: boolean
  translatedText?: string
  engineUsed?: 'google' | 'edge' | 'skip'
  fromCache?: boolean
  consentRequired?: boolean
  skipped?: boolean
  errorCode?:
    | 'CONSENT_REQUIRED'
    | 'PROXY_ERROR'
    | 'NETWORK_ERROR'
    | 'BAD_INPUT'
    | 'RATE_LIMITED'
    | 'INTEGRITY_ERROR'
  error?: string
}

export interface ReviewScopeCoverage {
  startFiles?: string[]
  callers?: string[]
  consumers?: string[]
  siblings?: string[]
}

export interface WorkspaceSnapshot {
  capturedAt: number
  repoRoot: string
  headRef?: string
  headOid?: string
  indexTree?: string
  entries: Record<string, string>
}

export interface ReviewFinding {
  id: string
  severity: ReviewSeverity
  title: string
  impact: string
  evidence: string
  suggestion: string
  file?: string
  line?: number
  resolved?: boolean
}

export interface ReviewRunRecord {
  id: string
  createdAt: number
  updatedAt: number
  workspaceId?: string
  workspaceKind?: 'worktree' | 'folder'
  workspacePath: string
  branch: string
  scope: ReviewScope
  scopeLabel: string
  focusNote: string
  round: number
  maxRounds: number
  status: 'running' | 'completed' | 'failed'
  launchState?: 'starting' | 'started'
  verdict: ReviewVerdict
  summary: string
  agent?: string
  model: string
  effort: string
  reviewSessionId?: string
  taskId?: string
  dispatchId?: string
  runId?: string
  originSessionId?: string
  originSessionKind?: 'chat' | 'terminal'
  originTerminalHandle?: string
  roundToken?: string
  prevAssistantHash?: string
  lastSeenAssistantHash?: string
  seenInboxIds?: string[]
  roundBaselineCount?: number
  pendingRereview?: {
    round: number
    roundToken: string
    bodyText: string
    acceptedByHost?: boolean
    hadUnknownAttempt?: boolean
    followUpDispatchId?: string
    requestId?: string
    basePrevHash?: string
    baseMessageCount?: number
    baseSeenInboxIds?: string[]
    readonlyBaseline?: WorkspaceSnapshot
    readonlyBaselineStatus?: 'ok' | 'not_applicable' | 'unavailable'
    readonlyBaselineReason?: string
  }
  findings: ReviewFinding[]
  reviewScope?: ReviewScopeCoverage
  readonlyBaseline?: WorkspaceSnapshot
  readonlyBaselineStatus?: 'ok' | 'not_applicable' | 'unavailable'
  readonlyBaselineReason?: string
  readonlyViolatedFiles?: string[]
  readonlyCheckStatus?: 'verified' | 'violated' | 'not_applicable' | 'unavailable'
  readonlyCheckReason?: string
  externalDiscovered?: boolean
  rawReportPath?: string
  errorMessage?: string
  source: 'manual' | 'auto'
}

export interface CdpStatus {
  connected: boolean
  mountedCount: number
  pageCount: number
  port?: number
  activePortFileExists: boolean
  shortcutPatched: boolean
  shortcutHasFixedPort?: boolean
  shortcutPaths: string[]
  lastError?: string
}

export interface ProxyStatus {
  mode: ProxyMode
  effectiveProxy: string
  customProxyUrl: string
  hasCredentials?: boolean
  probeTried: string[]
  lastError?: string
}

export interface WorkspaceSummary {
  workspaceId?: string
  workspaceKind?: 'worktree' | 'folder'
  displayName: string
  branch: string
  path: string
}

export interface CustomAiProvider {
  id: string
  name: string
  protocol: AiProtocol
  baseUrl: string
  models: string[]
  discoveredModels?: string[]
  billingEndpoint?: string
  hasApiKey: boolean
  apiKeyMissing?: boolean // 记录为已存密钥但系统密钥库里读不到，需要重新填写
  enabled: boolean
  updatedAt: number
}

export interface UpsertAiProviderInput {
  id?: string
  clientRequestId?: string // 同一草稿的提交标识：超时重试按已建供应商更新，不再新建
  name: string
  protocol: AiProtocol
  baseUrl: string
  apiKey?: string
  clearApiKey?: boolean
  models?: string[] | string
  discoveredModels?: string[] | string
  billingEndpoint?: string
  enabled?: boolean
}

export interface AiProviderEndpointInput { id?: string; protocol?: AiProtocol; baseUrl?: string; apiKey?: string }
export interface AiProviderTestResult { ok: boolean; latencyMs?: number; modelCount?: number; error?: string }
export interface AiProviderImportResult { ok: boolean; importedCount: number; skipped: Array<{ name: string; reason: string }>; reason?: string; providers?: CustomAiProvider[]; error?: string }

export interface CatalogModelItem {
  slug: string; displayName: string; group: string; providerPrefix: string
  description?: string; defaultEffort?: string; efforts: string[]; contextWindow?: number
}

export interface AgentCatalogGroup {
  agent: string
  label: string
  defaultModel: string
  defaultEffort: string
  models: CatalogModelItem[]
}

export interface ModelCatalogSnapshot {
  source: 'magpie-catalog' | 'fallback' | 'mock'
  codexDefaultModel: string; codexDefaultEffort: string
  models: CatalogModelItem[]
  agents?: AgentCatalogGroup[]
  updatedAt: number
}

export interface OverviewSnapshot {
  seq?: number
  settings: PowertoolsSettings
  workspace: WorkspaceSummary
  cdp: CdpStatus
  proxy: ProxyStatus
  agents: AgentLiveRow[]
  allAgents?: AgentLiveRow[]
  activeSession?: ActiveSessionOverview | null
  reviews: ReviewRunRecord[]
  providers?: CustomAiProvider[]
  modelCatalog?: ModelCatalogSnapshot
  roles?: RolesSnapshot
  orchestration?: OrchestrationSnapshot
  telemetry?: TelemetrySummary
  pendingManualTranslate?: boolean
  mockMode: boolean
  updatedAt: number
}

export interface PatchShortcutResult {
  ok: boolean
  patchedCount: number
  paths: string[]
  failedPaths?: string[]
  message: string
}

export interface FocusAgentResult {
  ok: boolean
  focused: boolean
  closedTab?: boolean
  workspaceOpened?: boolean
  error?: string
}

export interface OpenLocationResult {
  ok: boolean
  error?: string
}

export interface ReviewActionResult {
  ok: boolean
  code?: string
  warnings?: string[]
  run?: ReviewRunRecord
  error?: string
}

export interface SendToMainResult {
  ok: boolean
  targetSessionId?: string
  message?: string
  error?: string
}

declare module 'orca' {
  export interface PluginRequests {
    'overview.getState': {
      output: OverviewSnapshot
    }
    'overview.refresh': {
      output: OverviewSnapshot
    }
    'overview.consumeManualTranslateFlag': {
      output: { ok: boolean }
    }
    'overview.visibility': {
      input: { visible: boolean; source?: 'panel' | 'workspace' }
      output: { ok: boolean }
    }
    'settings.update': {
      input: Partial<PowertoolsSettings>
      output: OverviewSnapshot
    }
    'translate.text': {
      input: TranslateInput
      output: TranslateResult
    }
    'translate.clearCache': {
      output: { ok: boolean; clearedCount: number }
    }
    'review.start': {
      input: {
        scope: ReviewScope
        focusNote?: string
        targetWorktreeId?: string
        allowPremium?: boolean
        agent?: string
        model?: string
        effort?: string
        effortMode?: 'inherit' | 'agent-default' | 'explicit'
        originSessionId?: string
      }
      output: ReviewActionResult
    }
    'review.syncProfiles': {
      output: { ok: boolean; path: string; revision?: number; error?: string }
    }
    'review.rereview': {
      input: { reviewId: string; extraNote?: string; explicit?: boolean }
      output: ReviewActionResult
    }
    'review.poll': {
      input: { reviewId: string }
      output: ReviewActionResult
    }
    'review.sendToMain': {
      input: { reviewId: string; findingIds: string[]; sessionId?: string }
      output: SendToMainResult
    }
    'review.openLocation': {
      input: { file: string; line?: number; workspaceId?: string; reviewId?: string }
      output: OpenLocationResult
    }
    'review.importReport': {
      input: {
        rawText: string
        scope?: ReviewScope
        focusNote?: string
        dispatchId?: string
        taskId?: string
        source?: 'manual' | 'auto'
      }
      output: ReviewActionResult
    }
    'agent.focus': {
      input: {
        terminalId?: string
        terminalHandle?: string
        sessionId?: string
        dispatchId?: string
        workspaceId?: string
        title?: string
      }
      output: FocusAgentResult
    }
    'providers.upsert': {
      input: UpsertAiProviderInput
      output: { ok: boolean; provider?: CustomAiProvider; providers?: CustomAiProvider[]; error?: string; field?: string }
    }
    'providers.delete': {
      input: { id: string }
      output: { ok: boolean; providers?: CustomAiProvider[]; error?: string }
    }
    'providers.fetchModels': { input: AiProviderEndpointInput; output: { ok: boolean; models: string[]; error?: string } }
    'providers.test': { input: AiProviderEndpointInput; output: AiProviderTestResult }
    'providers.reorder': { input: { ids: string[] }; output: { ok: boolean; providers?: CustomAiProvider[]; error?: string } }
    'providers.importAgy': { output: AiProviderImportResult }
    'models.catalog': { input?: { force?: boolean }; output: ModelCatalogSnapshot }
    'telemetry.refresh': { output: TelemetrySummary }
    'workspacePage.open': { input: { tab?: WorkspacePageTab }; output: { ok: boolean; opened: boolean } }
    'session.setActive': { input: { sessionId: string }; output: { ok: boolean } }
    'agent.readDetail': { input: AgentReadDetailInput; output: AgentLiveDetail }
    'agent.sendMessage': { input: AgentSendMessageInput; output: AgentSendMessageResult }
    'cdp.patchShortcut': { input: { apply?: boolean }; output: PatchShortcutResult }
    'cdp.restoreShortcut': { output: PatchShortcutResult }
    'cdp.reconnect': { output: CdpStatus }
  }

  export interface PluginPanelEvents {
    'state.updated': OverviewSnapshot
    'review.updated': ReviewRunRecord
    'openManualTranslate': { reason: string }
    toast: { tone: 'info' | 'success' | 'warning' | 'error'; message: string }
  }
}
