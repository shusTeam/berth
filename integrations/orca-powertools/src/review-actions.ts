import { toStrictJson } from './json-safe.ts'
import type {
  AgentLiveRow,
  OpenLocationResult,
  RolesSnapshot,
  ReviewActionResult,
  ReviewRunRecord,
  ReviewScope,
  SendToMainResult
} from './protocol.ts'
import {
  canonicalFsPath,
  isValidPairedWorkspace,
  isValidWorkspaceKind,
  verifyAgentSendReceipt,
  type CliErrorWithCode
} from './review-cli.ts'
import { resolveSafeFileWithinRoot, REVIEW_SCOPE_LABELS } from './review-agents.ts'
import { buildWorktreeSelector, parseReviewOutput, sanitizeUiCopy } from './review-parser.ts'
import { formatReviewAgentLabel, reviewRoleId } from './review-selection.ts'
import { reviewTargets } from './review-targets.ts'
import { UI_COPY } from './ui-copy.ts'

export interface ReviewActionsContext {
  ensureLoaded: (strict?: boolean) => Promise<void>
  getRuns: () => ReviewRunRecord[]
  findRun?: (id: string) => ReviewRunRecord | undefined
  upsertRun: (record: ReviewRunRecord, expectedEpoch?: number, strict?: boolean) => Promise<boolean | void>
  listLiveAgents: (filterWorkspaceId?: string, filterWorkspacePath?: string) => Promise<AgentLiveRow[]>
  getRoles: () => RolesSnapshot
  getWorkspaceContext: () => Promise<{
    workspaceId?: string
    workspaceKind?: 'worktree' | 'folder'
    displayName: string
    branch: string
    path: string
  }>
  openFileHost: (workspaceId: string, filePath: string) => Promise<boolean>
  resolveWorkspaceById?: (workspaceId: string) => Promise<{
    workspaceId: string
    workspaceKind: 'worktree' | 'folder'
    path: string
  } | null>
  runOrcaCliJson: (args: string[]) => Promise<Record<string, unknown>>
  hasCustomCliRunner: boolean
  getActiveChatSessionId?: () => string
  mockMode: boolean
  defaultMaxRounds: number
}

