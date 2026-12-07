import { registerCollaborationHandlers, type CollaborationHandlers } from './worker-collaboration.ts'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { PluginRequests } from 'orca'
import type { createAiProvidersService } from './ai-providers.ts'
import { toStrictJson } from './json-safe.ts'
import type {
  CdpStatus, ModelCatalogSnapshot, OverviewSnapshot, PatchShortcutResult,
  PowertoolsSettings, ReviewActionResult, TelemetrySummary, TranslateResult, WorkspacePageTab
} from './protocol.ts'
import {
  handleProviderRpc,
  parseReviewImportReport, parseReviewOpenLocation, parseReviewPoll, parseSettingsPatch
} from './worker-prefs.ts'

type Snapshot = OverviewSnapshot & { telemetry: TelemetrySummary }
type SendToMainInput = { reviewId: string; findingIds: string[]; sessionId?: string }
type SettingsPatchReceipt = { ok: true; settings: PowertoolsSettings; warning?: string }

/** 面板通道依赖：签名与 worker.ts 中的实现一一对应，返回值即 PluginRequests 契约的 output。 */
export interface WorkerPanelContext {
  disposables: Disposable[]
  invalidReview: ReviewActionResult
  readSnapshot: () => Promise<OverviewSnapshot>
  pushFullState: (fast?: boolean, force?: boolean) => Promise<Snapshot>
  syncAndPush: () => Promise<unknown>
  clearPendingManualTranslate: () => void
  setActiveChatSession: (sid: string) => void
  applySettingsPatch: {
    (patch: Partial<PowertoolsSettings>): Promise<OverviewSnapshot>
    (patch: Partial<PowertoolsSettings>, opts: { fast?: boolean }): Promise<OverviewSnapshot | SettingsPatchReceipt>
  }
  collaboration: CollaborationHandlers
  startReviewAndSchedule: (raw: unknown) => Promise<ReviewActionResult>
  rereviewAndSchedule: (raw: unknown) => Promise<ReviewActionResult>
  ensureReviewPollTimer: () => void
  setProbeVisibility: (source: 'panel' | 'workspace', visible: boolean) => void
  getModelCatalog: (force: boolean) => Promise<ModelCatalogSnapshot>
  openWorkspacePage: (tab?: WorkspacePageTab) => Promise<boolean>
  translateText: (input: unknown, signal?: AbortSignal) => Promise<TranslateResult>
  clearTranslationCache: () => Promise<number>
  reviewManager: {
    pollReview(id: string): Promise<ReviewActionResult>
    hasRunningReviews(): boolean
    hasPendingPersist(): boolean
    sendToMain(input: SendToMainInput): Promise<PluginRequests['review.sendToMain']['output']>
    openLocation(input: NonNullable<ReturnType<typeof parseReviewOpenLocation>>): Promise<PluginRequests['review.openLocation']['output']>
    importReport(input: NonNullable<ReturnType<typeof parseReviewImportReport>>): Promise<ReviewActionResult>
  }
  aiProviders: ReturnType<typeof createAiProvidersService>
  launcher: {
    patchShortcuts(apply: boolean): Promise<PatchShortcutResult>
    restoreShortcuts(): Promise<PatchShortcutResult>
  }
  cdpBridge: {
    scanAndAttach(): Promise<unknown>
    getStatus(): Promise<CdpStatus>
  }
  parseReviewSendToMain: (raw: unknown) => SendToMainInput | undefined
}

const WORKSPACE_PAGE_TABS: readonly WorkspacePageTab[] = ['overview', 'quotas', 'collab', 'providers', 'settings']

/** 工作台页签的唯一契约：只接受公开类型声明的五个页签。 */
function isWorkspacePageTab(value: unknown): value is WorkspacePageTab {
  return typeof value === 'string' && (WORKSPACE_PAGE_TABS as readonly string[]).includes(value)
}

