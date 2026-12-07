import type { AgentLiveRow, ReviewRunRecord } from './protocol.ts'
import { UI_COPY } from './ui-copy.ts'

type SendRun = Pick<ReviewRunRecord, 'workspaceId' | 'reviewSessionId' | 'originSessionId' | 'findings' | 'readonlyCheckStatus' | 'readonlyViolatedFiles'>

// 同一个规则工厂供 Worker、侧栏和工作台使用。CDP 将函数连同文案表注入隔离世界。
export function createReviewTargetRules(copy: typeof UI_COPY.reviewSend) {
  function eligible(run: SendRun, agents: readonly AgentLiveRow[]) {
    const workspaceId = run.workspaceId?.trim()
    if (!workspaceId) return []
    const seen = new Set<string>()
    return agents.filter((agent): agent is AgentLiveRow & { sessionId: string } => {
      const sid = agent.sessionId
      if (!agent.canSendMain || agent.isWorker || agent.kind !== 'chat' || !sid?.trim() ||
          sid === run.reviewSessionId || agent.workspaceId?.trim() !== workspaceId || seen.has(sid)) return false
      seen.add(sid)
      return true
    })
  }

  function select(targets: readonly { sessionId: string }[], selected: string, origin?: string, active?: string) {
    return [selected, origin, active].find((id) => id && targets.some((target) => target.sessionId === id)) ||
      (targets.length === 1 ? targets[0].sessionId : '')
  }

  function findingReason(run: Pick<SendRun, 'findings' | 'readonlyCheckStatus' | 'readonlyViolatedFiles'>, checkedCount: number): string {
    if (run.readonlyCheckStatus === 'violated' || run.readonlyViolatedFiles?.length) return copy.violated
    if (!run.findings.length) return copy.noFindings
    return checkedCount ? '' : copy.unchecked
  }

  function targetReason(run: Pick<SendRun, 'workspaceId'>, count: number, selected: string): string {
    if (!run.workspaceId?.trim()) return copy.unknownWorkspace
    if (count === 0) return copy.noTarget
    return selected ? '' : copy.chooseTarget
  }

  return { eligible, select, findingReason, targetReason }
}

export const reviewTargets = createReviewTargetRules(UI_COPY.reviewSend)