export function createReviewActions(ctx: ReviewActionsContext) {
  async function importReport(input: {
    rawText: string
    scope?: ReviewScope
    focusNote?: string
    dispatchId?: string
    taskId?: string
    source?: 'manual' | 'auto'
  }): Promise<ReviewActionResult> {
    try {
      await ctx.ensureLoaded(true)
    } catch (err) {
      return toStrictJson({ ok: false, error: `无法读取历史审查记录，已取消导入：${err instanceof Error ? err.message : String(err)}` })
    }
    const ws = await ctx.getWorkspaceContext()
    const parsed = parseReviewOutput(input.rawText)
    const agentsNow = await ctx.listLiveAgents(ws.workspaceId, ws.path)
    const originMain = agentsNow.find((a) => a.canSendMain && (a.sessionId || a.terminalId))
    const scope = input.scope ?? 'diff'
    const prof = ctx.getRoles().roles[reviewRoleId(scope)]

    const run: ReviewRunRecord = {
      id: `rev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...(ws.workspaceId ? { workspaceId: ws.workspaceId } : {}),
      ...(ws.workspaceKind ? { workspaceKind: ws.workspaceKind } : {}),
      workspacePath: ws.path || '',
      branch: ws.branch || '当前分支',
      scope,
      scopeLabel: REVIEW_SCOPE_LABELS[scope],
      focusNote: sanitizeUiCopy(input.focusNote || ''),
      round: 1,
      maxRounds: ctx.defaultMaxRounds,
      status: 'completed',
      verdict: parsed.verdict,
      summary: parsed.summary,
      agent: input.source === 'manual' ? '未知' : prof.agent,
      model: input.source === 'manual' ? '未知' : prof.model,
      effort: input.source === 'manual' ? '' : prof.effort,
      ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(originMain?.sessionId ? { originSessionId: originMain.sessionId } : {}),
      ...(originMain?.kind && originMain.kind !== 'worker' ? { originSessionKind: originMain.kind } : {}),
      ...(originMain?.terminalId ? { originTerminalHandle: originMain.terminalId } : {}),
      findings: parsed.findings,
      source: input.source ?? 'auto'
    }
    try {
      await ctx.upsertRun(run, undefined, true)
    } catch (err) {
      return toStrictJson({ ok: false, error: `无法持久化导入的审查记录：${err instanceof Error ? err.message : String(err)}` })
    }
    return toStrictJson({ ok: true, run })
  }

  async function sendToMain(input: {
    reviewId: string
    findingIds: string[]
    sessionId?: string
  }): Promise<SendToMainResult> {
    await ctx.ensureLoaded()
    const run = ctx.findRun ? ctx.findRun(input.reviewId) : ctx.getRuns().find((r) => r.id === input.reviewId)
    if (!run) return toStrictJson({ ok: false, error: '未找到审查记录' })
    const uniqueIds = Array.from(new Set(input.findingIds || []))
    const picked = run.findings.filter((f) => uniqueIds.includes(f.id))
    const findingReason = reviewTargets.findingReason(run, picked.length)
    if (findingReason) return toStrictJson({ ok: false, error: findingReason })

    const lines = [`请主代理按以下明确勾选的 ${formatReviewAgentLabel(run.agent)} 审查结论优先修复（审查 ID：${run.id}，范围：${run.scopeLabel}，第 ${run.round} 轮）：`, '']
    for (const item of picked) {
      const loc = item.file ? `${item.file}${item.line ? `:${item.line}` : ''}` : '相关文件'
      lines.push(`- [${item.id}][${item.severity}] ${item.title} (${loc})`)
      lines.push(`  影响：${item.impact}`)
      if (item.evidence) lines.push(`  证据：${item.evidence}`)
      lines.push(`  建议：${item.suggestion}`)
    }
    lines.push(
      '',
      '进二轮复审前请按编号逐项自检回填：',
      '1. 对应编号（如 R1-01）实际修改文件与函数（若判定真实入口不可达，请附源码依据反证）；',
      '2. 已核对的调用方、契约消费者与同语义兄弟入口（如原生设置与自定义表单、多套页面/CLI 与 GUI）；',
      '3. 本地类型检查与相关自动化测试执行命令及通过结果（确认未引入新回归）。'
    )
    const payloadText = sanitizeUiCopy(lines.join('\n'))

    const sourceWorkspaceId = String(run.workspaceId || '').trim()
    if (!sourceWorkspaceId) {
      return toStrictJson({ ok: false, error: UI_COPY.reviewSend.unknownWorkspace })
    }

    const agents = await ctx.listLiveAgents(sourceWorkspaceId, run.workspacePath)
    const targets = reviewTargets.eligible(run, agents)
    const explicitId = input.sessionId?.trim()
    if (explicitId && !targets.some((target) => target.sessionId === explicitId)) {
      return toStrictJson({ ok: false, error: UI_COPY.reviewSend.staleTarget })
    }
    const targetSessionId = explicitId || reviewTargets.select(targets, '', run.originSessionId, ctx.getActiveChatSessionId?.())
    const targetReason = reviewTargets.targetReason(run, targets.length, targetSessionId)
    if (targetReason) return toStrictJson({ ok: false, error: targetReason })

    if (ctx.mockMode && !ctx.hasCustomCliRunner) {
      return toStrictJson({
        ok: true,
        targetSessionId,
        message: `模拟模式：已查证目标并组装 ${picked.length} 条修改指令`
      })
    }

    try {
      const res = await ctx.runOrcaCliJson(['agent', 'send', '--environment', 'local', targetSessionId, payloadText, '--json'])
      verifyAgentSendReceipt(res)
      return toStrictJson({
        ok: true,
        targetSessionId,
        message: `已将 ${picked.length} 条问题发送给主对话 (${targetSessionId.slice(0, 8)})`
      })
    } catch (err) {
      return toStrictJson({
        ok: false,
        targetSessionId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  async function openLocation(input: {
    file: string
    line?: number
    workspaceId?: string
    reviewId?: string
  }): Promise<OpenLocationResult> {
    await ctx.ensureLoaded()
    const explicitReviewId = String(input.reviewId || '').trim()
    const explicitWsId = String(input.workspaceId || '').trim()
    const run = explicitReviewId ? (ctx.findRun ? ctx.findRun(explicitReviewId) : ctx.getRuns().find((r) => r.id === explicitReviewId)) : undefined
    if (explicitReviewId && !run) {
      return toStrictJson({ ok: false, error: '指定的审查记录不存在，无法确认文件所属工作区' })
    }
    let rootPath: string
    let wsId: string | undefined
    let wsKind: 'worktree' | 'folder' | undefined
    let liveCtx: { workspaceId?: string; workspaceKind?: 'worktree' | 'folder'; path: string } | null = null
    if (run) {
      if (explicitWsId && explicitWsId !== (run.workspaceId || '')) {
        return toStrictJson({ ok: false, error: '传入工作区与审查记录所属工作区不一致，拒绝定位' })
      }
      rootPath = run.workspacePath
      wsId = run.workspaceId
      wsKind = run.workspaceKind
      liveCtx = await ctx.getWorkspaceContext().catch(() => null)
    } else {
      const curWs = await ctx.getWorkspaceContext()
      if (explicitWsId && explicitWsId !== (curWs.workspaceId || '')) {
        return toStrictJson({ ok: false, error: '传入工作区与当前工作区上下文不一致，拒绝跨工作区定位' })
      }
      rootPath = curWs.path
      wsId = curWs.workspaceId
      wsKind = curWs.workspaceKind
      liveCtx = curWs
    }

    if (!wsId || !rootPath || !isValidWorkspaceKind(wsKind) || (wsKind === 'worktree' && !wsId.includes('::') && !wsId.startsWith('identity:'))) {
      return toStrictJson({ ok: false, error: '当前审查记录或工作区上下文缺少完整的工作区标识、类型与真实路径，拒绝定位' })
    }

    if (ctx.resolveWorkspaceById) {
      const resolvedWs = await ctx.resolveWorkspaceById(wsId).catch(() => null)
      if (
        !resolvedWs ||
        resolvedWs.workspaceId !== wsId ||
        !isValidPairedWorkspace(resolvedWs) ||
        resolvedWs.workspaceKind !== wsKind ||
        canonicalFsPath(resolvedWs.path) !== canonicalFsPath(rootPath)
      ) {
        return toStrictJson({ ok: false, error: '工作区已不存在或路径已变更，拒绝跨目录定位' })
      }
    }
    if (liveCtx && liveCtx.workspaceId === wsId) {
      if (
        !isValidPairedWorkspace(liveCtx) ||
        liveCtx.workspaceKind !== wsKind ||
        canonicalFsPath(liveCtx.path) !== canonicalFsPath(rootPath)
      ) {
        return toStrictJson({ ok: false, error: '工作区当前路径或类型与审查记录不一致，拒绝跨目录定位' })
      }
    }

    const check = resolveSafeFileWithinRoot(rootPath, input.file)
    if (!check.ok) return toStrictJson({ ok: false, error: check.error })
    if (ctx.mockMode && !ctx.hasCustomCliRunner) {
      await ctx.openFileHost(wsId, check.relativePath).catch(() => false)
      return toStrictJson({ ok: true })
    }

    try {
      const selector = buildWorktreeSelector({ workspaceId: wsId, workspaceKind: wsKind, workspacePath: rootPath })
      const args = ['file', 'open', check.resolvedPath, '--environment', 'local', '--worktree', selector]
      if (typeof input.line === 'number' && input.line > 0) args.push('--line', String(Math.floor(input.line)))
      args.push('--focus', '--json')
      await ctx.runOrcaCliJson(args)
      return toStrictJson({ ok: true })
    } catch (err) {
      const cliCode = (err as CliErrorWithCode | undefined)?.code
      if (cliCode && cliCode !== 'renderer_unavailable') {
        return toStrictJson({
          ok: false,
          error: `定位文件被宿主拒绝 (${cliCode})：${err instanceof Error ? err.message : String(err)}`
        })
      }
      const opened = await ctx.openFileHost(wsId, check.relativePath).catch(() => false)
      if (opened) return toStrictJson({ ok: true })
      return toStrictJson({ ok: false, error: `未能打开定位文件 ${input.file}` })
    }
  }

  return { importReport, sendToMain, openLocation }
}
