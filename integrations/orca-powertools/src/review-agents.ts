import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { AgentLiveRow, AgentRoleProfile, ReviewRunRecord, ReviewScope } from './protocol.ts'
import { makeRoundToken } from './review-cli.ts'
import { isPlainRecord, sanitizeUiCopy } from './review-parser.ts'
import { formatReviewAgentLabel, resolveEffectiveReviewSelection } from './review-selection.ts'
export { buildMergedAgentRows, fetchAndMergeLiveAgents, formatWorkspaceLabel, mapWorkerStatusToUiState, splitAgentAndModel, summarizeAgentStepChinese } from './agent-rows.ts'
export type { HostAgentLike, SessionWorkerHint } from './agent-rows.ts'

export const REVIEW_SCOPE_LABELS: Record<ReviewScope, string> = {
  diff: '审本次改动 Diff',
  plan: '审当前方案与边界',
  'audit-perf': '全仓性能专项审计',
  'audit-security': '全仓安全专项审计',
  'audit-arch': '全仓架构一致性审计'
}

function findNearestExistingAncestor(target: string): { ancestor: string; tail: string[] } | null {
  let cur = path.resolve(target)
  const tail: string[] = []
  while (!existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) return null
    tail.unshift(path.basename(cur))
    cur = parent
  }
  return { ancestor: cur, tail }
}