export function registerWorkerPanelHandlers(
  orca: OrcaWorkerApi,
  ctx: WorkerPanelContext
): void {
  const { disposables, invalidReview, reviewManager, collaboration, aiProviders, launcher, cdpBridge } = ctx
  registerCollaborationHandlers(orca, disposables, collaboration)
  const providerDeps = { aiProviders, pushFullState: ctx.pushFullState, log: (msg: string) => orca.log(msg) }
  disposables.push(
    orca.panels.handle('overview.getState', () => ctx.readSnapshot()),
    orca.panels.handle('overview.refresh', async () => ctx.pushFullState(true, true)),
    orca.panels.handle('overview.consumeManualTranslateFlag', async () => { ctx.clearPendingManualTranslate(); return toStrictJson({ ok: true }) }),
    orca.panels.handle('overview.visibility', async (input) => {
      const p = (input && typeof input === 'object' ? input : {}) as { visible?: boolean; source?: string }
      ctx.setProbeVisibility(p.source === 'workspace' ? 'workspace' : 'panel', Boolean(p.visible))
      return toStrictJson({ ok: true })
    }),
    orca.panels.handle('settings.update', (patch) => ctx.applySettingsPatch(parseSettingsPatch(patch))),
    orca.panels.handle('settings.patchFast', (patch) => ctx.applySettingsPatch(parseSettingsPatch(patch), { fast: true })),
    orca.panels.handle('models.catalog', async (input) => ctx.getModelCatalog(Boolean((input as { force?: boolean } | undefined)?.force))),
    orca.panels.handle('workspacePage.open', async (input) => {
      if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) return { ok: false, opened: false }
      const tab: unknown = input?.tab
      if (tab !== undefined && !isWorkspacePageTab(tab)) return { ok: false, opened: false }
      return toStrictJson({ ok: true, opened: await ctx.openWorkspacePage(tab) })
    }),
    orca.panels.handle('session.setActive', async (input) => {
      ctx.setActiveChatSession(typeof input?.sessionId === 'string' ? input.sessionId : '')
      return toStrictJson({ ok: true })
    }),
    orca.panels.handle('translate.text', async (input, callCtx) => ctx.translateText(input, callCtx.signal)),
    orca.panels.handle('translate.clearCache', async () => toStrictJson({ ok: true, clearedCount: await ctx.clearTranslationCache() })),
    orca.panels.handle('review.start', ctx.startReviewAndSchedule),
    orca.panels.handle('review.rereview', ctx.rereviewAndSchedule),
    orca.panels.handle('review.poll', async (raw) => {
      const input = parseReviewPoll(raw)
      if (!input) return invalidReview
      const res = await reviewManager.pollReview(input.reviewId)
      if (reviewManager.hasRunningReviews() || reviewManager.hasPendingPersist()) ctx.ensureReviewPollTimer()
      return res
    }),
    orca.panels.handle('review.sendToMain', async (raw): Promise<PluginRequests['review.sendToMain']['output']> => {
      const input = ctx.parseReviewSendToMain(raw)
      return input ? reviewManager.sendToMain(input) : invalidReview
    }),
    orca.panels.handle('review.openLocation', async (raw): Promise<PluginRequests['review.openLocation']['output']> => {
      const input = parseReviewOpenLocation(raw)
      return input ? reviewManager.openLocation(input) : invalidReview
    }),
    orca.panels.handle('review.importReport', async (raw) => {
      const input = parseReviewImportReport(raw)
      return input ? reviewManager.importReport(input) : invalidReview
    }),
    orca.panels.handle('providers.upsert', async (input) => handleProviderRpc('providers.upsert', input, providerDeps) as Promise<PluginRequests['providers.upsert']['output']>),
    orca.panels.handle('providers.delete', async (input) => handleProviderRpc('providers.delete', input, providerDeps) as Promise<PluginRequests['providers.delete']['output']>),
    orca.panels.handle('providers.reorder', async (input) => handleProviderRpc('providers.reorder', input, providerDeps) as Promise<PluginRequests['providers.reorder']['output']>),
    orca.panels.handle('providers.fetchModels', async (input) => handleProviderRpc('providers.fetchModels', input, providerDeps) as Promise<PluginRequests['providers.fetchModels']['output']>),
    orca.panels.handle('providers.test', async (input) => handleProviderRpc('providers.test', input, providerDeps) as Promise<PluginRequests['providers.test']['output']>),
    orca.panels.handle('providers.importAgy', async () => handleProviderRpc('providers.importAgy', {}, providerDeps) as Promise<PluginRequests['providers.importAgy']['output']>),
    orca.panels.handle('telemetry.refresh', async () => (await ctx.pushFullState(false, true)).telemetry),
    orca.panels.handle('cdp.patchShortcut', async (input) => { const res = await launcher.patchShortcuts(input?.apply ?? true); await ctx.syncAndPush(); return res }),
    orca.panels.handle('cdp.restoreShortcut', async () => { const res = await launcher.restoreShortcuts(); await ctx.syncAndPush(); return res }),
    orca.panels.handle('cdp.reconnect', async () => { await cdpBridge.scanAndAttach(); const status = await cdpBridge.getStatus(); await ctx.syncAndPush(); return status })
  )
}
