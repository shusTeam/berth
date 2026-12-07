import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { createAgentLiveService } from '../src/agent-live.ts'
import { interpolateMorphPath } from '../src/morph-core.ts'
import { buildMergedAgentRows } from '../src/review-agents.ts'
import { matchesWorkspaceFilter } from '../src/review-cli.ts'

test('morph icons sendCheck and steerBolt interpolate cleanly across endpoints', () => {
  for (const name of ['sendCheck', 'steerBolt'] as const) {
    const p0 = interpolateMorphPath(name, 0)
    const pm = interpolateMorphPath(name, 0.5)
    const p1 = interpolateMorphPath(name, 1)
    assert.equal(p0.length > 0 && pm.length > 0 && p1.length > 0, true)
    assert.notEqual(p0, p1)
    assert.equal(p0.includes('NaN') || pm.includes('NaN') || p1.includes('NaN'), false)
  }
})

test('warmWorkerHints + buildMergedAgentRows deduplicates structured worker and filters released ghosts', async () => {
  const sidActive = '3c6a5cab-568d-4377-b533-89273dad7b17'
  const sidParent = 'b31d9f29-e262-4d45-b556-7dffcba162d4'
  const live = createAgentLiveService({
    mockMode: false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async () => false,
    log: () => {},
    runCliJson: async (args) => {
      assert.equal(args[0] === 'orchestration' && args[1] === 'worker-read', true)
      return {
        ok: true,
        result: {
          dispatchId: 'ctx_active',
          source: 'transcript',
          provider: 'codex',
          transcript: {
            messages: [
              {
                id: 'm1',
                role: 'user',
                blocks: [
                  {
                    type: 'text',
                    text: [
                      'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
                      `Your coordinator's Orca session ID is: orca_session_id:${sidParent}`,
                      'Your task ID is: task_99',
                      `Your Orca session ID is: orca_session_id:${sidActive}`
                    ].join('\n')
                  }
                ]
              }
            ],
            limited: false
          }
        }
      }
    }
  })

  const cliWorkers: Array<Record<string, unknown>> = [
    {
      dispatchId: 'ctx_active',
      taskId: 'task_99',
      state: 'ready',
      outcome: 'in_progress',
      liveness: 'live',
      agent: 'codex/gpt-5.4-codex',
      terminal: 'structworker_1',
      terminalState: 'retained',
      workspace: 'repo1::C:/ws/feat-a'
    },
    {
      dispatchId: 'ctx_ghost_old',
      taskId: 'task_1',
      state: 'succeeded',
      liveness: 'exited',
      terminalState: 'released',
      workspace: 'repo1::C:/ws/main'
    }
  ]

  await live.warmWorkerHints(cliWorkers)
  const rows = buildMergedAgentRows({
    cliAgents: [
      {
        orcaSessionId: sidActive,
        kind: 'chat',
        agent: 'codex',
        state: 'working',
        worktreeId: 'repo1::C:/ws/feat-a',
        repo: 'berth',
        workspace: 'feat-a',
        title: 'Codex 增量改动初审',
        lastAssistantMessage: '正在检查分支竞态',
        updatedAt: 2000
      }
    ],
    cliWorkers,
    hostAgents: [],
    activeReviewSids: new Set<string>(),
    sessionWorkerHints: live.getSessionWorkerHints()
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, 'Codex 增量改动初审')
  assert.equal(rows[0].dispatchId, 'ctx_active')
  assert.equal(rows[0].sessionId, sidActive)
  assert.equal(rows[0].parentSessionId, sidParent)
  assert.equal(rows[0].model, 'gpt-5.4-codex')
  assert.equal(rows[0].workspaceLabel, 'berth / feat-a')
  assert.equal(rows[0].canSend, true)
  assert.equal(rows[0].canSendMain, false)
})

test('readDetail handles incremental worker-read, tool grouping, ORCA_REVIEW_JSON stripping, and source_changed reset', async () => {
  let step = 0
  const calls: string[][] = []
  const live = createAgentLiveService({
    mockMode: false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async () => false,
    log: () => {},
    runCliJson: async (args) => {
      calls.push(args)
      step += 1
      if (step === 1) {
        return {
          ok: true,
          result: {
            source: 'transcript',
            sourceIdentity: 'id-v1',
            provider: 'codex',
            status: { worker: 'working', liveness: 'live' },
            projection: { outcome: 'in_progress', stage: { worker: 'working' } },
            transcript: {
              limited: false,
              nextCursor: 'cur_1',
              messages: [
                {
                  id: 'u1',
                  role: 'user',
                  blocks: [{ type: 'text', text: 'You are working inside Orca, a multi-agent IDE.\nTask: Audit API' }]
                },
                {
                  id: 'a1',
                  role: 'assistant',
                  blocks: [
                    { type: 'thinking', text: 'Inspecting callers first.' },
                    { type: 'tool-call', callId: 'c1', name: 'shell', state: 'running', input: { command: '"pwsh.exe" -Command "git diff --stat"' } }
                  ]
                }
              ]
            }
          }
        }
      }
      if (step === 2) {
        return {
          ok: true,
          result: {
            source: 'transcript',
            sourceIdentity: 'id-v1',
            provider: 'codex',
            status: { worker: 'working', liveness: 'live' },
            transcript: {
              limited: false,
              nextCursor: 'cur_2',
              messages: [
                {
                  id: 'a1',
                  role: 'assistant',
                  blocks: [
                    { type: 'thinking', text: 'Inspecting callers first.' },
                    { type: 'tool-call', callId: 'c1', name: 'shell', state: 'completed', durationMs: 420, exitCode: 0, input: { command: 'git diff --stat' } },
                    { type: 'tool-result', callId: 'c1', output: '1 file changed' },
                    { type: 'tool-call', callId: 'c2', name: 'read_file', state: 'completed', input: { Path: 'src/app.ts', StartLine: 10, EndLine: 20 } }
                  ]
                },
                {
                  id: 'a2',
                  role: 'assistant',
                  blocks: [{ type: 'text', text: '审查结论正常\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS"} -->' }]
                }
              ]
            }
          }
        }
      }
      if (step === 3) {
        const err = new Error('cursor invalidated: source_changed') as Error & { code?: string }
        err.code = 'source_changed'
        throw err
      }
      return {
        ok: true,
        result: {
          source: 'terminal',
          status: { worker: 'running', liveness: 'live' },
          terminal: { tail: ['Running go test...', 'PASS'], truncated: false }
        }
      }
    }
  })

  const d1 = await live.readDetail({ id: 'w1', dispatchId: 'ctx_w1', kind: 'worker' })
  assert.equal(d1.ok, true)
  assert.equal(d1.state, 'working')
  assert.equal(d1.phaseLabel, '正在执行 shell')
  assert.equal(d1.segments[0]?.kind, 'user')
  assert.equal(d1.segments[0]?.kind === 'user' && d1.segments[0].isPreamble, true)
  const t1 = d1.segments.find((s) => s.kind === 'tools')
  assert.equal(t1?.kind === 'tools' && t1.runningCount, 1)

  const d2 = await live.readDetail({ id: 'w1', dispatchId: 'ctx_w1', kind: 'worker' })
  assert.equal(calls[1].includes('cur_1'), true)
  assert.equal(d2.totalToolCount, 2)
  const msgSeg = d2.segments.find((s) => s.kind === 'assistant')
  assert.equal(msgSeg?.kind === 'assistant' ? msgSeg.text : '', '审查结论正常')

  const d3 = await live.readDetail({ id: 'w1', dispatchId: 'ctx_w1', kind: 'worker' })
  assert.equal(d3.source, 'terminal-screen')
  assert.equal(d3.segments[0]?.kind, 'terminal')
  assert.equal(calls.at(-1)?.includes('--cursor'), false)
})

test('readDetail normalizes agent read and terminal read screen outputs', async () => {
  const live = createAgentLiveService({
    mockMode: false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async () => false,
    log: () => {},
    runCliJson: async (args) => {
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          ok: true,
          result: {
            state: 'working',
            limited: true,
            entries: [
              { kind: 'reasoning', text: 'Checking worker loop' },
              { kind: 'tool', name: 'execute', state: 'completed' },
              { kind: 'tool', name: 'execute', state: 'running' }
            ]
          }
        }
      }
      return {
        ok: true,
        result: {
          terminal: { status: 'running', tail: ['vite ready at 5173'], truncated: false }
        }
      }
    }
  })

  const ag = await live.readDetail({ id: 's1', sessionId: 's1', kind: 'chat' })
  assert.equal(ag.source, 'agent-read')
  assert.equal(ag.state, 'working')
  assert.equal(ag.phaseLabel, '正在执行 execute')
  assert.equal(ag.segments.length, 2)
  assert.equal(ag.segments[1]?.kind === 'tools' && ag.segments[1].tools.length, 2)

  const term = await live.readDetail({ id: 't1', terminalHandle: 'term_h1', kind: 'terminal' })
  assert.equal(term.source, 'terminal-screen')
  assert.equal(term.sendChannel, 'terminal')
  assert.equal(term.segments[0]?.kind === 'terminal' && term.segments[0].lines[0], 'vite ready at 5173')
})