export function resolveSafeFileWithinRoot(
  rootDir: string,
  candidateFile: string
): { ok: true; resolvedPath: string; relativePath: string } | { ok: false; error: string } {
  const cleanFile = String(candidateFile || '').trim()
  if (!cleanFile) return { ok: false, error: '文件路径为空' }
  if (cleanFile.startsWith('-')) return { ok: false, error: '无效文件名：禁止以连字符开头' }
  if (!rootDir) return { ok: false, error: '缺少审查工作区根目录，无法安全校验证据路径' }

  const absRoot = path.resolve(rootDir)
  const rawTarget = path.isAbsolute(cleanFile) ? path.resolve(cleanFile) : path.resolve(absRoot, cleanFile)

  let realRoot: string
  let realTarget: string
  try {
    realRoot = realpathSync(absRoot)
    if (existsSync(rawTarget)) {
      realTarget = realpathSync(rawTarget)
    } else {
      const anc = findNearestExistingAncestor(rawTarget)
      if (!anc) return { ok: false, error: `无法校验文件实际路径: ${cleanFile}` }
      realTarget = path.join(realpathSync(anc.ancestor), ...anc.tail)
    }
  } catch (err) {
    return {
      ok: false,
      error: `无法解析文件真实路径: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  const relLower = path.relative(realRoot.toLowerCase(), realTarget.toLowerCase())
  if (relLower === '') {
    return { ok: false, error: '文件路径不能指向工作区根目录本身' }
  }
  if (relLower.startsWith('..') || path.isAbsolute(relLower)) {
    return { ok: false, error: `文件路径越出当前审查工作区范围: ${cleanFile}` }
  }

  const relativePath = path.relative(realRoot, realTarget).replace(/\\/g, '/')
  if (!relativePath || relativePath === '.' || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return { ok: false, error: `文件路径越出当前审查工作区范围: ${cleanFile}` }
  }

  return { ok: true, resolvedPath: realTarget, relativePath }
}

export function buildReviewSpec(options: {
  scope: ReviewScope
  workspacePath: string
  branch: string
  focusNote: string
  roundToken?: string
}): string {
  const label = REVIEW_SCOPE_LABELS[options.scope]
  const readonlyTag = `[[ORCA_REVIEW_READONLY ${options.roundToken || 'R1'}]]`
  const directives: Record<ReviewScope, string> = {
    diff: [
      '1. 用 git status / git diff 定位本次改动文件作为起点；',
      '2. 沿起点向外展开影响面：被改函数和类型的调用方与实现方、被改契约（接口/配置字段/IPC/表结构/事件）的所有生产者和消费者、同语义兄弟入口（多套页面/CLI 与 GUI/托盘与主窗）、被改文件完整上下文；',
      '3. 影响面内会被本次改动触发、放大或暴露的既有缺陷按 P0/P1 定级，与本次改动无关的存量问题记为「存量 P2」不阻断；',
      '4. 报告开头列出「审查覆盖范围」（起点文件、调用方、契约消费者、兄弟入口），并聚焦双轨必审：运行正确性（并发/锁序/回滚/边界安全）与代码规范合规。'
    ].join('\n'),
    plan: '1. 对照源码核实方案前提与受影响调用方/契约消费者；2. 指出启动阻断、权限限制、回滚缺口、ADR 冲突及代码/数据规范违背。',
    'audit-perf': '围绕全仓做性能、高开销 DOM 监听、缓存膨胀与资源泄漏专项只读审计。',
    'audit-security': '围绕权限边界、命令注入、XSS、代理回退与敏感文本落盘做安全专项只读审计。',
    'audit-arch': '围绕模块边界、ADR 一致性、公共组件复用、错误传播与测试覆盖做架构与规范专项只读审计。'
  }
  return [
    readonlyTag,
    `# ${label}`,
    options.roundToken ? `- 审查跟踪号：${options.roundToken}` : '',
    options.roundToken ? `- 请在最终报告首行或摘要中保留审查跟踪号 ${options.roundToken}` : '',
    `- 目标目录：${options.workspacePath}`,
    `- 当前分支：${options.branch || '未知'}`,
    '- 严格只读审查：严禁修改仓库内任何文件、严禁执行 Git 写入或提交操作。',
    '- 命令与取证边界：只运行能为具体发现提供证据的只读命令（仓库已有测试、类型检查、lint、只读 git、rg、一次性只读探针）；严禁安装依赖、启动常驻服务、访问外部网络、写仓库，不做无关环境盘点与台账登记。',
    directives[options.scope],
    options.focusNote.trim() ? `- 重点关注：${options.focusNote.trim()}` : '',
    '## 代码规范与架构契约必审项（Track 2）',
    '- 请主动阅读目标仓库根目录及改动文件所在目录链上的 AGENTS.md、CLAUDE.md、docs/decisions/ 中相关的已接受 ADR，以及存在时的 .orca/review.md。',
    '- 检查通用约束：严禁未校验外源输入直接用 as unknown 强转掩盖类型；检查单文件行数上限、分层依赖禁忌、本应声明在配置（TOML/规则表）中的硬编码。',
    '- 若改动前端文件：核查是否绕过项目公共组件另造野生弹窗/表格/原生输入、是否漏用设计变量或违反像素刻度/图标连续形变（含 :focus-visible 键盘聚焦、:active 按压反馈、aria-pressed 与 prefers-reduced-motion）/浮层溢出避让规则；若改动可视界面，截图证据优先使用主代理提供的 DOM 测量文本，不要直接打开原始图片。',
    '- 若改动表结构/迁移：核查是否把可变业务规则写进表结构，迁移是否遵循 expand/contract。',
    '## 定级、证据门槛与 R1 控量（防过度工程与空转）',
    '- P0（致命阻断）：真实运行下会导致崩溃、数据丢失或损坏、权限与安全越界、主链路不可用。',
    '- P1（需修改）：真实外部入口可触发的逻辑错误、并发竞态、回滚缺口或性能退化；以及明确违反项目硬性 AGENTS.md、已接受 ADR、公共组件唯一实现、设计变量/像素刻度或类型校验红线的真实规范违背。',
    '- P2（真实可改小问题或建议）：真实存在且改法明确的局部改进、边界补齐或体验建议。',
    '- 证据门槛：凡依赖字面值、常量、行号、类型推断或执行顺序的 P0/P1，必须附可复现只读命令及关键输出或完整源码推理链，拿不出证据的条目降为待确认、不得计入 verdict。',
    '- R1 控量与稳定编号：P0/P1 合计最多 6 项，超出时合并同类根因或降为 P2 并说明原因；每项必须带稳定编号（如 R1-01）、真实入口、触发顺序、业务影响、证据与修复后可观测结果。',
    '- 严禁伪问题凑数：凡需绕过入口契约直接向内部函数注入内存畸形对象（如 JSON.parse 下游假设 {toString:null}）、假设用户本机受信目录已被预先篡改、或为现实不可达嵌套堆叠脆弱正则的，一律视为无效噪音，不得列入 findings。',
    '- 裁决收敛规则：裁决枚举仅限 PASS 或 NEEDS_CHANGES；仅当存在未解决的 P0 或 P1 时 verdict 才为 NEEDS_CHANGES；当 P0=0 且 P1=0 时（即使列有 P2 建议），verdict 必须输出 PASS。',
    '- 若当前会话环境另有用户级审查规范，与本模板冲突时以更严格的只读与证据要求为准。',
    '请使用简体中文大白话描述业务影响（禁止圆点中点符号），分级 P0 阻断 / P1 需修改 / P2 建议，末尾附加：',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS 或 NEEDS_CHANGES","summary":"总体结论","scope":{"startFiles":["起点文件"],"callers":["调用方"],"consumers":["契约消费者"],"siblings":["兄弟入口"]},"findings":[{"id":"R1-01","severity":"P0|P1|P2","title":"标题","impact":"业务影响","evidence":"证据","suggestion":"修复建议","file":"路径","line":1}]} -->'
  ]
    .filter(Boolean)
    .join('\n')
}

export function buildRereviewSpec(round: number, roundToken: string, extraNote: string): string {
  return [
    `[[ORCA_REVIEW_READONLY ${roundToken}]]`,
    `${roundToken} 请在同一只读审查上下文中执行第 ${round} 轮复审（防移动球门）：`,
    '1. 仅核实上一轮稳定编号项（如 R1-01）是否已真正关闭，并按影响面（调用方、契约消费者、兄弟入口）核查本次修复改动自身是否引入新回归；请在报告中保留审查跟踪号；',
    '2. 若主代理已针对某条上轮质疑给出具体源码或入口契约不可达依据，请客观核对并关闭该项，不再要求防御性过度工程；',
    '3. 严禁对未改动代码扩面深挖无关细枝末节；极端数据形态要升为 P1 须证明真实数据中存在。修复引入的新 P0 照常阻断，新 P1 标为「修复引入」直接列出由主代理修完自验收口、不再开启第 3 轮；原编号项若仍未关闭请列出双方依据交用户裁决；',
    extraNote.trim() ? `4. 主人补充说明：${sanitizeUiCopy(extraNote)}` : '',
    '请仅使用 PASS 或 NEEDS_CHANGES 输出裁决，按 <!-- ORCA_REVIEW_JSON ... --> 格式返回最新结论（未解决 P0/P1 归零则 verdict 为 PASS）。'
  ]
    .filter(Boolean)
    .join('\n')
}

export async function readAllWorkerPages(
  runCliJson: (args: string[]) => Promise<Record<string, unknown>>,
  dispatchId: string,
  maxPages = 200
): Promise<{
  pages: Array<Record<string, unknown>>
  totalMessages: number
  cursorError?: string
}> {
  const pages: Array<Record<string, unknown>> = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let totalMessages = 0

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
    const args = ['orchestration', 'worker-read', '--environment', 'local', '--dispatch', dispatchId, '--limit', '100']
    if (cursor) args.push('--cursor', cursor)
    args.push('--json')
    const rawPage = await runCliJson(args)
    const page = isPlainRecord(rawPage) ? rawPage : {}
    pages.push(page)
    const resObj = isPlainRecord(page.result) ? page.result : page
    const tr = isPlainRecord(resObj.transcript) ? resObj.transcript : {}
    const pageMsgs = Array.isArray(tr.messages) ? tr.messages.filter(isPlainRecord).length : 0
    totalMessages += pageMsgs
    const limited = Boolean(tr.limited)
    const next =
      (typeof tr.nextCursor === 'string' && tr.nextCursor) ||
      (typeof resObj.cursor === 'string' && resObj.cursor) ||
      undefined

    if (!limited) return { pages, totalMessages }
    if (!next || seenCursors.has(next)) {
      return { pages, totalMessages, cursorError: 'Worker 历史分页游标停滞或缺失，无法保证读取完整消息' }
    }
    seenCursors.add(next)
    cursor = next
  }

  return { pages, totalMessages, cursorError: `Worker 历史分页超过 ${maxPages} 页上限，无法确认完整结论` }
}

