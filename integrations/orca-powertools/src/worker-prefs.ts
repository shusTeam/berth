import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { HostParams, HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import type { PluginRequests } from 'orca'
import type { createAiProvidersService } from './ai-providers.ts'
import { toStrictJson } from './json-safe.ts'
import { redactProxyUrl } from './proxy.ts'
import { fireAndForget } from './fire-and-forget.ts'
import { DEFAULT_SETTINGS, type AiProtocol, type AiProviderEndpointInput, type OverviewSnapshot, type PowertoolsSettings, type UpsertAiProviderInput } from './protocol.ts'
import { extractWorkspaceFsPath, matchesWorkspaceFilter } from './review-cli.ts'
import { isAgentEffort, isValidAgentId, sanitizeModelId, onlyKeys } from './agent-roles.ts'
import { isWorkspaceId } from './orchestration-input.ts'
import type { createSessionInspector } from './session-inspector.ts'

const execFileAsync = promisify(execFile)

export const EXTENDED_PREF_KEYS = [
  'enabled', 'claudeModelPicker', 'pinnedComposerModels',
  'sleekScrollbar', 'autoExpandReasoning', 'progressOrb', 'progressOrbMotion',
  'composerSpeedPill', 'statusBarQuotas', 'hideIdleOfficialQuotas',
  'effortRheostatStyle', 'effortRheostatSound', 'composerContextRing', 'composerQuotaRing',
  'composerIndicatorTone', 'composerIndicatorCompact',
  'selectionTranslateFab', 'translateConsent', 'autoTranslateReasoning', 'targetLang', 'translateMode',
  'translateEngine', 'proxyMode', 'customProxyUrl',
  'sidebarWorktreeView', 'chatScrollGuard', 'dismissedAdoptHash', 'compactCompletedSubtrees'
] as const

export const MANIFEST_SETTING_KEYS = new Set<string>()

export function pickExtendedPrefs(settings: PowertoolsSettings): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = { migratedManifestV1: true }
  for (const k of EXTENDED_PREF_KEYS) {
    const value = settings[k]
    if (value !== undefined) out[k] = value
  }
  return out
}

export function parseSettingsPatch(raw: unknown, acceptClearProxyAuth = true): Partial<PowertoolsSettings> {
  const patch: Record<string, string | boolean> = {}
  if (!isPlainObj(raw)) return patch
  for (const key of EXTENDED_PREF_KEYS) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
      if (typeof value === 'boolean') patch[key] = value
      continue
    }
    if (typeof value !== 'string') continue
    switch (key) {
      case 'pinnedComposerModels': patch[key] = value.replace(/\u00b7/g, ' ').trim().slice(0, 2000); break
      case 'customProxyUrl': if (!value.trim() || redactProxyUrl(value)) patch[key] = value; break
      case 'sidebarWorktreeView': if (value === 'native' || value === 'tree') patch[key] = value; break
      case 'dismissedAdoptHash': if (!value || /^[a-f0-9]{64}$/.test(value)) patch[key] = value; break
      case 'targetLang': if (value === 'zh-CN' || value === 'en') patch[key] = value; break
      case 'translateMode': if (value === 'bilingual' || value === 'replace') patch[key] = value; break
      case 'translateEngine': if (value === 'auto' || value === 'google' || value === 'edge') patch[key] = value; break
      case 'proxyMode': if (value === 'auto' || value === 'custom' || value === 'direct') patch[key] = value; break
      case 'effortRheostatStyle': if (value === 'rheostat' || value === 'minimal') patch[key] = value; break
      case 'composerIndicatorTone': if (value === 'semantic' || value === 'muted') patch[key] = value; break
      case 'progressOrbMotion': if (value === 'auto' || value === 'always') patch[key] = value; break
    }
  }
  if (acceptClearProxyAuth && typeof raw.clearProxyAuth === 'boolean') patch.clearProxyAuth = raw.clearProxyAuth
  return patch
}

