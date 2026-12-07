import { COLLABORATION_RPC_OPS } from './collaboration-rpc-ops.ts'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  type AttachedSession,
  type CdpTargetInfo,
  buildPublicConfigPayload,
  evalInIsolatedContext,
  fetchLocalJson,
  installMainSurfaceBridge,
  isAllowedOrcaRendererUrl,
  loadEnhancerScriptBundle,
  loadMainSurfaceBridgeCode,
  parseCdpTargetList,
  peekBindingCallId,
  removeMainSurfaceBridge,
  sendCdpCommand,
  UNREGISTERED_CONTEXT_ERROR
} from './cdp-utils.ts'
import { describeError, fireAndForget } from './fire-and-forget.ts'
import { toStrictJson } from './json-safe.ts'

/** 打开工作台的附加动作：定位设置分类，或打开设置页的手动试译框。 */
export interface WorkspaceOpenOptions {
  category?: 'appearance' | 'indicators' | 'translate' | 'review' | 'system'
  action?: 'manualTranslate'
}
import type { CdpStatus, OverviewSnapshot, PowertoolsSettings, TelemetrySummary, TranslateResult, WorkspacePageTab } from './protocol.ts'

export { fetchLocalJson, isAllowedOrcaRendererUrl, UNREGISTERED_CONTEXT_ERROR } from './cdp-utils.ts'

export interface CdpPageRpcContext {
  targetId: string
  executionContextId: number
}

export interface CdpBridgeDeps {
  getSettings: () => PowertoolsSettings
  onTranslateRequest: (
    payload: { text: string; targetLang?: 'zh-CN' | 'en'; mode?: 'bilingual' | 'replace'; ephemeral?: boolean; autoFromPage?: boolean },
    signal?: AbortSignal
  ) => Promise<TranslateResult>
  onOpenOverview: (opts?: { focusConsent?: boolean }) => void
  onOpenReviewPanel: () => void
  onFocusAgentTab?: (payload: { terminalId?: string; terminalHandle?: string; sessionId?: string; dispatchId?: string; workspaceId?: string; taskId?: string; title?: string }) => Promise<{ ok: boolean; error?: string }>
  onPageScopeCleared?: (scopePrefix: string) => void
  onAllPagesDetached?: () => void
  getWorkspacePath?: () => string
  onPageRpc?: (op: string, payload: Record<string, unknown>, ctx?: CdpPageRpcContext) => Promise<unknown>
  inspectShortcuts: () => Promise<{ patched: boolean; hasFixedPort: boolean; fixedPorts: number[]; paths: string[] }>
  log: (msg: string) => void
  mockMode: boolean
  activePortFilePath?: string
  allowedRendererRoots?: string[]
  enhancerScriptPath?: string
}

