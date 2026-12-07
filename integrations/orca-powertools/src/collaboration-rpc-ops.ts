export const COLLABORATION_RPC_OPS = [
  'agent.readDetail', 'agent.sendMessage', 'agent.focus', 'subagent.start', 'subagent.action',
  'subagent.cleanupPlan', 'subagent.cleanupExecute', 'worktree.tree', 'worktree.adopt', 'roles.update', 'roles.reset'
] as const
export type CollaborationOp = typeof COLLABORATION_RPC_OPS[number]
export function isCollaborationRpc(op: string): op is CollaborationOp {
  return COLLABORATION_RPC_OPS.some(value => value === op)
}