export function mergeSettings(raw: unknown): PowertoolsSettings {
  const patch = parseSettingsPatch(raw, false)
  return { ...DEFAULT_SETTINGS, ...patch, customProxyUrl: redactProxyUrl(patch.customProxyUrl ?? '') }
}

export function computeStableSnapshotDigest(snap: OverviewSnapshot): string {
  return JSON.stringify({
    ...snap,
    seq: 0,
    updatedAt: 0,
    ...(snap.telemetry ? { telemetry: { ...snap.telemetry, updatedAt: 0 } } : {}),
    ...(snap.modelCatalog ? { modelCatalog: { ...snap.modelCatalog, updatedAt: 0 } } : {})
  })
}

export type WorkspaceHostApi = {
  host: {
    call: {
      (method: 'workspace.readContext'): Promise<HostResult<'workspace.readContext'>>
      (method: 'workspace.list', params?: HostParams<'workspace.list'>): Promise<HostResult<'workspace.list'>>
    }
  }
}

export async function readWorkspaceSummaryHost(orca: WorkspaceHostApi): Promise<OverviewSnapshot['workspace'] & { terminals: Array<{ id: string; title?: string }> }> {
  try {
    const ctx = await orca.host.call('workspace.readContext')
    const rawCtxWsId = typeof ctx?.workspaceId === 'string' ? ctx.workspaceId.trim() : ''
    let resolvedId: string | undefined = rawCtxWsId || undefined
    let resolvedPath = extractWorkspaceFsPath(rawCtxWsId)
    let resolvedKind: 'worktree' | 'folder' | undefined
    if (resolvedId) {
      const list = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
      const workspaces = Array.isArray(list?.workspaces) ? list.workspaces : []
      const match = workspaces.find((w) => w && w.id === resolvedId)
      if (match && typeof match.path === 'string' && match.path.trim()) {
        resolvedId = match.id
        resolvedPath = match.path.trim()
        resolvedKind = match.kind
      }
    }
    return toStrictJson({
      ...(resolvedId ? { workspaceId: resolvedId } : {}),
      ...(resolvedKind ? { workspaceKind: resolvedKind } : {}),
      displayName: ctx?.displayName || '当前工作区',
      branch: ctx?.branch || '未知',
      path: resolvedPath,
      terminals: ctx?.terminals ?? []
    })
  } catch {
    return toStrictJson({ displayName: '当前工作区', branch: '未知', path: '', terminals: [] })
  }
}

export async function resolveWorkspaceByIdHost(orca: WorkspaceHostApi, workspaceId: string) {
  try {
    const list = await orca.host.call('workspace.list', { includeStatus: false })
    const workspaces = Array.isArray(list?.workspaces) ? list.workspaces : []
    const match = workspaces.find((w) => w && w.id === workspaceId)
    if (match && typeof match.path === 'string' && match.path.trim()) {
      return { workspaceId: match.id, workspaceKind: match.kind, path: match.path.trim(), displayName: match.name || match.branch || '当前工作区', branch: match.branch || '未知' }
    }
  } catch {}
  return null
}

export async function resolveSnapshotSession(
  orca: WorkspaceHostApi,
  workspace: Awaited<ReturnType<typeof readWorkspaceSummaryHost>>,
  sessionId: string,
  inspect: ReturnType<typeof createSessionInspector>['inspectSession']
) {
  const hasWs = Boolean(String(workspace.workspaceId || '').trim() || String(workspace.path || '').trim())
  let activeSession = inspect(sessionId, workspace.workspaceId, workspace.path)
  if (sessionId && hasWs && (!activeSession || !activeSession.workspaceId || !matchesWorkspaceFilter(activeSession.workspaceId, workspace.workspaceId, workspace.path))) {
    sessionId = ''
    activeSession = inspect('', workspace.workspaceId, workspace.path)
  }
  if (!hasWs && sessionId && activeSession?.workspaceId) {
    const resolved = await resolveWorkspaceByIdHost(orca, activeSession.workspaceId)
    if (resolved) workspace = { ...workspace, ...resolved }
  }
  return { workspace, sessionId, activeSession }
}

