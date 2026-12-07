import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createQuotaTelemetryService } from '../src/quota-telemetry.ts'
import { createSessionInspector } from '../src/session-inspector.ts'

test('sessionInspector parses Claude, Codex, and Antigravity plans, subagents, brain tails, and relative tool paths', () => {
  const mod = (process.getBuiltinModule?.('node:sqlite') ?? null) as {
    DatabaseSync?: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void }
  } | null
  assert.ok(mod?.DatabaseSync, 'node:sqlite DatabaseSync must be available')

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-sess-'))
  try {
    const dbPath = path.join(tmpDir, 'agent-session-domain.db')
    const homeDir = path.join(tmpDir, 'home')
    const parentUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const childUuid = '12345678-1234-4123-8123-1234567890ab'
    const parentLogDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', parentUuid, '.system_generated', 'logs')
    const logDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', childUuid, '.system_generated', 'logs')
    mkdirSync(parentLogDir, { recursive: true })
    mkdirSync(logDir, { recursive: true })
    const parentLines = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"UI Verifier"', TypeName: '"research"' } }]
      }),
      JSON.stringify({
        type: 'GENERIC',
        content: `Created the following subagent:\n{\n  "conversationId": "${childUuid}"\n}`
      }),
      ...Array.from({ length: 450 }, (_, idx) => JSON.stringify({ type: 'GENERIC', content: `filler-${idx}-${'x'.repeat(200)}` }))
    ]
    writeFileSync(path.join(parentLogDir, 'transcript.jsonl'), parentLines.join('\n') + '\n', 'utf8')
    const childTranscriptPath = path.join(logDir, 'transcript.jsonl')
    writeFileSync(
      childTranscriptPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '已完成面板组件结构核验' }) + '\n',
      'utf8'
    )

    const db = new mod.DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE journal_chat_state (session_id TEXT, workspace_id TEXT, epoch TEXT, last_sequence INTEGER, last_activity_at INTEGER);
      CREATE TABLE journal_items (session_id TEXT, sequence INTEGER, kind TEXT, lifecycle_state TEXT, turn_completed_at INTEGER, payload_json TEXT);
    `)
    const insRec = db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
    const insState = db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)')
    const insItem = db.prepare('INSERT INTO journal_items (session_id, sequence, kind, payload_json) VALUES (?, ?, ?, ?)')
    const insTurn = db.prepare("INSERT INTO journal_items (session_id, sequence, kind, lifecycle_state, turn_completed_at, payload_json) VALUES (?, ?, 'turn', ?, ?, '{}')")

    insRec.run('sess-claude', JSON.stringify({ provider: 'claude', conversationName: 'Claude 主对话' }))
    insState.run('sess-claude', 'ws-1', 'epoch-1', 2, 1000)
    insItem.run(
      'sess-claude',
      1,
      'tool-call',
      JSON.stringify({
        observedAt: 1001,
        body: {
          callId: 'c1',
          name: 'TodoWrite',
          state: 'completed',
          input: { todos: [{ content: '检查组件接口', status: 'completed' }, { content: '运行回归测试', status: 'in_progress' }] }
        }
      })
    )
    insItem.run(
      'sess-claude',
      2,
      'tool-call',
      JSON.stringify({
        observedAt: 1002,
        body: {
          callId: 'c2',
          name: 'Task',
          state: 'running',
          input: { description: '静态代码审查', subagent_type: 'reviewer' }
        }
      })
    )

    insRec.run('sess-codex', JSON.stringify({ provider: 'codex', conversationName: 'Codex 修复任务' }))
    insState.run('sess-codex', 'ws-1', 'epoch-1', 2, 2000)
    insItem.run(
      'sess-codex',
      1,
      'tool-call',
      JSON.stringify({
        observedAt: 2001,
        body: {
          callId: 'x1',
          name: 'update_plan',
          state: 'completed',
          input: { plan: [{ step: '梳理 DOM 结构', status: 'completed' }, { step: '收口样式', status: 'pending' }] }
        }
      })
    )
    insItem.run(
      'sess-codex',
      2,
      'tool-call',
      JSON.stringify({
        observedAt: 2002,
        body: {
          callId: 'x2',
          name: 'spawn_agent',
          state: 'running',
          input: { role: 'Explorer', model: 'gpt-5.4-codex' }
        }
      })
    )

    insRec.run(
      'sess-agy',
      JSON.stringify({
        provider: 'antigravity',
        conversationName: 'Agy 全量验收',
        location: { workspaceId: 'id1::C:/ws' },
        providerHandleChain: [{ linkId: `antigravity-2-${parentUuid}` }]
      })
    )
    insState.run('sess-agy', 'ws-1', 'epoch-1', 3, 3000)
    insItem.run(
      'sess-agy',
      1,
      'tool-call',
      JSON.stringify({
        observedAt: 3001,
        body: {
          callId: 'a1',
          name: 'update_steps',
          state: 'completed',
          input: { steps: [{ title: '切换组件面板', status: 'done' }, { title: '端到端截图验证', status: 'in_progress' }] }
        }
      })
    )
    insItem.run(
      'sess-agy',
      2,
      'tool-call',
      JSON.stringify({
        observedAt: 3002,
        body: {
          callId: 'a2',
          name: 'invoke_subagent',
          state: 'running',
          input: { Role: 'UI Verifier', TypeName: 'research' }
        }
      })
    )
    for (let seq = 3; seq <= 189; seq += 1) {
      insItem.run(
        'sess-agy',
        seq,
        'tool-call',
        JSON.stringify({
          observedAt: 3000 + seq,
          body: { callId: `filler-${seq}`, name: 'read_file', state: 'completed', input: { Path: '/C:/ws/src/filler.ts' } }
        })
      )
    }
    insItem.run(
      'sess-agy',
      190,
      'tool-call',
      JSON.stringify({
        observedAt: 3200,
        body: {
          callId: 'a3',
          name: 'read_file',
          state: 'completed',
          input: { Path: '/C:/ws/src/demo.ts', StartLine: 10, EndLine: 25 }
        }
      })
    )
    insTurn.run('sess-claude', 3, 'running', null)
    insTurn.run('sess-agy', 195, 'completed', 3999)
    db.close()

    const inspector = createSessionInspector({ dbPath, homeDir, mockMode: false })

    const claudeOv = inspector.inspectSession('sess-claude', 'ws-1', 'C:\\ws')
    assert.equal(claudeOv?.provider, 'claude')
    assert.equal(claudeOv?.sessionActive, true)
    assert.equal(claudeOv?.plan?.doneCount, 1)
    assert.equal(claudeOv?.plan?.totalCount, 2)
    assert.equal(claudeOv?.subagents[0]?.source, 'claude-task')
    assert.equal(claudeOv?.subagents[0]?.state, 'working')

    const codexOv = inspector.inspectSession('sess-codex', 'ws-1', 'C:\\ws')
    assert.equal(codexOv?.provider, 'codex')
    assert.equal(codexOv?.plan?.steps[0]?.title, '梳理 DOM 结构')
    assert.equal(codexOv?.subagents[0]?.source, 'codex-agent')

    const agyOv = inspector.inspectSession('sess-agy', 'ws-1', 'C:\\ws')
    assert.equal(agyOv?.provider, 'antigravity')
    assert.equal(agyOv?.sessionActive, false)
    assert.equal(agyOv?.lastTurnCompletedAt, 3999)
    assert.equal(agyOv?.workspaceId, 'id1::C:/ws')
    assert.equal(agyOv?.plan?.totalCount, 2)
    assert.equal(agyOv?.subagents[0]?.source, 'agy-subagent')
    assert.equal(agyOv?.subagents[0]?.childSessionId, childUuid)
    assert.equal(agyOv?.subagents[0]?.state, 'done')
    assert.equal(agyOv?.subagents[0]?.latestAction, '已完成面板组件结构核验')
    assert.equal(agyOv?.recentTools[0]?.summary, 'src/demo.ts:10-25')

    // Child transcript update invalidates cache even when parent last_sequence is unchanged
    writeFileSync(
      childTranscriptPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '已更新子代理最新摘要' }) + '\n',
      'utf8'
    )
    const future = new Date(Date.now() + 5000)
    utimesSync(childTranscriptPath, future, future)
    const agyUpdated = inspector.inspectSession('sess-agy', 'ws-1', 'C:\\ws')
    assert.equal(agyUpdated?.subagents[0]?.latestAction, '已更新子代理最新摘要')

    // Known empty workspace must NOT fall back across workspaces
    const emptyWsOv = inspector.inspectSession(undefined, 'ws-empty', 'C:\\empty')
    assert.equal(emptyWsOv, null)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('quotaTelemetry filters unconfigured Cursor 0% entry while preserving configured accounts', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-cur-'))
  try {
    const svc = createQuotaTelemetryService({
      homeDir: tmpHome,
      listCustomProviders: async () => [],
      getProviderSecret: async () => '',
      probeEndpointQuota: async () => ({ kind: 'metered', windows: [] }),
      runOrcaAccountList: async () => ({
        cursor: { accounts: [] },
        rateLimits: {
          antigravity: {
            status: 'ok',
            buckets: [{ group: 'Gemini', windowName: 'Five Hour', usedPercent: 12, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 }]
          },
          cursor: {
            status: 'ok',
            session: { usedPercent: 0, resetsAt: Date.now() + 3_600_000 }
          },
          claude: {
            status: 'ok',
            session: { usedPercent: 15, resetsAt: Date.now() + 3_600_000 }
          }
        }
      })
    })
    const summary = await svc.buildSummary(true)
    assert.equal(summary.quotas.some((q) => q.id === 'orca:cursor'), false)
    assert.equal(summary.quotas.some((q) => q.id.startsWith('orca:agy:')), true)
    assert.equal(summary.quotas.some((q) => q.id === 'orca:claude'), true)
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }
})
