import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { createActiveTurnProbe } from './active-turn-probe.ts'
import { createAgentLiveService } from './agent-live.ts'
import { createAiProvidersService } from './ai-providers.ts'
import { createCdpBridge } from './cdp-client.ts'
import { activateWithRejectionGuard, fireAndForget, installUnhandledRejectionGuard, setFireAndForgetLogger, shouldGuardUnhandledRejections } from './fire-and-forget.ts'
import { toStrictJson } from './json-safe.ts'
import { createLauncherHelper } from './launcher-helper.ts'
import { createModelCatalogService } from './model-catalog.ts'
import { DEFAULT_SETTINGS, type OverviewSnapshot, type PowertoolsSettings, type ReviewActionResult, type AgentRoleProfile } from './protocol.ts'
import { createProxySecretVault } from './proxy-vault.ts'
import { createProxyRequester, redactProxyUrl } from './proxy.ts'
import { createQuotaTelemetryService } from './quota-telemetry.ts'
import { canonicalFsPath, createOrcaCliRunner, extractWorkspaceFsPath, matchesWorkspaceFilter } from './review-cli.ts'
import { createReviewManager, resolveOrcaCliPath } from './review-manager.ts'
import { createRolesStore, defaultRolesSnapshot } from './agent-roles-store.ts'
import { EMPTY_ORCHESTRATION_FACTS, loadOrchestrationFacts } from './orchestration-facts.ts'
import { createWorkerCollaboration } from './worker-collaboration.ts'
import { createPageRpcHandler } from './worker-page-rpc.ts'
import { compactPanelSnapshot, createSnapshotBuilder, createSnapshotPump, type WorkerSnapshot } from './worker-snapshot.ts'
import { createSessionInspector } from './session-inspector.ts'
import { createTranslator } from './translator.ts'
import { registerWorkerPanelHandlers } from './worker-bindings.ts'
import {
  mergeSettings, openOverviewSidebarHost,
  parseReviewRereview, parseReviewSendToMain, parseReviewStart,
  parseSettingsPatch, pickExtendedPrefs, readWorkspaceSummaryHost, resolveWorkspaceByIdHost, syncStatusBarHost
} from './worker-prefs.ts'

type SettingsPatchReceipt = { ok: true; settings: PowertoolsSettings; warning?: string }
let cleanupHook: (() => Promise<void>) | null = null

