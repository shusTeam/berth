import type { OrcaWorkerApi } from 'orca/worker'
import { filterAgentsForWorkspace } from './active-turn-probe.ts'
import { fireAndForget } from './fire-and-forget.ts'
import { toStrictJson } from './json-safe.ts'
import { readOrchContext } from './orch-context.ts'
import { hasProxyCredentials, redactProxyUrl } from './proxy.ts'
import { filterAndStratifyAgents } from './subagent-registry.ts'
import { buildOrchestrationSnapshot, collectDescendantScope, enrichOrchestrationFacts, loadWorktreePs, type RunCliJson } from './worktree-lineage.ts'
import { readWorkspaceSummaryHost, resolveSnapshotSession } from './worker-prefs.ts'
import type { ActiveSessionOverview, AgentLiveRow, AgentRoleProfile, PowertoolsSettings, RolesSnapshot, SubagentTaskRow, WorktreeTreeNode } from './protocol.ts'
import type { OrchestrationFacts } from './orchestration-facts.ts'
import type { createCdpBridge } from './cdp-client.ts'
import type { createProxyRequester } from './proxy.ts'
import type { createAiProvidersService } from './ai-providers.ts'
import type { createReviewManager } from './review-manager.ts'
import type { createModelCatalogService } from './model-catalog.ts'
import type { createSessionInspector } from './session-inspector.ts'
import type { createQuotaTelemetryService } from './quota-telemetry.ts'
import type { createProxySecretVault } from './proxy-vault.ts'
import type { OverviewSnapshot, TelemetrySummary } from './protocol.ts'
import { computeStableSnapshotDigest } from './worker-prefs.ts'

export type WorkerSnapshot = OverviewSnapshot & { telemetry: TelemetrySummary }