export async function openOverviewSidebarHost(
  mockMode: boolean,
  resolveCli: () => string,
  log: (msg: string) => void
): Promise<{ ok: boolean; error?: string }> {
  if (mockMode) return { ok: true }
  try {
    const bin = resolveCli()
    await execFileAsync(bin, ['plugin', 'open', 'local.powertools', '--environment', 'local', '--panel', 'overview', '--json'], {
      timeout: 4000,
      windowsHide: true
    })
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log(`打开概览面板失败: ${msg}`)
    return { ok: false, error: msg }
  }
}

export function statusBarView(
  settings: PowertoolsSettings,
  reviews: Array<{ status: string; findings: Array<{ severity: string; resolved?: boolean }> }>,
  cdp: { connected: boolean; mountedCount: number }
): { text: string; tone: 'neutral' | 'accent' | 'danger' | 'success'; tooltip: string } {
  const running = reviews.filter((r) => r.status === 'running').length
  // 只统计最近一次审查里尚未解决的 P0
  const p0Count = reviews.slice(0, 1).flatMap((r) => r.findings).filter((f) => f.severity === 'P0' && f.resolved !== true).length
  const text = !settings.enabled
    ? 'Powertools 已暂停'
    : running > 0
      ? `Powertools 审查中 (${running})`
      : p0Count > 0
        ? `Powertools P0×${p0Count}`
        : cdp.connected
          ? 'Powertools 已接入'
          : 'Powertools 待命'
  const tone = !settings.enabled ? 'neutral' : running > 0 ? 'accent' : p0Count > 0 ? 'danger' : cdp.connected ? 'success' : 'neutral'
  const tooltip = `Berth Powertools：界面增强${settings.enabled ? '已启用' : '已关闭'}，${cdp.connected ? `已连接 Orca 页面 ${cdp.mountedCount} 个` : '未连接 Orca 页面'}`
  return { text, tone, tooltip }
}

export async function syncStatusBarHost(
  orca: OrcaWorkerApi,
  settings: PowertoolsSettings,
  reviews: Array<{ status: string; findings: Array<{ severity: string; resolved?: boolean }> }>,
  cdp: { connected: boolean; mountedCount: number }
): Promise<void> {
  const { text, tone, tooltip } = statusBarView(settings, reviews, cdp)
  await orca.host
    .call('statusBar.update', { id: 'powertools-status', text, tone, tooltip })
    .catch(() => undefined)
}

const AI_PROTOCOLS = new Set<AiProtocol>(['openai', 'openai-responses', 'anthropic', 'gemini'])

export function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v))
}

function isStringOrStringArray(v: unknown): v is string | string[] {
  return typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))
}

