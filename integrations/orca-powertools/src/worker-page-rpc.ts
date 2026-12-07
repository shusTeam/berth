import type { PluginRequests } from 'orca'
import type { PowertoolsSettings } from './protocol.ts'
import type { createAiProvidersService } from './ai-providers.ts'
import type { createCdpBridge } from './cdp-client.ts'
import type { createLauncherHelper } from './launcher-helper.ts'
import type { createTranslator } from './translator.ts'
import { hasProxyCredentials } from './proxy.ts'
import { isCollaborationRpc, type CollaborationOp } from './collaboration-rpc-ops.ts'
import { isPlainObj, handleProviderRpc, mergeSettings, parseSettingsPatch, parseReviewStart, parseReviewRereview, parseReviewSendToMain, parseReviewOpenLocation, pickExtendedPrefs } from './worker-prefs.ts'
import { DEFAULT_SETTINGS } from './protocol.ts'

type ReviewInput<K extends keyof PluginRequests> = PluginRequests[K] extends { input: infer Input } ? Input : never
const invalidReviewInput = { ok: false, error: '审查请求参数无效' }

async function importSettings(raw: unknown, apply: (patch: Partial<PowertoolsSettings>) => Promise<unknown>) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 128 * 1024 || !raw.trim()) return { ok: false, error: '设置 JSON 不能为空或超过 128 KB' }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { ok: false, error: '设置 JSON 格式无效' } }
  const source = isPlainObj(parsed) && Object.hasOwn(parsed, 'settings') ? parsed.settings : parsed
  if (!isPlainObj(source)) return { ok: false, error: '设置必须是 JSON 对象' }
  const patch = parseSettingsPatch(source, false)
  const keys = Object.keys(patch)
  if (!keys.length) return { ok: false, error: '没有可导入的有效设置' }
  const strippedProxyAuth = typeof patch.customProxyUrl === 'string' && hasProxyCredentials(patch.customProxyUrl)
  const normalized = mergeSettings(patch)
  for (const key of keys) patch[key] = normalized[key]
  const result = await apply(patch)
  if (isPlainObj(result) && result.ok === false) return result
  return { ok: true, appliedCount: keys.length, strippedProxyAuth, ...settingsWarning(result) }
}

function settingsWarning(result: unknown): { warning?: string } {
  return isPlainObj(result) && typeof result.warning === 'string' && result.warning ? { warning: result.warning } : {}
}