const jsonUtf8Bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')
const isLiveAgentState = (state: AgentLiveRow['state']): boolean => state === 'working' || state === 'waiting' || state === 'blocked'
const isLiveTask = (t: SubagentTaskRow): boolean => t.state === 'working' || t.state === 'waiting' || t.hasOpenQuestion
function slimTreeNodes(nodes: WorktreeTreeNode[]): WorktreeTreeNode[] {
  return nodes.map(n => ({
    worktreeId: n.worktreeId, displayName: n.displayName, branch: n.branch, path: '',
    isMainWorktree: n.isMainWorktree, isPinned: false, isActive: n.isActive,
    liveTerminalCount: 0, workspaceStatus: 'clean', parentWorktreeId: n.parentWorktreeId ?? null,
    childWorktreeIds: [], children: slimTreeNodes(n.children || [])
  }))
}
export function compactPanelSnapshot(snap: WorkerSnapshot, maxBytes = 220_000): WorkerSnapshot {
  if (jsonUtf8Bytes(snap) <= maxBytes) return snap
  const slimAgents = (rows: AgentLiveRow[], limitEnded: number) => {
    const live = rows.filter(a => isLiveAgentState(a.state))
    const ended = limitEnded > 0 ? rows.filter(a => !isLiveAgentState(a.state)).sort((a, b) => (b.updatedAt || b.startedAt) - (a.updatedAt || a.startedAt)).slice(0, limitEnded) : []
    return [...live, ...ended]
  }
  const slimTasks = (rows: SubagentTaskRow[], limitEnded: number) => {
    const live = rows.filter(isLiveTask)
    const ended = limitEnded > 0 ? rows.filter(t => !isLiveTask(t)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limitEnded) : []
    return [...live, ...ended]
  }
  let cur: WorkerSnapshot = {
    ...snap,
    providers: [],
    ...(snap.allAgents ? { allAgents: slimAgents(snap.allAgents, 60) } : {}),
    ...(snap.orchestration ? { orchestration: { ...snap.orchestration, tasks: slimTasks(snap.orchestration.tasks, 20) } } : {})
  }
  if (jsonUtf8Bytes(cur) <= maxBytes) return cur
  cur = {
    ...cur,
    ...(cur.orchestration ? { orchestration: { ...cur.orchestration, tree: slimTreeNodes(cur.orchestration.tree) } } : {}),
    ...(cur.telemetry.recentRequests ? { telemetry: { ...cur.telemetry, recentRequests: cur.telemetry.recentRequests.slice(0, 15) } } : {})
  }
  if (jsonUtf8Bytes(cur) <= maxBytes) return cur
  return {
    ...cur,
    ...(cur.allAgents ? { allAgents: slimAgents(cur.allAgents, 0) } : {}),
    ...(cur.modelCatalog ? {
      modelCatalog: {
        ...cur.modelCatalog,
        models: cur.modelCatalog.models.slice(0, 40),
        ...(cur.modelCatalog.agents ? { agents: cur.modelCatalog.agents.map(g => ({ ...g, models: g.models.slice(0, 40) })) } : {})
      }
    } : {})
  }
}
export function createSnapshotPump(deps: {
  build: (forceProxyProbe: boolean, forceTelemetryRefresh: boolean) => Promise<WorkerSnapshot>
  post: (snapshot: WorkerSnapshot) => void
  getSessionVersion: () => number
}) {
  let disposed = false
  let inFlightPush: Promise<WorkerSnapshot> | null = null
  let inFlightPushSessionVersion = -1
  let trailingPushWanted = false
  let trailingForceProxy = false
  let trailingForceTel = false
  let trailingWaiters: Array<{ resolve: (s: WorkerSnapshot) => void; reject: (e: unknown) => void }> = []
  let lastPushedDigest = ''
  function pushFullState(forceProxyProbe = false, forceTelemetryRefresh = false): Promise<WorkerSnapshot> {
    if (inFlightPush) {
      trailingPushWanted = true
      if (forceProxyProbe) trailingForceProxy = true
      if (forceTelemetryRefresh) trailingForceTel = true
      return new Promise<WorkerSnapshot>((resolve, reject) => {
        trailingWaiters.push({ resolve, reject })
      })
    }
    const pushSessionVer = deps.getSessionVersion()
    inFlightPushSessionVersion = pushSessionVer
    const run = (async () => {
      const snap = await deps.build(forceProxyProbe, forceTelemetryRefresh)
      if (disposed) return snap
      if (pushSessionVer !== deps.getSessionVersion()) {
        trailingPushWanted = true
        return snap
      }
      const digest = computeStableSnapshotDigest(snap)
      if (forceProxyProbe || forceTelemetryRefresh || digest !== lastPushedDigest) {
        lastPushedDigest = digest
        deps.post(snap)
      }
      return snap
    })()
    inFlightPush = run.then(
      (snap) => {
        inFlightPushSessionVersion = -1
        inFlightPush = null
        const stale = pushSessionVer !== deps.getSessionVersion()
        if (disposed) return snap
        if (!trailingPushWanted && !stale) return snap
        const forceNextProxy = trailingForceProxy
        const forceNextTelemetry = trailingForceTel
        const waiters = trailingWaiters
        trailingPushWanted = false
        trailingForceProxy = false
        trailingForceTel = false
        trailingWaiters = []
        const next = pushFullState(forceNextProxy, forceNextTelemetry)
        next.then(
          (nextSnap) => { for (const w of waiters) w.resolve(nextSnap) },
          (err) => { for (const w of waiters) w.reject(err) }
        )
        return stale ? next : snap
      },
      (err) => {
        inFlightPushSessionVersion = -1
        inFlightPush = null
        const waiters = trailingWaiters
        trailingPushWanted = false
        trailingForceProxy = false
        trailingForceTel = false
        trailingWaiters = []
        for (const w of waiters) w.reject(err)
        throw err
      }
    )
    return inFlightPush
  }

  function readSnapshot(): Promise<OverviewSnapshot> {
    if (inFlightPush && inFlightPushSessionVersion === deps.getSessionVersion() && !trailingPushWanted) return inFlightPush
    return pushFullState(false)
  }

  function dispose() {
    disposed = true
    for (const waiter of trailingWaiters) waiter.reject(new Error('插件已关闭'))
    trailingWaiters = []
  }
  return { pushFullState, readSnapshot, dispose }
}

