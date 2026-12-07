import type { AgentEffort, AgentRoleProfile, ReviewScope } from './protocol.ts'
import { isAgentEffort, isValidAgentId, sanitizeModelId } from './agent-roles.ts'

export function reviewRoleId(scope: ReviewScope): 'plan-review' | 'diff-review' {
  return scope === 'plan' ? 'plan-review' : 'diff-review'
}

interface EffectiveReviewSelection {
  preset: AgentRoleProfile
  agentChanged: boolean
  agent: string
  model: string
  effort: AgentEffort
  effortRequiresModel: boolean
}

export const REVIEW_AGENT_LABELS: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  copilot: 'Copilot',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  pi: 'Pi',
  grok: 'Grok',
  devin: 'Devin'
}

export function formatReviewAgentLabel(agent: string | undefined): string {
  const clean = String(agent || '').trim().toLowerCase()
  if (!clean) return '未知代理'
  return REVIEW_AGENT_LABELS[clean] || clean
}

export function resolveEffectiveReviewSelection(input: {
  preset: AgentRoleProfile
  overrideAgent?: string
  overrideModel?: string
  overrideEffort?: string
  effortMode?: 'inherit' | 'agent-default' | 'explicit'
  supportedEfforts?: readonly string[]
}): EffectiveReviewSelection {
  const preset = input.preset
  const cleanOverrideAgent = input.overrideAgent?.trim().toLowerCase() || ''
  const agent = cleanOverrideAgent && isValidAgentId(cleanOverrideAgent) ? cleanOverrideAgent : preset.agent
  const agentChanged = Boolean(agent && agent !== preset.agent)
  const explicitModel = input.overrideModel !== undefined ? sanitizeModelId(input.overrideModel) : null
  const model = explicitModel !== null ? explicitModel : agentChanged ? '' : preset.model
  const effortRequiresModel = !model
  let effort: AgentEffort | '' = ''
  if (!effortRequiresModel) {
    effort =
      input.effortMode === 'agent-default'
        ? ''
        : input.overrideEffort !== undefined
          ? (isAgentEffort(input.overrideEffort) ? input.overrideEffort : '')
          : agentChanged
            ? ''
            : preset.effort
    const supported = input.supportedEfforts
    if (effort && supported && supported.length > 0 && !supported.includes(effort)) {
      effort = !agentChanged && supported.includes(preset.effort) ? preset.effort : ''
    }
  }
  return { preset, agentChanged, agent, model, effort, effortRequiresModel }
}