export function parseUpsertProviderInput(raw: unknown): { ok: true; input: UpsertAiProviderInput } | { ok: false; error: string; field?: string } {
  if (!isPlainObj(raw)) return { ok: false, error: '请求参数格式无效' }
  const payload = raw
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  const baseUrl = typeof payload.baseUrl === 'string' ? payload.baseUrl.trim() : ''
  const protocol = typeof payload.protocol === 'string' ? payload.protocol.trim() : ''
  if (!name) return { ok: false, error: '供应商名称不能为空', field: 'name' }
  if (!baseUrl) return { ok: false, error: '接口地址不能为空', field: 'baseUrl' }
  if (!AI_PROTOCOLS.has(protocol as AiProtocol)) return { ok: false, error: `不支持的协议类型: ${protocol || '空'}`, field: 'protocol' }
  if (payload.id !== undefined && typeof payload.id !== 'string') return { ok: false, error: '供应商 ID 类型无效' }
  if (payload.clientRequestId !== undefined && (typeof payload.clientRequestId !== 'string' || payload.clientRequestId.length > 80)) return { ok: false, error: '提交标识无效' }
  if (payload.apiKey !== undefined && typeof payload.apiKey !== 'string') return { ok: false, error: 'API Key 类型无效', field: 'apiKey' }
  if (payload.billingEndpoint !== undefined && typeof payload.billingEndpoint !== 'string') return { ok: false, error: '额度接口地址类型无效', field: 'billingEndpoint' }
  if (payload.clearApiKey !== undefined && typeof payload.clearApiKey !== 'boolean') return { ok: false, error: 'clearApiKey 类型无效' }
  if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') return { ok: false, error: 'enabled 类型无效' }
  if (payload.models !== undefined && !isStringOrStringArray(payload.models)) return { ok: false, error: 'models 字段类型无效' }
  if (payload.discoveredModels !== undefined && !isStringOrStringArray(payload.discoveredModels)) return { ok: false, error: 'discoveredModels 字段类型无效' }
  return {
    ok: true,
    input: {
      ...(typeof payload.id === 'string' && payload.id.trim() ? { id: payload.id.trim() } : {}),
      ...(typeof payload.clientRequestId === 'string' && payload.clientRequestId.trim() ? { clientRequestId: payload.clientRequestId.trim() } : {}),
      name,
      protocol: protocol as AiProtocol,
      baseUrl,
      ...(typeof payload.apiKey === 'string' ? { apiKey: payload.apiKey } : {}),
      ...(typeof payload.clearApiKey === 'boolean' ? { clearApiKey: payload.clearApiKey } : {}),
      ...(payload.models !== undefined ? { models: payload.models } : {}),
      ...(payload.discoveredModels !== undefined ? { discoveredModels: payload.discoveredModels } : {}),
      ...(typeof payload.billingEndpoint === 'string' ? { billingEndpoint: payload.billingEndpoint } : {}),
      ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {})
    }
  }
}

function parseProviderEndpoint(payload: Record<string, unknown>): AiProviderEndpointInput | null {
  const protocol = typeof payload.protocol === 'string' ? payload.protocol.trim() : ''
  const baseUrl = typeof payload.baseUrl === 'string' ? payload.baseUrl.trim() : ''
  if (!AI_PROTOCOLS.has(protocol as AiProtocol) || !baseUrl) return null
  return {
    protocol: protocol as AiProtocol,
    baseUrl,
    ...(typeof payload.apiKey === 'string' ? { apiKey: payload.apiKey } : {}),
    ...(typeof payload.id === 'string' && payload.id.trim() ? { id: payload.id.trim() } : {})
  }
}

/**
 * 供应商操作的唯一入口（页面 RPC 与面板通道共用）：写操作立即返回结果，
 * 状态推送与额度强制刷新放到后台，避免拖过页面 RPC 超时后被重试成重复供应商。
 * 返回 undefined 表示不是供应商操作。
 */
export async function handleProviderRpc(
  op: string,
  raw: unknown,
  deps: { aiProviders: ReturnType<typeof createAiProvidersService>; pushFullState: (forceProxyProbe?: boolean, forceTelemetryRefresh?: boolean) => Promise<unknown>; log?: (msg: string) => void }
): Promise<unknown> {
  if (!op.startsWith('providers.')) return undefined
  const payload = isPlainObj(raw) ? raw : {}
  const refresh = () => fireAndForget('providers.refresh', () => deps.pushFullState(false, false).then(() => deps.pushFullState(false, true)), deps.log)
  const after = <T extends { ok: boolean }>(res: T, changed = res.ok): T => { if (changed) refresh(); return res }
  if (op === 'providers.upsert') {
    const checked = parseUpsertProviderInput(raw)
    return checked.ok ? after(await deps.aiProviders.upsertProvider(checked.input)) : checked
  }
  if (op === 'providers.delete') {
    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    return id ? after(await deps.aiProviders.deleteProvider(id)) : { ok: false, error: '缺少供应商 ID' }
  }
  if (op === 'providers.reorder') {
    const ids = Array.isArray(payload.ids) && payload.ids.length <= 200 && payload.ids.every((x) => typeof x === 'string') ? (payload.ids as string[]) : null
    return ids ? after(await deps.aiProviders.reorderProviders(ids)) : { ok: false, error: '排序参数无效' }
  }
  if (op === 'providers.fetchModels' || op === 'providers.test') {
    const input = parseProviderEndpoint(payload)
    if (!input) return { ok: false, ...(op === 'providers.fetchModels' ? { models: [] } : {}), error: '请先填写有效的协议类型和接口地址' }
    return op === 'providers.test' ? deps.aiProviders.testConnection(input) : deps.aiProviders.fetchModels(input)
  }
  if (op === 'providers.importAgy') {
    const res = await deps.aiProviders.importFromAgy()
    return after(res, res.ok && res.importedCount > 0)
  }
  return { ok: false, error: `未知操作: ${op}` }
}

