// 面板（TS）与注入页（经 cdp-utils 序列化为 globalThis.__orcaPtCopy）共用的唯一界面文案表。
// 界面一律显示这里的中文名；原始 ID 只进 tooltip。

export type CopyTone = 'ok' | 'warn' | 'danger' | 'muted'

export const UI_COPY = {
  feedback: {
    successMs: 3500,
    confirmResetMs: 5000
  },
  provider: {
    saved: '已保存供应商',
    savedWithDraft: '已保存，当前草稿仍有未保存修改',
    clearKeyFailed: '清除密钥失败',
    keyCleared: '已清除已存密钥'
  },
  reviewSend: {
    violated: '只读违规，本轮结果已作废',
    noFindings: '本轮没有可发回的问题',
    unchecked: '请先勾选要发回的问题',
    unknownWorkspace: '该审查记录缺少可核实的工作区标识',
    noTarget: '当前工作区没有可接收的主对话',
    chooseTarget: '请先选择目标主对话',
    staleTarget: '目标主对话已关闭、不可接收或不属于该审查工作区，请重新选择'
  },
  pace: {
    untouched: { label: '未使用', tone: 'muted' },
    early: { label: '周期刚开始', tone: 'muted' },
    steady: { label: '节奏正常', tone: 'muted' },
    surplus: { label: '有结余', tone: 'ok' },
    fast: { label: '用得偏快', tone: 'warn' }
  },
  routeRole: {
    primary: '主用',
    fallback: '备用',
    override: '接管',
    official: '官方账号'
  },
  effort: {
    none: '关闭',
    minimal: '极简',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
    ultra: '极致'
  },
  reviewScope: {
    diff: '改动审查',
    plan: '方案审查',
    'audit-perf': '性能专项',
    'audit-security': '安全专项',
    'audit-arch': '架构专项'
  },
  reviewVerdict: {
    PASS: { label: '通过', tone: 'ok' },
    NEEDS_CHANGES: { label: '待修复', tone: 'warn' },
    ERROR: { label: '失败', tone: 'danger' },
    PENDING: { label: '审查中', tone: 'muted' }
  },
  reviewStatus: {
    running: '审查中',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
    released: '已释放'
  },
  agentSource: {
    'claude-task': 'Claude 子任务',
    'codex-agent': 'Codex 子代理',
    'agy-subagent': 'Antigravity 子代理',
    'external-api': '外部模型',
    'orca-worker': 'Orca 编排 Worker'
  },
  telemetrySource: {
    app: 'Orca 对话',
    cli: '命令行代理'
  },
  protocol: {
    openai: 'OpenAI 兼容',
    'openai-responses': 'OpenAI Responses',
    anthropic: 'Anthropic',
    gemini: 'Gemini'
  },
  // 额度术语：只在页面首次出现处用 tooltip 解释一次
  quotaTerm: {
    '5h': { label: '5 小时窗口', tip: '5 小时窗口：最近 5 小时内可用的额度，用量随时间滚动释放' },
    weekly: { label: '周限额', tip: '周限额：每 7 天重置一次的总额度' },
    monthly: { label: '30 天限额', tip: '30 天限额：每 30 天重置一次的总额度' },
    paceTick: '配速竖线：按时间均匀消耗时此刻应剩余的比例；进度条越过竖线说明有结余，没到竖线说明用得偏快',
    expectedRemaining: '预计剩余'
  },
  // 审查覆盖范围四项
  reviewCoverage: {
    startFiles: { label: '起点', tip: '起点：本次改动直接涉及的文件' },
    callers: { label: '调用方', tip: '调用方：调用这些改动代码的位置' },
    consumers: { label: '消费者', tip: '消费者：读取这些改动产出数据的位置' },
    siblings: { label: '兄弟入口', tip: '兄弟入口：与改动入口同级、可能需要同步修改的入口' }
  },
  auditScopeNote: '沿用改动审查的模型配置',
  // 「默认（实际值）」统一写法：value 为空时只写「默认」
  defaultOf: '默认',
  unknown: '未知',
  // 以下为侧栏面板追加键
  reviewAgent: {
    claude: 'Claude Code',
    codex: 'Codex',
    antigravity: 'Antigravity',
    copilot: 'Copilot',
    cursor: 'Cursor',
    opencode: 'OpenCode',
    dsh: 'DeepSeek Harness',
    pi: 'Pi',
    grok: 'Grok',
    devin: 'Devin'
  },
  agentState: {
    working: '运行中',
    blocked: '受阻',
    waiting: '等待中',
    done: '已结束',
    failed: '失败',
    unknown: '未知'
  },
  requestState: {
    pending: '模型请求中',
    streaming: '模型输出中'
  },
  cdpStatus: {
    connected: '已连接 Orca 页面',
    disconnected: '未连接 Orca 页面',
    connecting: '连接中'
  }
} as const

export type UiCopy = typeof UI_COPY

export function defaultLabel(actual: string | undefined | null): string {
  const v = String(actual ?? '').trim()
  return v ? `${UI_COPY.defaultOf}（${v}）` : UI_COPY.defaultOf
}

export function effortName(value: string | undefined | null): string {
  const key = String(value ?? '').trim() as keyof typeof UI_COPY.effort
  return (UI_COPY.effort as Record<string, string>)[key] ?? (key || UI_COPY.unknown)
}

const POLICY_COPY: Record<string, string> = {
  orch_inline_preferred: '当前 orch 会话应内联执行该角色。确需并行时，请明确确认并填写理由。',
  orch_inline_only: '当前 orch 会话只能内联执行该角色。',
  orch_caller_unknown: '无法确认发起会话，请指定协调者会话。',
  orch_probe_unavailable: '会话数据库暂不可读，无法核实派发策略。',
  nested_dispatch_blocked: '该角色未授权嵌套派发，请将拆分需求交回协调者。',
  depth_exceeded: '派发层级超限。',
  premium_ack_required: '该角色需要在角色配置中确认高额度用途。',
  premium_agent_blocked: '本次代理或模型覆盖需要明确确认高额度用途。',
  force_reason_required: '请填写至少四个字符的并行理由。'
}
export function dispatchPolicyText(code: string): string {
  return Object.hasOwn(POLICY_COPY, code) ? POLICY_COPY[code] : '派发策略未通过。'
}