export function createPageRpcHandler(deps: {
  readSnapshot: () => Promise<unknown>
  getSettings?: () => PowertoolsSettings
  applySettingsPatch: (patch: Partial<PowertoolsSettings>, opts?: { fast?: boolean }) => Promise<unknown>
  pushFullState: (forceProxyProbe?: boolean, forceTelemetryRefresh?: boolean) => Promise<unknown>
  updateStatusBar: () => Promise<void>
  log?: (msg: string) => void
  aiProviders: ReturnType<typeof createAiProvidersService>
  translator: ReturnType<typeof createTranslator>
  launcher: ReturnType<typeof createLauncherHelper>
  cdpBridge: ReturnType<typeof createCdpBridge>
  getModelCatalog?: (force?: boolean) => Promise<unknown>
  onActiveSession?: (sessionId: string) => void
  onOverviewVisibility?: (sourceKey: string, visible: boolean) => void
  onReviewStart?: (input: ReviewInput<'review.start'>) => Promise<unknown>
  onReviewRereview?: (input: ReviewInput<'review.rereview'>) => Promise<unknown>
  onReviewSendToMain?: (input: ReviewInput<'review.sendToMain'>) => Promise<unknown>
  onReviewOpenLocation?: (input: ReviewInput<'review.openLocation'>) => Promise<unknown>
  collaborationRpc?: (op: CollaborationOp, raw: unknown) => Promise<unknown>
}) {
  const applyFast = (patch: Partial<PowertoolsSettings>) => deps.applySettingsPatch(patch, { fast: true })
  return async function handlePageRpc(op: string, rawPayload: unknown, rpcCtx?: { targetId: string; executionContextId: number }): Promise<unknown> {
    if (!isPlainObj(rawPayload)) return { ok: false, error: '请求参数格式无效' }
    const payload = rawPayload
    if (op === 'getFullState') return deps.readSnapshot()
    if (op === 'activeSession') {
      if (typeof payload.sessionId !== 'string') return { ok: false, error: '会话 ID 格式无效' }
      deps.onActiveSession?.(payload.sessionId)
      return { ok: true }
    }
    if (op === 'overview.visibility') {
      if (typeof payload.visible !== 'boolean') return { ok: false, error: '可见性参数无效' }
      const srcKey = rpcCtx ? `workspace:${rpcCtx.targetId}:${rpcCtx.executionContextId}` : (payload.source === 'panel' ? 'panel' : 'workspace')
      deps.onOverviewVisibility?.(srcKey, payload.visible)
      return { ok: true }
    }
    if (op === 'updateSettings') return applyFast(parseSettingsPatch(payload))
    if (op === 'settings.export') {
      const snapshot = deps.getSettings ? { settings: deps.getSettings() } : await deps.readSnapshot()
      const settings = mergeSettings(isPlainObj(snapshot) ? snapshot.settings : undefined)
      const json = JSON.stringify({ version: 1, plugin: 'orca-powertools', settings: pickExtendedPrefs(settings) }, null, 2)
      return { ok: true, json, strippedProxyAuth: true }
    }
    if (op === 'settings.import') return importSettings(payload.json, applyFast)
    if (op === 'settings.reset') {
      const result = await applyFast({ ...DEFAULT_SETTINGS, clearProxyAuth: true })
      if (isPlainObj(result) && result.ok === false) return result
      const settings = isPlainObj(result) ? result.settings : undefined
      return { ok: true, settings: mergeSettings(settings), ...settingsWarning(result) }
    }
    if (op === 'review.start') {
      const input = parseReviewStart(payload)
      return input && deps.onReviewStart ? deps.onReviewStart(input) : invalidReviewInput
    }
    if (op === 'review.rereview') {
      const input = parseReviewRereview(payload)
      return input && deps.onReviewRereview ? deps.onReviewRereview(input) : invalidReviewInput
    }
    if (op === 'review.sendToMain') {
      const input = parseReviewSendToMain(payload)
      return input && deps.onReviewSendToMain ? deps.onReviewSendToMain(input) : invalidReviewInput
    }
    if (op === 'review.openLocation') {
      const input = parseReviewOpenLocation(payload)
      return input && deps.onReviewOpenLocation ? deps.onReviewOpenLocation(input) : invalidReviewInput
    }
    if (isCollaborationRpc(op) && deps.collaborationRpc) return deps.collaborationRpc(op, payload)
    if (op.startsWith('providers.')) return handleProviderRpc(op, payload, deps)
    if (op === 'telemetry.refresh') return deps.pushFullState(true, true)
    if (op === 'models.catalog') return deps.getModelCatalog ? deps.getModelCatalog(payload.force === true) : { source: 'fallback', codexDefaultModel: '', codexDefaultEffort: '', models: [], updatedAt: Date.now() }
    if (op === 'translate.manual') {
      const text = typeof payload.text === 'string' ? payload.text : ''
      const targetLang = payload.targetLang === 'en' ? 'en' : 'zh-CN'
      const mode = payload.mode === 'bilingual' ? 'bilingual' : 'replace'
      return deps.translator.translateText({ text, targetLang, mode, ephemeral: true })
    }
    if (op === 'translate.clearCache') return { ok: true, clearedCount: await deps.translator.clearCache() }
    if (op === 'cdp.patchShortcut') {
      if (payload.apply !== undefined && typeof payload.apply !== 'boolean') return { ok: false, error: '快捷方式请求参数无效' }
      const res = await deps.launcher.patchShortcuts(payload.apply ?? true)
      await deps.pushFullState(false); await deps.updateStatusBar(); return res
    }
    if (op === 'cdp.restoreShortcut') {
      const res = await deps.launcher.restoreShortcuts()
      await deps.pushFullState(false); await deps.updateStatusBar(); return res
    }
    if (op === 'cdp.reconnect') {
      await deps.cdpBridge.scanAndAttach()
      const status = await deps.cdpBridge.getStatus()
      await deps.updateStatusBar(); await deps.pushFullState(false); return status
    }
    return { ok: false, error: `未知操作: ${op}` }
  }
}