type ReviewInput<Op extends keyof PluginRequests> = PluginRequests[Op] extends { input: infer Input } ? Input : never
const isNonemptyString = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string'
const invalidReviewInput = { ok: false, error: '审查请求参数无效' }

export function parseReviewStart(raw: unknown): ReviewInput<'review.start'> | undefined {
  if (!isPlainObj(raw)) return
  const { scope, focusNote, targetWorktreeId, allowPremium, agent, model, effort, effortMode, originSessionId } = raw
  if (!onlyKeys(raw, ['scope', 'focusNote', 'targetWorktreeId', 'allowPremium', 'agent', 'model', 'effort', 'effortMode', 'originSessionId'])) return
  if (targetWorktreeId !== undefined && !isWorkspaceId(targetWorktreeId) || allowPremium !== undefined && typeof allowPremium !== 'boolean') return
  if (agent !== undefined && !isValidAgentId(agent) || model !== undefined && sanitizeModelId(model) === null || effort !== undefined && !isAgentEffort(effort)) return
  if (scope !== 'diff' && scope !== 'plan' && scope !== 'audit-perf' && scope !== 'audit-security' && scope !== 'audit-arch') return
  if (
    !isOptionalString(focusNote) || !isOptionalString(agent) ||
    !isOptionalString(model) || !isOptionalString(effort) || !isOptionalString(originSessionId)
  ) return
  if (effortMode !== undefined && effortMode !== 'inherit' && effortMode !== 'agent-default' && effortMode !== 'explicit') return
  return {
    scope,
    ...(focusNote !== undefined ? { focusNote } : {}),
    ...(targetWorktreeId !== undefined ? { targetWorktreeId } : {}),
    ...(allowPremium !== undefined ? { allowPremium } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(effortMode !== undefined ? { effortMode } : {}),
    ...(originSessionId !== undefined ? { originSessionId } : {})
  }
}

export function parseReviewRereview(raw: unknown): ReviewInput<'review.rereview'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.reviewId) || !isOptionalString(raw.extraNote)) return
  if (raw.explicit !== undefined && typeof raw.explicit !== 'boolean') return
  return {
    reviewId: raw.reviewId,
    ...(raw.extraNote !== undefined ? { extraNote: raw.extraNote } : {}),
    ...(raw.explicit !== undefined ? { explicit: raw.explicit } : {})
  }
}

export function parseReviewPoll(raw: unknown): ReviewInput<'review.poll'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.reviewId)) return
  return { reviewId: raw.reviewId }
}

export function parseReviewImportReport(raw: unknown): ReviewInput<'review.importReport'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.rawText)) return
  const { scope, focusNote, dispatchId, taskId, source } = raw
  if (scope !== undefined && scope !== 'diff' && scope !== 'plan' && scope !== 'audit-perf' && scope !== 'audit-security' && scope !== 'audit-arch') return
  if (!isOptionalString(focusNote) || !isOptionalString(dispatchId) || !isOptionalString(taskId)) return
  if (source !== undefined && source !== 'manual' && source !== 'auto') return
  return {
    rawText: raw.rawText,
    ...(scope !== undefined ? { scope } : {}),
    ...(focusNote !== undefined ? { focusNote } : {}),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(source !== undefined ? { source } : {})
  }
}