test('sendMessage routes across chat (--now), worker (--from + --interrupt + cleanup), and guards timeout fallback', async () => {
  const recordedCalls: string[][] = []
  let writtenBodyPath = ''
  let writtenBodyContent = ''
  let chatErrorCode = ''

  const live = createAgentLiveService({
    mockMode: false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async () => false,
    log: () => {},
    runCliJson: async (args) => {
      recordedCalls.push(args)
      if (args[0] === 'agent' && args[1] === 'send') {
        if (chatErrorCode) {
          const err = new Error(`mock error ${chatErrorCode}`) as Error & { code?: string }
          err.code = chatErrorCode
          throw err
        }
        return { ok: true, result: { status: 'accepted', receipt: { requestId: 'chat-req-1' } } }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const idx = args.indexOf('--body-file')
        if (idx >= 0) {
          writtenBodyPath = args[idx + 1]
          writtenBodyContent = readFileSync(writtenBodyPath, 'utf8')
        }
        return { ok: true, result: { delivery: 'followed_up', state: 'ready', dispatchId: 'ctx_follow_2' } }
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        return { ok: true, result: { send: { accepted: true } } }
      }
      return { ok: true, result: {} }
    }
  })

  // 1. Chat channel with steer passes --now
  const chatRes = await live.sendMessage({
    id: 'row1',
    sessionId: 'sid-1',
    dispatchId: 'ctx_1',
    kind: 'chat',
    text: '请优先检查回滚链路',
    steer: true,
    retryRequestId: 'retry-chat-1'
  })
  assert.equal(chatRes.ok, true)
  assert.equal(chatRes.channel, 'chat')
  assert.equal(recordedCalls[0].includes('--now'), true)
  assert.equal(recordedCalls[0].includes('retry-chat-1'), true)

  // 2. runtime_timeout NEVER falls back to worker channel
  chatErrorCode = 'runtime_timeout'
  const timeoutRes = await live.sendMessage({
    id: 'row1',
    sessionId: 'sid-1',
    dispatchId: 'ctx_1',
    kind: 'chat',
    text: '重试发送',
    retryRequestId: 'retry-chat-2'
  })
  assert.equal(timeoutRes.ok, false)
  assert.equal(recordedCalls.some((a) => a[0] === 'orchestration'), false)

  // 3. agent_unknown falls back cleanly to worker channel (--from powertools_panel + temp file cleanup)
  chatErrorCode = 'agent_unknown'
  const fallbackRes = await live.sendMessage({
    id: 'row1',
    sessionId: 'sid-1',
    dispatchId: 'ctx_1',
    kind: 'chat',
    text: '转 Worker 通道继续',
    steer: true,
    retryRequestId: 'retry-chat-3'
  })
  assert.equal(fallbackRes.ok, true)
  assert.equal(fallbackRes.channel, 'worker')
  assert.equal(fallbackRes.followUpDispatchId, 'ctx_follow_2')
  const orchCall = recordedCalls.at(-1)!
  assert.equal(orchCall.includes('--from') && orchCall.includes('powertools_panel'), true)
  assert.equal(orchCall.includes('--interrupt'), true)
  assert.equal(orchCall.includes('retry-chat-3'), false)
  assert.equal(writtenBodyContent, '转 Worker 通道继续')
  assert.equal(existsSync(writtenBodyPath), false)

  // 4. Terminal channel passes --enter + --interrupt
  const termRes = await live.sendMessage({
    id: 'row2',
    terminalHandle: 'term_x1',
    kind: 'terminal',
    text: 'git status',
    steer: true
  })
  assert.equal(termRes.ok, true)
  assert.equal(termRes.channel, 'terminal')
  const termCall = recordedCalls.at(-1)!
  assert.equal(termCall.includes('--enter') && termCall.includes('--interrupt'), true)
})

