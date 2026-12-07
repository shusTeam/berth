import type { createAgentLiveService } from './agent-live.ts'
import { sessionAddress } from './orca-db.ts'
import type { OrchestrationFacts } from './orchestration-facts.ts'
import type { ReviewActionResult, ReviewRunRecord, ReviewScope, SubagentActionInput } from './protocol.ts'
import { verifyOrchestrationSendReceipt, DEFINITIVE_NON_DELIVERY_CODES } from './review-cli.ts'
import { withSpecFile } from './subagent-launch.ts'
import { findWorktree, loadWorktreePs, type RunCliJson } from './worktree-lineage.ts'

interface ActionDeps {
  runCliJson: RunCliJson
  getFacts: () => OrchestrationFacts
  live: Pick<ReturnType<typeof createAgentLiveService>, 'answerQuestion' | 'stopWorker' | 'releaseWorker' | 'sendMessage'>
  startReview: (input: { scope: ReviewScope; targetWorktreeId: string; originSessionId?: string; focusNote?: string; allowPremium?: boolean; targetAgent?: string; targetModel?: string }) => Promise<ReviewActionResult>
  getReviews: () => Promise<ReviewRunRecord[]>
}
export function createSubagentActions(deps: ActionDeps) {
  return async function action(input: SubagentActionInput) {
    const facts = deps.getFacts()
    const task = facts.byDispatchId.get(input.dispatchId)
    if (!facts.available || !task) return { ok: false, error: '无法核实派发记录' }
    try {
      if (input.action === 'open') {
        if (!task.worktreeId) throw new Error('派发未关联工作树')
        const receipt = await deps.runCliJson(['worktree', 'activate', '--environment', 'local', '--worktree', 'id:' + task.worktreeId, '--json'])
        if (receipt.ok !== true) throw new Error('Orca 未确认工作树打开')
        return { ok: true, message: '已打开关联工作树' }
      }
      if (input.action === 'review') {
        if (!task.worktreeId) throw new Error('派发未关联工作树')
        const result = await deps.startReview({ scope: input.reviewScope ?? 'diff', targetWorktreeId: task.worktreeId,
          originSessionId: task.runCoordinatorSessionId, focusNote: input.text, allowPremium: input.allowPremium, targetAgent: task.agent, targetModel: task.model })
        return { ok: result.ok, reviewRun: result.run, error: result.error, code: result.code, message: result.warnings?.join('、') }
      }
      if (input.action === 'answer') {
        if (!input.text || !input.questionMessageId || task.openQuestion?.messageId !== input.questionMessageId) throw new Error('提问已处理或与派发不匹配')
        return deps.live.answerQuestion(task.dispatchId, input.questionMessageId, input.text, task.runCoordinatorSessionId)
      }
      if (input.action === 'stop') {
        if (task.uiState === 'done') throw new Error('派发已结束')
        return deps.live.stopWorker(task.dispatchId)
      }
      if (input.action === 'release') {
        if (task.uiState !== 'done') throw new Error('派发仍在进行')
        return deps.live.releaseWorker(task.dispatchId)
      }
      if (task.uiState !== 'done' || !task.finalReport) throw new Error('派发尚无可交接的最终报告')
      const review = (await deps.getReviews()).filter(run => run.workspaceId && run.workspaceId === task.worktreeId).sort((a, b) => b.updatedAt - a.updatedAt)[0]
      const target = task.worktreeId ? findWorktree(await loadWorktreePs(deps.runCliJson).catch(() => []), task.worktreeId) : undefined
      const files = task.filesModified ?? []
      const body = ['工作树交付：' + (task.title || task.taskId), target ? '工作树：' + target.path : task.worktreeId ? '工作树：' + task.worktreeId : '',
        target?.branch ? '分支：' + target.branch : '', task.finalReport,
        ...files.slice(0, 30).map(file => '- ' + file), files.length > 30 ? '另有 ' + (files.length - 30) + ' 个文件' : '',
        review ? '审查结论：' + review.verdict + ' ' + review.summary : '', input.text ?? ''].filter(Boolean).join('\n')
      if (task.runCoordinatorSessionId) {
        const res = await deps.live.sendMessage({ id: task.runCoordinatorSessionId, kind: 'chat', sessionId: task.runCoordinatorSessionId, text: body })
        if (res.ok) return res
        // 未知投递结果不可重投，避免协调者收到两份交付。
        if (!res.code || (!DEFINITIVE_NON_DELIVERY_CODES.has(res.code) && res.code !== 'channel_unavailable')) return res
      }
      if (!task.runId) throw new Error('缺少 Run 协调者地址')
      const sender = task.runCoordinatorSessionId ? ['--from', sessionAddress(task.runCoordinatorSessionId)] : []
      await withSpecFile('handoff.md', body, async file => verifyOrchestrationSendReceipt(await deps.runCliJson(
        ['orchestration', 'send', '--environment', 'local', '--to', 'run:' + task.runId, '--type', 'handoff', '--subject', '工作树交付', '--body-file', file, ...sender, '--json']
      )))
      return { ok: true, message: '已交付给 Run 协调者' }
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
      return { ok: false, error: error instanceof Error ? error.message : String(error), code }
    }
  }
}