export function buildInitialReviewRecord(options: {
  runId: string
  roundToken: string
  scope: ReviewScope
  focusNote: string
  targetPath: string
  branch: string
  workspaceId?: string
  workspaceKind?: 'worktree' | 'folder'
  preset: AgentRoleProfile
  agent?: string
  model?: string
  effort?: string
  effortMode?: 'inherit' | 'agent-default' | 'explicit'
  originMain?: AgentLiveRow
  maxRounds: number
}): ReviewRunRecord {
  const sel = resolveEffectiveReviewSelection({
    preset: options.preset,
    overrideAgent: options.agent,
    overrideModel: options.model,
    overrideEffort: options.effort,
    effortMode: options.effortMode
  })
  const agentLabel = formatReviewAgentLabel(sel.agent)
  return {
    id: options.runId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options.workspaceKind ? { workspaceKind: options.workspaceKind } : {}),
    workspacePath: options.targetPath,
    branch: options.branch || '当前分支',
    scope: options.scope,
    scopeLabel: REVIEW_SCOPE_LABELS[options.scope] ?? '双轨只读审查',
    focusNote: sanitizeUiCopy(options.focusNote || ''),
    round: 1,
    maxRounds: options.maxRounds,
    status: 'running',
    launchState: 'starting',
    verdict: 'PENDING',
    summary: `正在启动 ${agentLabel} 只读审查会话`,
    agent: sel.agent,
    model: sel.model,
    effort: sel.effort,
    ...(options.originMain?.sessionId ? { originSessionId: options.originMain.sessionId } : {}),
    ...(options.originMain?.kind && options.originMain.kind !== 'worker'
      ? { originSessionKind: options.originMain.kind }
      : {}),
    ...(options.originMain?.terminalId ? { originTerminalHandle: options.originMain.terminalId } : {}),
    roundToken: options.roundToken,
    findings: [],
    source: 'manual'
  }
}