export function parseReviewSendToMain(raw: unknown): ReviewInput<'review.sendToMain'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.reviewId) || !isOptionalString(raw.sessionId)) return
  const { findingIds } = raw
  if (!Array.isArray(findingIds) || !findingIds.length || !findingIds.every(isNonemptyString)) return
  return { reviewId: raw.reviewId, findingIds, ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}) }
}

export function parseReviewOpenLocation(raw: unknown): ReviewInput<'review.openLocation'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.file) || !isOptionalString(raw.workspaceId) || !isOptionalString(raw.reviewId)) return
  const { file, line, workspaceId, reviewId } = raw
  if (line !== undefined && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1)) return
  return {
    file,
    ...(line !== undefined ? { line } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(reviewId !== undefined ? { reviewId } : {})
  }
}

export function parseAgentFocusInput(raw: unknown): ReviewInput<'agent.focus'> | undefined {
  if (!isPlainObj(raw)) return
  const { terminalId, terminalHandle, sessionId, dispatchId, workspaceId, title } = raw
  if (
    !isOptionalString(terminalId) || !isOptionalString(terminalHandle) ||
    !isOptionalString(sessionId) || !isOptionalString(dispatchId) ||
    !isOptionalString(workspaceId) || !isOptionalString(title)
  ) return
  return {
    ...(typeof terminalId === 'string' && terminalId.trim() ? { terminalId: terminalId.trim() } : {}),
    ...(typeof terminalHandle === 'string' && terminalHandle.trim() ? { terminalHandle: terminalHandle.trim() } : {}),
    ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
    ...(typeof dispatchId === 'string' && dispatchId.trim() ? { dispatchId: dispatchId.trim() } : {}),
    ...(typeof workspaceId === 'string' && workspaceId.trim() ? { workspaceId: workspaceId.trim() } : {}),
    ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {})
  }
}

export function parseAgentReadDetailInput(raw: unknown): ReviewInput<'agent.readDetail'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.id)) return
  const { sessionId, dispatchId, terminalHandle, kind, forceReset } = raw
  if (!isOptionalString(sessionId) || !isOptionalString(dispatchId) || !isOptionalString(terminalHandle)) return
  if (kind !== undefined && kind !== 'chat' && kind !== 'terminal' && kind !== 'worker') return
  if (forceReset !== undefined && typeof forceReset !== 'boolean') return
  return {
    id: raw.id.trim(),
    ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
    ...(typeof dispatchId === 'string' && dispatchId.trim() ? { dispatchId: dispatchId.trim() } : {}),
    ...(typeof terminalHandle === 'string' && terminalHandle.trim() ? { terminalHandle: terminalHandle.trim() } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(forceReset !== undefined ? { forceReset } : {})
  }
}

export function parseAgentSendMessageInput(raw: unknown): ReviewInput<'agent.sendMessage'> | undefined {
  if (!isPlainObj(raw) || !isNonemptyString(raw.id) || typeof raw.text !== 'string') return
  const { sessionId, dispatchId, terminalHandle, kind, steer, retryRequestId } = raw
  if (!isOptionalString(sessionId) || !isOptionalString(dispatchId) || !isOptionalString(terminalHandle) || !isOptionalString(retryRequestId)) return
  if (kind !== undefined && kind !== 'chat' && kind !== 'terminal' && kind !== 'worker') return
  if (steer !== undefined && typeof steer !== 'boolean') return
  return {
    id: raw.id.trim(),
    text: raw.text,
    ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
    ...(typeof dispatchId === 'string' && dispatchId.trim() ? { dispatchId: dispatchId.trim() } : {}),
    ...(typeof terminalHandle === 'string' && terminalHandle.trim() ? { terminalHandle: terminalHandle.trim() } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(steer !== undefined ? { steer } : {}),
    ...(typeof retryRequestId === 'string' && retryRequestId.trim() ? { retryRequestId: retryRequestId.trim() } : {})
  }
}