export const ISOLATED_WORLD_NAME = 'orca-powertools'
const BINDING_NAME = '__orcaPowertoolsHost'
export const PAGE_RPC_OPS = new Set([
  'getFullState', 'updateSettings', 'activeSession', 'overview.visibility', 'telemetry.refresh', 'models.catalog',
  'providers.upsert', 'providers.delete', 'providers.fetchModels', 'providers.importAgy', 'providers.test', 'providers.reorder',
  'translate.manual', 'translate.clearCache', 'cdp.patchShortcut', 'cdp.restoreShortcut', 'cdp.reconnect',
  'settings.export', 'settings.import', 'settings.reset',
  'review.start', 'review.rereview', 'review.sendToMain', 'review.openLocation', ...COLLABORATION_RPC_OPS
])
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export function createCdpBridge(deps: CdpBridgeDeps) {
  const attachedTargets = new Map<string, AttachedSession>()
  const connectingSockets = new Set<WebSocket>()

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let cachedEnhancerCode: string | null = null
  let cachedMainBridgeCode: string | null = null
  let lastPort: number | undefined
  let lastError: string | undefined
  let activePortExists = false
  let stopped = false
  let scanChain: Promise<void> = Promise.resolve()
  let scanAbortCtrl = new AbortController()
  let lastTelemetry: TelemetrySummary | null = null

  const activePortFile = deps.activePortFilePath ?? path.join(process.env.APPDATA || '', 'orca', 'DevToolsActivePort')

  async function loadEnhancerCode(): Promise<string> {
    if (cachedEnhancerCode !== null) return cachedEnhancerCode
    cachedEnhancerCode = await loadEnhancerScriptBundle(deps.enhancerScriptPath)
    return cachedEnhancerCode
  }
  async function loadMainBridge(): Promise<string> {
    if (cachedMainBridgeCode !== null) return cachedMainBridgeCode
    cachedMainBridgeCode = await loadMainSurfaceBridgeCode()
    return cachedMainBridgeCode
  }

  function buildPublicConfig(): Record<string, unknown> {
    return buildPublicConfigPayload(deps.getSettings(), deps.allowedRendererRoots, deps.getWorkspacePath?.())
  }

  function buildInjectedPayload(enhancerCode: string): string {
    const telArg = lastTelemetry ? `, ${JSON.stringify(lastTelemetry)}` : ''
    return `${enhancerCode}\n;globalThis.__orcaPowertoolsBoot && globalThis.__orcaPowertoolsBoot(${JSON.stringify(buildPublicConfig())}${telArg});`
  }

  async function teardownSession(session: AttachedSession): Promise<void> {
    const hadTargets = attachedTargets.size > 0
    attachedTargets.delete(session.id)
    connectingSockets.delete(session.ws)
    session.abortCtrl.abort()
    session.mounted = false
    deps.onPageScopeCleared?.(`workspace:${session.id}:`)
    if (hadTargets && attachedTargets.size === 0) deps.onAllPagesDetached?.()
    if (session.ws.readyState === 1) {
      if (session.scriptId) {
        await sendCdpCommand(session, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptId }).catch(() => undefined)
      }
      await removeMainSurfaceBridge(session)
      await sendCdpCommand(session, 'Runtime.removeBinding', { name: BINDING_NAME }).catch(() => undefined)
      await evalInIsolatedContext(session, 'globalThis.__orcaPowertoolsDispose && globalThis.__orcaPowertoolsDispose();').catch(() => undefined)
    }
    for (const waiter of session.pending.values()) waiter.reject(new Error('CDP 连接已关闭'))
    session.pending.clear()
    try { if (session.ws.readyState === 0 || session.ws.readyState === 1) session.ws.close() } catch {}
  }

  async function handleBindingCall(
    session: AttachedSession,
    params: Record<string, unknown>
  ): Promise<void> {
    if (params.name !== BINDING_NAME) return
    if (typeof params.executionContextId !== 'number' || !session.isolatedContextIds.has(params.executionContextId)) {
      const rejectedId = peekBindingCallId(params.payload)
      deps.log(`已拒绝来自未登记网页上下文的 CDP 绑定调用（context=${String(params.executionContextId)}${rejectedId ? `, callId=${rejectedId}` : ''}）`)
      if (rejectedId && typeof params.executionContextId === 'number' && isAllowedOrcaRendererUrl(session.targetUrl, deps.allowedRendererRoots)) {
        await evalInIsolatedContext(
          session,
          `globalThis.__orcaPowertoolsReceive && globalThis.__orcaPowertoolsReceive(${JSON.stringify(rejectedId)}, ${JSON.stringify({ ok: false, error: UNREGISTERED_CONTEXT_ERROR })});`,
          { contextId: params.executionContextId }
        ).catch((err) => deps.log(`回复未登记上下文的调用失败: ${describeError(err)}`))
      }
      return
    }
    if (!isAllowedOrcaRendererUrl(session.targetUrl, deps.allowedRendererRoots)) {
      deps.log('当前顶层文档 URL 已偏离允许的 Orca 渲染入口，拒绝调用并断开')
      await teardownSession(session)
      return
    }

    let parsedEnv: unknown
    try {
      if (typeof params.payload !== 'string') return
      parsedEnv = JSON.parse(params.payload)
    } catch {
      return
    }
    if (!isRecord(parsedEnv)) return
    const callId = typeof parsedEnv.id === 'string' ? parsedEnv.id : ''
    const op = typeof parsedEnv.op === 'string' ? parsedEnv.op : ''
    if (!op) return
    const { payload = {} } = parsedEnv
    let response: unknown = { ok: true }

    try {
      if (!isRecord(payload)) {
        response = { ok: false, error: '请求参数格式无效' }
      } else if (op === 'mounted') {
        session.mounted = true
        if (lastTelemetry) {
          void evalInIsolatedContext(
            session,
            `globalThis.__orcaPowertoolsUpdateTelemetry && globalThis.__orcaPowertoolsUpdateTelemetry(${JSON.stringify(lastTelemetry)});`,
            { contextId: params.executionContextId }
          ).catch(() => undefined)
        }
      } else if (op === 'translate') {
        response = typeof payload.text !== 'string' ? { ok: false, error: '待翻译文本格式无效' } : await deps.onTranslateRequest(
          {
            text: payload.text,
            targetLang: payload.targetLang === 'en' ? 'en' : 'zh-CN',
            mode: payload.mode === 'replace' ? 'replace' : 'bilingual',
            ephemeral: true,
            autoFromPage: payload.autoFromPage === true
          },
          session.abortCtrl.signal
        )
      } else if (op === 'openOverview') {
        deps.onOpenOverview({ focusConsent: payload.focusConsent === true })
      } else if (op === 'openReview') {
        deps.onOpenReviewPanel()
      } else if (op === 'focusAgentTab') {
        const p = payload
        response = deps.onFocusAgentTab
          ? await deps.onFocusAgentTab({
              ...(typeof p.terminalId === 'string' && p.terminalId ? { terminalId: p.terminalId } : {}),
              ...(typeof p.terminalHandle === 'string' && p.terminalHandle ? { terminalHandle: p.terminalHandle } : {}),
              ...(typeof p.sessionId === 'string' && p.sessionId ? { sessionId: p.sessionId } : {}),
              ...(typeof p.dispatchId === 'string' && p.dispatchId ? { dispatchId: p.dispatchId } : {}),
              ...(typeof p.workspaceId === 'string' && p.workspaceId ? { workspaceId: p.workspaceId } : {}),
              ...(typeof p.taskId === 'string' && p.taskId ? { taskId: p.taskId } : {}),
              ...(typeof p.title === 'string' && p.title ? { title: p.title } : {})
            })
          : { ok: false, error: '未绑定标签页跳转服务' }
      } else if (PAGE_RPC_OPS.has(op) && deps.onPageRpc) {
        response = await deps.onPageRpc(op, payload, { targetId: session.id, executionContextId: params.executionContextId })
      } else {
        response = { ok: false, error: `禁止或未声明的操作: ${op}` }
      }
    } catch (err) {
      response = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    if (callId) {
      await evalInIsolatedContext(
        session,
        `globalThis.__orcaPowertoolsReceive && globalThis.__orcaPowertoolsReceive(${JSON.stringify(callId)}, ${JSON.stringify(response)});`,
        { contextId: params.executionContextId }
      ).catch((err) => deps.log(`回复页面调用失败（op=${op}, callId=${callId}）: ${describeError(err)}`))
    }
  }

  async function attachTarget(target: CdpTargetInfo, expectedPort: number): Promise<void> {
    if (stopped || !target.webSocketDebuggerUrl || attachedTargets.has(target.id)) return
    let parsedWs: URL
    try {
      parsedWs = new URL(target.webSocketDebuggerUrl)
    } catch {
      return
    }
    if (
      parsedWs.protocol !== 'ws:' ||
      (parsedWs.hostname !== '127.0.0.1' && parsedWs.hostname !== 'localhost') ||
      Number(parsedWs.port) !== expectedPort
    ) {
      return
    }

    const enhancerCode = await loadEnhancerCode()
    if (stopped) return

    const ws = new WebSocket(target.webSocketDebuggerUrl)
    connectingSockets.add(ws)
    const session: AttachedSession = {
      id: target.id,
      ws,
      abortCtrl: new AbortController(),
      nextId: 1,
      pending: new Map(),
      targetUrl: target.url,
      topFrameId: '',
      isolatedContextIds: new Set(),
      mounted: false
    }

    ws.addEventListener('message', (ev) => {
      try {
        const msg: unknown = JSON.parse(String(ev.data))
        if (!isRecord(msg)) return
        if (typeof msg.id === 'number') {
          const waiter = session.pending.get(msg.id)
          if (waiter) {
            session.pending.delete(msg.id)
            const errObj = isRecord(msg.error) ? msg.error : null
            if (errObj) waiter.reject(new Error(typeof errObj.message === 'string' ? errObj.message : 'CDP 命令失败'))
            else waiter.resolve(msg.result)
          }
          return
        }
        const msgParams = isRecord(msg.params) ? msg.params : undefined
        if (msg.method === 'Page.frameNavigated') {
          const frame = msgParams?.frame
          if (isRecord(frame) && !frame.parentId && typeof frame.url === 'string') {
            session.targetUrl = frame.url
            if (!isAllowedOrcaRendererUrl(frame.url, deps.allowedRendererRoots)) {
              fireAndForget('cdp.teardown.navigated', teardownSession(session), deps.log)
            }
          }
          return
        }
        if (msg.method === 'Runtime.executionContextCreated') {
          const ctx = msgParams?.context
          if (
            isRecord(ctx) && isRecord(ctx.auxData) &&
            typeof ctx.id === 'number' &&
            ctx.name === ISOLATED_WORLD_NAME &&
            ctx.auxData.isDefault === false &&
            (!session.topFrameId || ctx.auxData.frameId === session.topFrameId) &&
            isAllowedOrcaRendererUrl(session.targetUrl, deps.allowedRendererRoots)
          ) {
            session.isolatedContextIds.add(ctx.id)
            session.activeContextId = ctx.id
          }
          return
        }
        if (msg.method === 'Runtime.executionContextDestroyed') {
          const eid = msgParams?.executionContextId
          if (typeof eid === 'number') {
            session.isolatedContextIds.delete(eid)
            if (session.activeContextId === eid) session.activeContextId = Array.from(session.isolatedContextIds).at(-1)
            deps.onPageScopeCleared?.(`workspace:${session.id}:${eid}`)
          }
          return
        }
        if (msg.method === 'Runtime.executionContextsCleared') {
          session.isolatedContextIds.clear()
          session.activeContextId = undefined
          session.mounted = false
          deps.onPageScopeCleared?.(`workspace:${session.id}:`)
          return
        }
        if (msg.method === 'Runtime.bindingCalled' && msgParams) fireAndForget('cdp.bindingCall', handleBindingCall(session, msgParams), deps.log)
      } catch {}
    })
    ws.addEventListener('close', () => {
      fireAndForget('cdp.teardown.closed', teardownSession(session), deps.log)
    }, { once: true })

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('CDP WebSocket 握手超时')), 3000)
        const onAbort = (): void => {
          clearTimeout(timer)
          reject(new Error('CDP 握手被停止请求取消'))
        }
        scanAbortCtrl.signal.addEventListener('abort', onAbort, { once: true })
        ws.addEventListener('open', () => {
          clearTimeout(timer)
          scanAbortCtrl.signal.removeEventListener('abort', onAbort)
          resolve()
        }, { once: true })
        ws.addEventListener('error', () => {
          clearTimeout(timer)
          scanAbortCtrl.signal.removeEventListener('abort', onAbort)
          reject(new Error('无法打开目标页面调试连接'))
        }, { once: true })
      })
      if (stopped) {
        await teardownSession(session)
        return
      }

      await sendCdpCommand(session, 'Runtime.enable')
      await sendCdpCommand(session, 'Page.enable')
      const verifyCommittedTopUrl = async (): Promise<string> => {
        const tree = (await sendCdpCommand(session, 'Page.getFrameTree')) as {
          frameTree?: { frame?: { id?: string; url?: string } }
        }
        const topFrame = tree?.frameTree?.frame
        if (!topFrame?.id || typeof topFrame.url !== 'string' || !topFrame.url) {
          throw new Error('缺少可验证的顶层页面 Frame 与 URL')
        }
        session.targetUrl = topFrame.url
        if (!isAllowedOrcaRendererUrl(topFrame.url, deps.allowedRendererRoots)) {
          throw new Error('顶层文档非受信任 Orca 渲染入口')
        }
        return topFrame.id
      }

      session.topFrameId = await verifyCommittedTopUrl()

      await sendCdpCommand(session, 'Runtime.addBinding', { name: BINDING_NAME, executionContextName: ISOLATED_WORLD_NAME })
      const world = (await sendCdpCommand(session, 'Page.createIsolatedWorld', {
        frameId: session.topFrameId,
        worldName: ISOLATED_WORLD_NAME,
        grantUniveralAccess: false
      })) as { executionContextId?: number }
      if (typeof world?.executionContextId !== 'number') throw new Error('创建隔离执行环境失败')
      session.isolatedContextIds.add(world.executionContextId)
      session.activeContextId = world.executionContextId

      await verifyCommittedTopUrl()
      const payloadScript = buildInjectedPayload(enhancerCode)
      const regResult = (await sendCdpCommand(session, 'Page.addScriptToEvaluateOnNewDocument', {
        source: payloadScript,
        worldName: ISOLATED_WORLD_NAME
      })) as { identifier?: string } | undefined
      if (typeof regResult?.identifier === 'string') session.scriptId = regResult.identifier

      await verifyCommittedTopUrl()
      if (!deps.enhancerScriptPath) await installMainSurfaceBridge(session, await loadMainBridge())
      await evalInIsolatedContext(session, 'globalThis.__orcaPowertoolsDispose && globalThis.__orcaPowertoolsDispose();', { contextId: world.executionContextId }).catch(() => undefined)
      await evalInIsolatedContext(session, payloadScript, { contextId: world.executionContextId })
      if (stopped) {
        await teardownSession(session)
        return
      }
      connectingSockets.delete(ws)
      attachedTargets.set(target.id, session)
    } catch (err) {
      await teardownSession(session)
      throw err
    }
  }

  async function scanCandidatePort(port: number): Promise<boolean> {
    if (stopped) return false
    const targets = parseCdpTargetList(await fetchLocalJson(
      `http://127.0.0.1:${port}/json/list`,
      2000,
      scanAbortCtrl.signal
    ))
    if (stopped) return false
    const matched = targets.filter(
      (t) =>
        t.type === 'page' &&
        isAllowedOrcaRendererUrl(t.url, deps.allowedRendererRoots) &&
        typeof t.webSocketDebuggerUrl === 'string'
    )
    let attachFailure: string | undefined
    for (const target of matched) {
      if (stopped) break
      if (!attachedTargets.has(target.id)) {
        try {
          await attachTarget(target, port)
        } catch (err) {
          attachFailure = err instanceof Error ? err.message : String(err)
        }
      }
    }
    if (attachFailure) lastError = attachFailure
    else if (matched.length > 0 || attachedTargets.size > 0) lastError = undefined
    return matched.length > 0
  }

  function runScanSerialized(): Promise<void> {
    scanChain = scanChain.then(async () => {
      if (stopped) return
      if (deps.mockMode && !deps.activePortFilePath) {
        activePortExists = false
        return
      }
      const candidatePorts: number[] = []
      activePortExists = existsSync(activePortFile)
      if (activePortExists) {
        try {
          const p = Number((await readFile(activePortFile, 'utf8')).split(/\r?\n/)[0]?.trim())
          if (Number.isInteger(p) && p > 0 && p <= 65535) candidatePorts.push(p)
        } catch {}
      }
      if (!deps.activePortFilePath) {
        const sc = await deps.inspectShortcuts().catch(() => ({ fixedPorts: [] as number[] }))
        for (const fp of sc.fixedPorts) if (!candidatePorts.includes(fp)) candidatePorts.push(fp)
      }
      if (candidatePorts.length === 0) {
        lastPort = undefined
        return
      }
      for (const port of candidatePorts) {
        if (stopped) break
        try {
          lastPort = port
          if (await scanCandidatePort(port)) break
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err)
        }
      }
    }).catch((err) => {
      lastError = describeError(err)
      deps.log(`CDP 扫描失败: ${lastError}`)
    })
    return scanChain
  }

  async function pushConfigToPages(): Promise<void> {
    if (attachedTargets.size === 0) return
    const cfgJson = JSON.stringify(buildPublicConfig())
    for (const session of attachedTargets.values()) {
      await evalInIsolatedContext(session, `globalThis.__orcaPowertoolsUpdateConfig && globalThis.__orcaPowertoolsUpdateConfig(${cfgJson});`).catch(() => undefined)
    }
  }

  async function pushTelemetryToPages(telemetry: TelemetrySummary): Promise<void> {
    lastTelemetry = telemetry
    if (attachedTargets.size === 0) return
    const payload = JSON.stringify(telemetry)
    for (const session of attachedTargets.values()) {
      if (!session.mounted) continue
      await evalInIsolatedContext(session, `globalThis.__orcaPowertoolsUpdateTelemetry && globalThis.__orcaPowertoolsUpdateTelemetry(${payload});`).catch(() => undefined)
    }
  }

  async function pushFullSnapshotToPages(snapshot: OverviewSnapshot): Promise<void> {
    if (attachedTargets.size === 0) return
    const payload = JSON.stringify(snapshot)
    for (const session of attachedTargets.values()) {
      if (!session.mounted) continue
      await evalInIsolatedContext(session, `globalThis.__orcaPowertoolsUpdateSnapshot && globalThis.__orcaPowertoolsUpdateSnapshot(${payload});`).catch(() => undefined)
    }
  }

  async function openWorkspacePage(tab: WorkspacePageTab = 'overview', options: WorkspaceOpenOptions = {}): Promise<boolean> {
    const args = `${JSON.stringify(tab)}, ${JSON.stringify(options)}`
    for (const session of attachedTargets.values()) {
      if (!session.mounted) continue
      const ok = await evalInIsolatedContext(session, `Boolean(globalThis.__orcaPowertoolsOpenPage?.(${args}))`, { returnByValue: true }).catch(() => false)
      if (ok === true) return true
    }
    return false
  }

  async function focusSessionTab(opts: { sessionId?: string; title?: string }): Promise<boolean> {
    const sid = String(opts.sessionId || '').trim(), title = String(opts.title || '').trim()
    if (!sid && !title) return false
    if (sid) {
      const exprBySid = `(() => {
        const needle = ${JSON.stringify('structured-agent-session-' + sid)};
        const target = [...document.querySelectorAll('[data-testid="sortable-tab"]')].find((el) => {
          const id = el.getAttribute('data-tab-id') || '', idx = id.lastIndexOf(needle);
          return idx >= 0 && idx + needle.length === id.length && (idx === 0 || !/[a-zA-Z0-9_-]/.test(id[idx - 1]));
        });
        if (!target) return false;
        target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); target.click(); return true;
      })()`
      for (const session of attachedTargets.values()) {
        if ((await evalInIsolatedContext(session, exprBySid, { returnByValue: true }).catch(() => false)) === true) return true
      }
      return false
    }
    const countExpr = `(() => [...document.querySelectorAll('[data-testid="sortable-tab"]')].filter((el) => (el.getAttribute('data-tab-title') || '').trim() === ${JSON.stringify(title)}).length)()`
    const matchedSessions: AttachedSession[] = []
    let totalMatches = 0
    for (const session of attachedTargets.values()) {
      const count = await evalInIsolatedContext(session, countExpr, { returnByValue: true }).catch(() => 0)
      const n = typeof count === 'number' ? count : count === true ? 1 : 0
      if (n > 0) { totalMatches += n; matchedSessions.push(session) }
    }
    if (totalMatches !== 1 || matchedSessions.length !== 1) return false
    const clickExpr = `(() => {
      const m = [...document.querySelectorAll('[data-testid="sortable-tab"]')].filter((el) => (el.getAttribute('data-tab-title') || '').trim() === ${JSON.stringify(title)});
      if (m.length !== 1) return false;
      m[0].scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); m[0].click(); return true;
    })()`
    return (await evalInIsolatedContext(matchedSessions[0], clickExpr, { returnByValue: true }).catch(() => false)) === true
  }

  async function triggerSelectionTranslate(): Promise<boolean> {
    for (const session of attachedTargets.values()) {
      if (!session.mounted) continue
      const resVal = await evalInIsolatedContext(
        session,
        'Boolean(globalThis.__orcaPowertoolsTranslateSelection && globalThis.__orcaPowertoolsTranslateSelection())',
        { returnByValue: true }
      ).catch(() => false)
      if (resVal === true) return true
    }
    return false
  }

  async function getStatus(): Promise<CdpStatus> {
    const shortcut = await deps.inspectShortcuts()
    const mountedCount = Array.from(attachedTargets.values()).filter((s) => s.mounted).length
    return toStrictJson({
      connected: mountedCount > 0,
      mountedCount,
      pageCount: attachedTargets.size,
      ...(typeof lastPort === 'number' ? { port: lastPort } : {}),
      activePortFileExists: activePortExists,
      shortcutPatched: shortcut.patched,
      shortcutHasFixedPort: shortcut.hasFixedPort,
      shortcutPaths: shortcut.paths,
      ...(lastError ? { lastError } : {})
    })
  }

  async function start(): Promise<void> {
    stopped = false
    scanAbortCtrl = new AbortController()
    if (deps.mockMode && !deps.activePortFilePath) return
    await runScanSerialized()
    if (!pollTimer && !deps.mockMode && !stopped) {
      pollTimer = setInterval(() => fireAndForget('cdp.scan', runScanSerialized(), deps.log), 4500)
    }
  }

  async function stop(): Promise<void> {
    stopped = true
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    scanAbortCtrl.abort()
    for (const sock of connectingSockets) { try { sock.close() } catch {} }
    connectingSockets.clear()
    await scanChain.catch(() => undefined)
    for (const session of Array.from(attachedTargets.values())) await teardownSession(session)
  }

  return {
    start,
    stop,
    scanAndAttach: runScanSerialized,
    pushConfigToPages,
    pushTelemetryToPages,
    pushFullSnapshotToPages,
    openWorkspacePage,
    focusSessionTab,
    triggerSelectionTranslate,
    getStatus
  }
}