test('multi-page worker-read with changing sourceIdentity advances without looping and workspace filter deduplicates provider hostAgents', async () => {
  const seenArgs: string[][] = []
  const live = createAgentLiveService({
    mockMode: false,
    focusTerminalHost: async () => false,
    openWorkspaceHost: async () => false,
    log: () => {},
    runCliJson: async (args) => {
      seenArgs.push(args)
      const cursorIdx = args.indexOf('--cursor')
      const cur = cursorIdx >= 0 ? args[cursorIdx + 1] : ''
      if (!cur) {
        return {
          ok: true,
          result: {
            source: 'transcript',
            sourceIdentity: 'id-page-1',
            status: { worker: 'succeeded', liveness: 'exited' },
            transcript: {
              limited: true,
              nextCursor: 'page_2',
              messages: [{ id: 'p1', role: 'assistant', blocks: [{ type: 'text', text: '第一页进展' }] }]
            }
          }
        }
      }
      return {
        ok: true,
        result: {
          source: 'transcript',
          sourceIdentity: 'id-page-2',
          status: { worker: 'succeeded', liveness: 'exited' },
          transcript: {
            limited: false,
            messages: [{ id: 'p2', role: 'assistant', blocks: [{ type: 'text', text: '第二页结论' }] }]
          }
        }
      }
    }
  })

  const detail = await live.readDetail({ id: 'w-multi', dispatchId: 'ctx_multi', kind: 'worker' })
  assert.equal(detail.ok, true)
  assert.equal(seenArgs.length, 2)
  assert.equal(detail.segments.filter((s) => s.kind === 'assistant').length, 2)

  assert.equal(matchesWorkspaceFilter('1d4cc02c::/workspace/berth', 'identity:wt2:local:abc', '/workspace/berth'), true)
  assert.equal(matchesWorkspaceFilter('repo2::/workspace/other', 'identity:wt2:local:abc', '/workspace/berth'), false)

  const merged = buildMergedAgentRows({
    cliAgents: [
      {
        orcaSessionId: 'orca-sess-1',
        kind: 'chat',
        agent: 'codex',
        state: 'done',
        worktreeId: '1d4cc02c::/workspace/berth',
        repo: 'berth',
        workspace: 'main',
        title: '校准版分级审查复核 (powertools)',
        updatedAt: 1000
      }
    ],
    cliWorkers: [
      {
        dispatchId: 'ctx_stale_ghost',
        state: 'succeeded',
        liveness: 'unverifiable',
        workspace: '1d4cc02c::/workspace/berth'
      }
    ],
    hostAgents: [
      {
        terminalId: null,
        title: 'codex',
        agent: 'codex',
        state: 'done',
        stateStartedAt: 1000,
        sessionId: 'raw-provider-id-01a23ad3'
      }
    ],
    activeReviewSids: new Set<string>(),
    filterWorkspaceId: 'identity:wt2:local:abc',
    filterWorkspacePath: '/workspace/berth'
  })

  assert.equal(merged.length, 1)
  assert.equal(merged[0].sessionId, 'orca-sess-1')
  assert.equal(merged[0].title, '校准版分级审查复核 (powertools)')
})