interface SnapshotDeps {
  orca: OrcaWorkerApi
  cdpBridge: ReturnType<typeof createCdpBridge>
  proxyRequester: ReturnType<typeof createProxyRequester>
  aiProviders: ReturnType<typeof createAiProvidersService>
  reviewManager: ReturnType<typeof createReviewManager>
  modelCatalog: ReturnType<typeof createModelCatalogService>
  sessionInspector: ReturnType<typeof createSessionInspector>
  quotaTelemetry: ReturnType<typeof createQuotaTelemetryService>
  proxyVault: ReturnType<typeof createProxySecretVault>
  runOrcaCliJson: RunCliJson
  readRoleConfig: () => RolesSnapshot
  getFacts: (roles: Record<string, AgentRoleProfile>) => OrchestrationFacts
  getSessionVersion: () => number
  getState: () => { sessionId: string; settings: PowertoolsSettings; pendingManualTranslate: boolean }
  onWorkspace: (sessionId: string, workspaceId: string, path: string, activeSession: ActiveSessionOverview | null) => void
  mockMode: boolean
}
export function createSnapshotBuilder(deps: SnapshotDeps) {
  let snapshotSeq = 0
  const { orca, cdpBridge, proxyRequester, aiProviders, reviewManager, modelCatalog, sessionInspector, quotaTelemetry, proxyVault, runOrcaCliJson, readRoleConfig, getFacts, mockMode } = deps
  return async function buildSnapshot(forceProxyProbe = false, forceTelemetryRefresh = false): Promise<WorkerSnapshot> {
    const sessionVersion = deps.getSessionVersion()
    const { sessionId, settings: currentSettings, pendingManualTranslate } = deps.getState()
    const [workspaceContext, cdp, proxy, providers, allAgents, catalogSnap] = await Promise.all([
      readWorkspaceSummaryHost(orca),
      cdpBridge.getStatus(),
      proxyRequester.inspectStatus(forceProxyProbe),
      aiProviders.listProviders(),
      reviewManager.listLiveAgents(undefined),
      modelCatalog.getCatalog(false)
    ])
    let worktreeError: string | undefined
    const ps = mockMode ? [] : await loadWorktreePs(runOrcaCliJson).catch(error => { worktreeError = String(error); return [] })
    const roles = readRoleConfig()
    const facts = enrichOrchestrationFacts(ps, getFacts(roles.roles))
    const reviews = await reviewManager.listReviews({ agents: allAgents, workspace: workspaceContext })
    const cliStateBySid = new Map(allAgents.filter((a) => a.sessionId).map((a) => [a.sessionId!, a.state]))
    const inspectWithCli = (sid?: string, wsId?: string, wsPath?: string) => sessionInspector.inspectSession(sid, wsId, wsPath, { cliStateBySid, facts })
    const { workspace: workspaceFull, sessionId: resolvedSessionId, activeSession } =
      await resolveSnapshotSession(orca, workspaceContext, sessionId, inspectWithCli)
    const scope = collectDescendantScope(activeSession?.sessionId || resolvedSessionId, ps, facts, workspaceFull.workspaceId, workspaceFull.path)
    for (const row of allAgents) {
      const fact = row.dispatchId ? facts.byDispatchId.get(row.dispatchId) : undefined
      if (fact?.coordinatorWorktreeId) row.coordinatorWorktreeId = fact.coordinatorWorktreeId
    }
    const agents = filterAgentsForWorkspace(allAgents, workspaceFull.workspaceId, workspaceFull.path, scope.activeSessionId, scope)
    const orchestration = buildOrchestrationSnapshot(ps, facts, roles.roles, reviews)
    if (!mockMode) orchestration.orchContext = readOrchContext({ callerSessionId: scope.activeSessionId, workspaceId: workspaceFull.workspaceId, workspacePath: workspaceFull.path })
    if (worktreeError) orchestration.error = [orchestration.error, worktreeError].filter(Boolean).join('；')
    if (activeSession) activeSession.layers = filterAndStratifyAgents(activeSession, agents, allAgents).layers
    if (sessionVersion === deps.getSessionVersion()) deps.onWorkspace(resolvedSessionId, workspaceFull.workspaceId || '', workspaceFull.path, activeSession)
    const activeTarget = activeSession
      ? { sessionId: activeSession.sessionId, provider: activeSession.provider, conversationId: activeSession.providerConversationId }
      : { sessionId: resolvedSessionId }
    const telemetry = await quotaTelemetry.buildSummary(forceTelemetryRefresh, activeTarget)
    const redactedSettings = {
      ...currentSettings,
      customProxyUrl: redactProxyUrl(currentSettings.customProxyUrl)
    }
    const workspace = {
      ...(workspaceFull.workspaceId ? { workspaceId: workspaceFull.workspaceId } : {}),
      ...(workspaceFull.workspaceKind ? { workspaceKind: workspaceFull.workspaceKind } : {}),
      displayName: workspaceFull.displayName,
      branch: workspaceFull.branch,
      path: workspaceFull.path
    }
    const effectiveCustomProxyUrl = proxyVault.getEffectiveProxy()
    const proxySecurityError = proxyVault.getSecurityError()
    const activeSecretMatch = Boolean(
      effectiveCustomProxyUrl && redactProxyUrl(effectiveCustomProxyUrl) === redactedSettings.customProxyUrl
    )
    return toStrictJson({
      seq: ++snapshotSeq,
      settings: redactedSettings,
      workspace,
      cdp,
      proxy: {
        ...proxy,
        ...(proxySecurityError ? { lastError: proxySecurityError } : {}),
        hasCredentials: activeSecretMatch && hasProxyCredentials(effectiveCustomProxyUrl)
      },
      agents,
      allAgents,
      activeSession,
      reviews,
      providers,
      modelCatalog: catalogSnap,
      roles,
      orchestration,
      telemetry,
      pendingManualTranslate,
      mockMode,
      updatedAt: Date.now()
    }, (m) => orca.log(`[snapshot] ${m}`))
  }

}