export function isMockWorkerEnvironment(): boolean {
  return process.env.ORCA_POWERTOOLS_MOCK === '1' || !process.versions.electron
}
export default function activate(orca: OrcaWorkerApi, createBridge = createCdpBridge): Promise<void> {
  setFireAndForgetLogger((m) => orca.log(m))
  const restore = shouldGuardUnhandledRejections() ? installUnhandledRejectionGuard((m) => orca.log(m)) : () => {}
  return activateWithRejectionGuard(() => activateWorker(orca, createBridge, restore), deactivate, restore)
}
async function activateWorker(orca: OrcaWorkerApi, createBridge: typeof createCdpBridge, restoreRejectionGuard: () => void): Promise<void> {
  const mockMode = isMockWorkerEnvironment()
  const disposables: Disposable[] = []
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let statusPushTimer: ReturnType<typeof setTimeout> | null = null
  let currentSettings: PowertoolsSettings = { ...DEFAULT_SETTINGS }
  let pendingManualTranslate = false
  let activeChatSessionId = ''
  let activeSessionVersion = 0
  let activeWorkspaceId = ''
  let activeWorkspacePath = ''
  let settingsOpChain: Promise<unknown> = Promise.resolve()
  const proxyVault = createProxySecretVault(orca)
  const rolesStore = createRolesStore()
  const runOrcaCliJson = createOrcaCliRunner()
  const readRoleConfig = () => mockMode && !process.env.ORCA_POWERTOOLS_ROLES_PATH ? defaultRolesSnapshot() : rolesStore.read()
  const getFacts = (roles: Record<string, AgentRoleProfile> = readRoleConfig().roles) => mockMode && !process.env.ORCA_PT_ORCHESTRATION_DB_PATH ? EMPTY_ORCHESTRATION_FACTS : loadOrchestrationFacts(undefined, roles)

  function enqueueSettingsOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = settingsOpChain.then(fn, fn)
    settingsOpChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  try {
    const [rawSettings, prefsV2] = await Promise.all([
      orca.settings.get() as Promise<Record<string, unknown>>,
      orca.storage.get('powertoolsPrefs.v2').catch(() => null) as Promise<Record<string, unknown> | null>
    ])
    const migrated = Boolean(prefsV2 && prefsV2.migratedManifestV1 === true)
    await proxyVault.bootReconcile(rawSettings, prefsV2)
    currentSettings = mergeSettings({
      ...(migrated ? {} : rawSettings),
      ...(prefsV2 ? prefsV2 : { autoExpandReasoning: !migrated && typeof rawSettings?.autoExpandReasoning === 'boolean' ? rawSettings.autoExpandReasoning : DEFAULT_SETTINGS.autoExpandReasoning })
    })
    if (!migrated && rawSettings && Object.keys(rawSettings).length > 0) {
      await orca.storage.set('powertoolsPrefs.v2', pickExtendedPrefs(currentSettings)).catch(() => undefined)
    }
  } catch (err) {
    orca.log(`读取初始设置失败，使用默认值: ${err instanceof Error ? err.message : String(err)}`)
  }
  const proxyRequester = createProxyRequester({
    getConfig: () => {
      const cfgUrl = redactProxyUrl(currentSettings.customProxyUrl)
      const effectiveUrl = proxyVault.getEffectiveProxy()
      const useSecret = Boolean(effectiveUrl && redactProxyUrl(effectiveUrl) === cfgUrl)
      return {
        mode: currentSettings.proxyMode,
        customProxyUrl: useSecret ? effectiveUrl : cfgUrl
      }
    },
    mockMode
  })

  const translator = createTranslator({
    requestText: proxyRequester.requestText,
    getSettings: () => currentSettings,
    storage: orca.storage,
    log: (m) => orca.log(m)
  })

  function openOverviewSidebar(): Promise<{ ok: boolean; error?: string }> {
    return openOverviewSidebarHost(mockMode, resolveOrcaCliPath, (m) => orca.log(m))
  }

  const launcher = createLauncherHelper({
    storage: orca.storage,
    mockMode,
    log: (m) => orca.log(m)
  })

  let focusSessionTabBridge = async (_opts: { sessionId?: string; title?: string }): Promise<boolean> => false
  const agentLive = createAgentLiveService({
    focusTerminalHost: async (terminalId) => (await orca.host.call('terminal.focus', { terminalId })).focused,
    openWorkspaceHost: async (workspaceId) => {
      try {
        return (await orca.host.call('workspace.open', { workspaceId })).opened
      } catch (err) {
        const fsPath = extractWorkspaceFsPath(workspaceId)
        if (!fsPath) throw err
        const list = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
        const match = list?.workspaces.find((w) => canonicalFsPath(w.path) === canonicalFsPath(fsPath))
        if (!match) throw err
        return (await orca.host.call('workspace.open', { workspaceId: match.id })).opened
      }
    },
    focusSessionTabHost: (opts) => focusSessionTabBridge(opts),
    orchestrationDbPath: process.env.ORCA_PT_ORCHESTRATION_DB_PATH || undefined,
    mockMode,
    log: (m) => orca.log(m)
  })

  const aiProviders = createAiProvidersService({
    storage: orca.storage,
    secrets: orca.secrets,
    mockMode,
    log: (m) => orca.log(m)
  })
  const quotaTelemetry = createQuotaTelemetryService({
    listCustomProviders: aiProviders.listProviders,
    getProviderSecret: aiProviders.getProviderSecret,
    probeEndpointQuota: aiProviders.probeEndpointQuota,
    mockMode,
    log: (m) => orca.log(m)
  })

  const reviewManager = createReviewManager({
    getRoles: readRoleConfig, getFacts,
    runCliJson: mockMode ? undefined : runOrcaCliJson,
    storage: orca.storage,
    getHostAgents: async (workspaceId?: string) =>
      (await orca.host.call('agents.list', workspaceId ? { workspaceId } : undefined)).agents,
    getWorkspaceContext: () => readWorkspaceSummaryHost(orca),
    focusTerminalHost: async (terminalId) => (await orca.host.call('terminal.focus', { terminalId })).focused,
    openFileHost: async (workspaceId, filePath) => (await orca.host.call('editor.open', { workspaceId, path: filePath })).opened,
    resolveWorkspaceById: (workspaceId) => resolveWorkspaceByIdHost(orca, workspaceId),
    getSessionWorkerHints: () => agentLive.getSessionWorkerHints(),
    onCliWorkersObserved: (workers) => agentLive.warmWorkerHints(workers),
    getActiveChatSessionId: () => activeChatSessionId,
    onRunUpdated: (run) => {
      orca.panels.post('review.updated', toStrictJson(run))
      fireAndForget('review.updated.statusBar', updateStatusBar())
      fireAndForget('review.updated.push', pushFullState())
    },
    log: (m) => orca.log(m),
    mockMode
  })
  const modelCatalog = createModelCatalogService({ mockMode, log: (m) => orca.log(m) })
  const sessionInspector = createSessionInspector({
    getFacts,
    dbPath: process.env.ORCA_PT_SESSION_DB_PATH || undefined,
    orchestrationDbPath: process.env.ORCA_PT_ORCHESTRATION_DB_PATH || undefined,
    mockMode,
    log: (m) => orca.log(m)
  })
  const activeTurnProbe = createActiveTurnProbe({ mockMode, readProbeStamp: sessionInspector.buildProbeStamp, readPlanTransition: sessionInspector.readPlanTransition, onChanged: () => pushFullState(false) })
  async function applySettingsPatch(patch: Partial<PowertoolsSettings>): Promise<OverviewSnapshot>
  async function applySettingsPatch(patch: Partial<PowertoolsSettings>, opts: { fast?: boolean }): Promise<OverviewSnapshot | SettingsPatchReceipt>
  async function applySettingsPatch(patch: Partial<PowertoolsSettings>, opts?: { fast?: boolean }): Promise<OverviewSnapshot | SettingsPatchReceipt> {
    return enqueueSettingsOp(async () => {
      const prevConsent = currentSettings.translateConsent
      const prepared = await proxyVault.preparePatch(patch, currentSettings)
      const next = mergeSettings({ ...currentSettings, ...prepared.sanitizedPatch })
      try {
        await orca.storage.set('powertoolsPrefs.v2', pickExtendedPrefs(next))
      } catch (err) {
        await prepared.rollback()
        throw err
      }
      currentSettings = next
      const warnings: string[] = []
      const revoke = prevConsent && !next.translateConsent ? translator.revokeConsentAndClear().catch((err) => {
        const message = `翻译授权已即时撤销，但磁盘缓存清理失败: ${err instanceof Error ? err.message : String(err)}`
        orca.log(message)
        return message
      }) : undefined
      const vaultWarn = await prepared.commit()
      if (vaultWarn) warnings.push(vaultWarn)
      const consentWarn = await revoke
      if (consentWarn) warnings.push(consentWarn)
      proxyRequester.invalidateCache()
      await cdpBridge.pushConfigToPages()
      const warning = warnings.join('; ')
      if (opts?.fast) {
        fireAndForget('settings.fast.statusBar', updateStatusBar())
        fireAndForget('settings.fast.push', pushFullState(false))
        return toStrictJson({ ok: true as const, settings: { ...next, customProxyUrl: redactProxyUrl(next.customProxyUrl) }, ...(warning ? { warning } : {}) })
      }
      if (warning) orca.panels.post('toast', { tone: 'warning', message: warning })
      await updateStatusBar()
      return pushFullState(false)
    })
  }
  const cdpBridge = createBridge({
    getSettings: () => currentSettings,
    onTranslateRequest: (payload, signal) => translator.translateText(payload, signal),
    onOpenOverview: () => {
      fireAndForget('page.openOverview.sidebar', openOverviewSidebar())
      fireAndForget('page.openOverview.push', pushFullState())
    },
    onOpenReviewPanel: () => {
      fireAndForget('page.openReview.sidebar', openOverviewSidebar())
      fireAndForget('page.openReview.push', pushFullState())
    },
    onFocusAgentTab: (payload) => agentLive.focusAgent(payload),
    onPageScopeCleared: (prefix) => activeTurnProbe.clearVisibilityPrefix(prefix),
    onAllPagesDetached: () => activeTurnProbe.clearVisibilityPrefix('workspace'),
    getWorkspacePath: () => activeWorkspacePath,
    onPageRpc: (op, payload, rpcCtx) =>
      createPageRpcHandler({
        readSnapshot,
        getSettings: () => currentSettings,
        applySettingsPatch,
        pushFullState,
        updateStatusBar,
        aiProviders,
        translator,
        launcher,
        cdpBridge,
        getModelCatalog: (force) => modelCatalog.getCatalog(force),
        onReviewStart: startReviewAndSchedule, onReviewRereview: rereviewAndSchedule,
        onReviewSendToMain: reviewManager.sendToMain, onReviewOpenLocation: reviewManager.openLocation,
        collaborationRpc: (op, raw) => collaboration[op](raw),
        onActiveSession: setActiveChatSession,
        onOverviewVisibility: (srcKey, vis) => activeTurnProbe.setVisibility(srcKey, vis)
      })(op, payload, rpcCtx),
    inspectShortcuts: launcher.inspectShortcuts,
    log: (m) => orca.log(m),
    mockMode
  })
  focusSessionTabBridge = (opts) => cdpBridge.focusSessionTab(opts)

  function setActiveChatSession(rawId: string): void {
    const sid = rawId.trim()
    if (sid === activeChatSessionId) return
    activeChatSessionId = sid
    activeSessionVersion += 1
    fireAndForget('activeSession.push', pushFullState(false))
  }
  const buildSnapshot = createSnapshotBuilder({
    orca, cdpBridge, proxyRequester, aiProviders, reviewManager, modelCatalog, sessionInspector, quotaTelemetry, proxyVault,
    runOrcaCliJson, readRoleConfig, getFacts, mockMode,
    getSessionVersion: () => activeSessionVersion,
    getState: () => ({ sessionId: activeChatSessionId, settings: currentSettings, pendingManualTranslate }),
    onWorkspace: (sessionId, workspaceId, path, activeSession) => {
      activeChatSessionId = sessionId
      activeWorkspaceId = workspaceId
      if (path !== activeWorkspacePath) { activeWorkspacePath = path; fireAndForget('snapshot.pushConfig', cdpBridge.pushConfigToPages()) }
      activeTurnProbe.syncSession(activeSession)
    }
  })

  const { pushFullState, readSnapshot, dispose: disposeSnapshot } = createSnapshotPump({ build: buildSnapshot, getSessionVersion: () => activeSessionVersion, post: snap => {
    orca.panels.post('state.updated', compactPanelSnapshot(snap))
    fireAndForget('push.telemetryToPages', cdpBridge.pushTelemetryToPages(snap.telemetry))
    fireAndForget('push.snapshotToPages', cdpBridge.pushFullSnapshotToPages(snap))
  } })
  async function updateStatusBar(): Promise<void> {
    const reviews = await reviewManager.listReviews()
    if (reviewManager.hasRunningReviews() || reviewManager.hasPendingPersist()) ensureReviewPollTimer()
    const cdp = await cdpBridge.getStatus()
    await syncStatusBarHost(orca, currentSettings, reviews, cdp)
  }

  async function syncAndPush(proxyProbe = false, telRefresh = false): Promise<WorkerSnapshot> {
    await updateStatusBar()
    return pushFullState(proxyProbe, telRefresh)
  }

  function ensureReviewPollTimer(): void {
    if (mockMode || pollTimer) return
    pollTimer = setInterval(() => {
      if (!reviewManager.hasRunningReviews() && !reviewManager.hasPendingPersist()) { if (pollTimer) { clearInterval(pollTimer); pollTimer = null }; return }
      fireAndForget('review.pollRunningRuns', reviewManager.pollRunningRuns())
    }, 12000)
  }

  async function scheduleReview(action: ReturnType<typeof reviewManager.startReview>) {
    const res = await action
    if ((res.ok && res.run?.status === 'running') || reviewManager.hasRunningReviews() || reviewManager.hasPendingPersist()) {
      ensureReviewPollTimer()
    }
    await updateStatusBar()
    return res
  }
  const invalidReview: ReviewActionResult = { ok: false, error: '审查请求参数无效' }
  function startReviewAndSchedule(raw: unknown) {
    const input = parseReviewStart(raw)
    return input ? scheduleReview(reviewManager.startReview(input)) : Promise.resolve(invalidReview)
  }
  function rereviewAndSchedule(raw: unknown) {
    const input = parseReviewRereview(raw)
    return input ? scheduleReview(reviewManager.rereview(input.reviewId, input.extraNote || '', { explicit: input.explicit })) : Promise.resolve(invalidReview)
  }
  const collaboration = createWorkerCollaboration({
    live: agentLive, roles: rolesStore, getFacts, run: mockMode ? async () => ({ ok: false }) : runOrcaCliJson,
    getWorkspace: () => readWorkspaceSummaryHost(orca), getActiveSessionId: () => activeChatSessionId,
    startReview: input => scheduleReview(reviewManager.startReview(input)), getReviews: () => reviewManager.listReviews(), refresh: () => pushFullState(false)
  })
  registerWorkerPanelHandlers(orca, {
    disposables,
    invalidReview,
    readSnapshot,
    pushFullState,
    syncAndPush,
    clearPendingManualTranslate: () => { pendingManualTranslate = false },
    setActiveChatSession,
    applySettingsPatch,
    collaboration,
    startReviewAndSchedule,
    rereviewAndSchedule,
    ensureReviewPollTimer,
    setProbeVisibility: (source, visible) => activeTurnProbe.setVisibility(source, visible),
    getModelCatalog: (force) => modelCatalog.getCatalog(force),
    openWorkspacePage: cdpBridge.openWorkspacePage,
    translateText: (input, signal) => translator.translateText(input as Parameters<typeof translator.translateText>[0], signal),
    clearTranslationCache: () => translator.clearCache(),
    reviewManager,
    aiProviders,
    launcher,
    cdpBridge,
    parseReviewSendToMain
  })

  disposables.push(
    orca.commands.register('powertools.openOverview', async () => {
      const res = await openOverviewSidebar()
      await pushFullState(false)
      return res.ok ? '已在右侧边栏打开「协作与审查概览」面板' : `无法打开概览面板：${res.error || '未知错误'}`
    }),
    orca.commands.register('powertools.toggleReasoning', async () => {
      const res = await applySettingsPatch({ autoExpandReasoning: !currentSettings.autoExpandReasoning })
      return res.settings.autoExpandReasoning ? '已开启推理自动展开' : '已关闭推理自动展开'
    }),
    orca.commands.register('powertools.translateSelection', async () => {
      const triggered = await cdpBridge.triggerSelectionTranslate()
      if (triggered) return '已对当前选区弹出译文卡'
      const openedWs = await cdpBridge.openWorkspacePage('settings', { category: 'translate', action: 'manualTranslate' }).catch(() => false)
      if (openedWs) return '当前未检测到有效文字选区，已打开 Powertools 工作台手动试译框'
      pendingManualTranslate = true
      const openRes = await openOverviewSidebar()
      orca.panels.post('openManualTranslate', toStrictJson({ reason: 'no_selection_or_cdp' }))
      await pushFullState(false)
      return openRes.ok ? '未检测到有效选区且页面增强未连接，已在概览面板准备应急手动试译框' : `未检测到有效选中文本，且打开面板失败：${openRes.error || '请稍后重试'}`
    }),
    orca.commands.register('powertools.reviewDiff', async () => {
      const res = await startReviewAndSchedule({ scope: 'diff' })
      return res.ok ? (res.run?.summary || '已触发 Diff 审查') : `发起 Diff 审查失败：${res.error || '未知错误'}`
    }),
    orca.commands.register('powertools.reviewPlan', async () => {
      const res = await startReviewAndSchedule({ scope: 'plan' })
      return res.ok ? (res.run?.summary || '已触发方案审查') : `发起方案审查失败：${res.error || '未知错误'}`
    }),
    orca.commands.register('powertools.patchShortcut', async () => {
      const res = await launcher.patchShortcuts(true)
      await pushFullState(false)
      return res.message
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', () => {
      fireAndForget('event.workspaceChanged', readWorkspaceSummaryHost(orca).then((ws) => {
        const nextWsId = ws.workspaceId || ''
        const nextWsPath = ws.path || ''
        if (nextWsId !== activeWorkspaceId || nextWsPath !== activeWorkspacePath) {
          activeWorkspaceId = nextWsId
          activeWorkspacePath = nextWsPath
          if (activeChatSessionId) {
            const check = sessionInspector.inspectSession(activeChatSessionId, ws.workspaceId, ws.path)
            if (!check || ((ws.workspaceId || ws.path) && (!check.workspaceId || !matchesWorkspaceFilter(check.workspaceId, ws.workspaceId, ws.path)))) {
              activeChatSessionId = ''
              activeSessionVersion += 1
            }
          }
        }
        return cdpBridge.pushConfigToPages()
      }).then(() => pushFullState(false)))
    }),
    orca.events.on('agent.status.changed', (ev) => {
      const sid = String((ev as { sessionId?: string } | undefined)?.sessionId || '').trim()
      if (sid && reviewManager.hasRunningReviews()) {
        fireAndForget('event.agentStatus.listReviews', reviewManager.listReviews().then((rs) => {
          for (const r of rs) if (r.status === 'running' && r.reviewSessionId === sid) fireAndForget('event.agentStatus.pollReview', reviewManager.pollReview(r.id))
        }))
      }
      const forceDebounce = process.env.ORCA_PT_FORCE_STATUS_DEBOUNCE === '1'
      if (mockMode && !forceDebounce) { fireAndForget('event.agentStatus.push', pushFullState(false)); return }
      const delay = Math.max(20, Number(process.env.ORCA_PT_STATUS_DEBOUNCE_MS || '750'))
      if (!statusPushTimer) statusPushTimer = setTimeout(() => { statusPushTimer = null; fireAndForget('event.agentStatus.debouncedPush', pushFullState(false)) }, delay)
    }),
    orca.settings.onDidChange(() => {
      fireAndForget('settings.onDidChange', enqueueSettingsOp(async () => {
        const latest = (await orca.settings.get().catch(() => null)) as Record<string, unknown> | null
        if (!latest || Object.keys(latest).length === 0) return
        if (typeof latest.customProxyUrl === 'string' && latest.customProxyUrl) {
          await proxyVault.scrubAndSyncConfiguredProxy(String(latest.customProxyUrl))
          currentSettings = { ...currentSettings, customProxyUrl: redactProxyUrl(currentSettings.customProxyUrl) }
          await cdpBridge.pushConfigToPages(); await updateStatusBar(); await pushFullState(false)
        }
      }))
    })
  )

  cleanupHook = async () => {
    try {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
      if (statusPushTimer) { clearTimeout(statusPushTimer); statusPushTimer = null }
      activeTurnProbe.dispose(); disposeSnapshot()
      await cdpBridge.stop()
    } finally {
      for (const d of disposables) { try { d.dispose() } catch {} }
      restoreRejectionGuard()
    }
  }
  await cdpBridge.start()
  await updateStatusBar()
  if (!mockMode) fireAndForget('activate.initialPush', pushFullState(false))
}
export async function deactivate(): Promise<void> {
  const cleanup = cleanupHook
  cleanupHook = null
  await cleanup?.()
}
