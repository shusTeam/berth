import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { createAgentLiveService } from '../src/agent-live.ts'
import { DEFAULT_SETTINGS, type ReviewRunRecord } from '../src/protocol.ts'
import { buildInitialReviewRecord } from '../src/review-agents.ts'
import { buildRound2TransitionRecord } from '../src/review-cli.ts'
import { createReviewManager } from '../src/review-manager.ts'
import { BUILTIN_ROLES } from '../src/agent-roles.ts'
import { resolveEffectiveReviewSelection } from '../src/review-selection.ts'
import { applyReadonlyViolationIfDirty, captureWorkspaceSnapshotDetailed, diffWorkspaceSnapshots } from '../src/review-readonly-guard.ts'
import { pollRunningReviewRun, sanitizeStoredReviewRecord } from '../src/review-runtime.ts'
import { hasAuthoritativeReviewVerdict, parseReviewOutput } from '../src/review-verdict.ts'
import { parseReviewRereview } from '../src/worker-prefs.ts'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

test('R1-01..R1-07 regressions: git HEAD/index snapshot, explicit dispatch routing, effective preset, verdict table & title focus', async () => {
  const gitDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r1git-'))
  try {
    await execFileAsync('git', ['init'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['config', 'user.name', 'Tester'], { cwd: gitDir, windowsHide: true })
    writeFileSync(path.join(gitDir, 'tracked.txt'), 'v1\n', 'utf8')
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: gitDir, windowsHide: true })
    const sClean1 = await captureWorkspaceSnapshotDetailed(gitDir)
    assert.equal(sClean1.status, 'ok')
    writeFileSync(path.join(gitDir, 'tracked.txt'), 'v2\n', 'utf8')
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: gitDir, windowsHide: true })
    await execFileAsync('git', ['commit', '-m', 'second'], { cwd: gitDir, windowsHide: true })
    const sClean2 = await captureWorkspaceSnapshotDetailed(gitDir)
    assert.equal(sClean2.status, 'ok')
    if (sClean1.status === 'ok' && sClean2.status === 'ok') {
      assert.ok(diffWorkspaceSnapshots(sClean1.snapshot, sClean2.snapshot).includes('.git/HEAD'))
    }
    writeFileSync(path.join(gitDir, 'tracked.txt'), 'staged-v3\n', 'utf8')
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: gitDir, windowsHide: true })
    writeFileSync(path.join(gitDir, 'tracked.txt'), 'worktree-v4\n', 'utf8')
    const sMm1 = await captureWorkspaceSnapshotDetailed(gitDir)
    writeFileSync(path.join(gitDir, 'tracked.txt'), 'staged-v3b\n', 'utf8')
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: gitDir, windowsHide: true })
    writeFileSync(path.join(gitDir, 'tracked.txt'), 'worktree-v4\n', 'utf8')
    const sMm2 = await captureWorkspaceSnapshotDetailed(gitDir)
    assert.equal(sMm1.status, 'ok')
    assert.equal(sMm2.status, 'ok')
    if (sMm1.status === 'ok' && sMm2.status === 'ok') {
      assert.ok(diffWorkspaceSnapshots(sMm1.snapshot, sMm2.snapshot).includes('.git/INDEX'))
    }

    const r1Base: ReviewRunRecord = {
      id: 'rev-r2-drop', createdAt: 10, updatedAt: 10, workspacePath: gitDir, branch: 'main',
      scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 1, maxRounds: 2,
      status: 'completed', verdict: 'NEEDS_CHANGES', summary: 'R1', agent: 'codex',
      model: BUILTIN_ROLES['diff-review'].model, effort: 'high', findings: [], source: 'manual',
      dispatchId: 'ctx_r2',
      readonlyBaseline: sClean1.status === 'ok' ? sClean1.snapshot : undefined,
      readonlyBaselineStatus: 'ok',
      readonlyCheckStatus: 'verified',
      readonlyCheckReason: 'R1 ok'
    }
    const r2FailBaseline = buildRound2TransitionRecord(r1Base, {
      round: 2,
      roundToken: '[ORCA_PT_R2_DROP]',
      bodyText: 'rereview',
      readonlyBaselineStatus: 'unavailable',
      readonlyBaselineReason: '复审快照采集失败'
    })
    assert.equal(r2FailBaseline.readonlyBaseline, undefined)
    assert.equal(r2FailBaseline.readonlyBaselineStatus, 'unavailable')
    assert.equal(r2FailBaseline.readonlyCheckStatus, 'unavailable')
    const rehydrated = sanitizeStoredReviewRecord(r2FailBaseline).record!
    assert.equal(rehydrated.readonlyBaselineStatus, 'unavailable')
    let persistedR2: ReviewRunRecord | null = null
    const pollRes = await pollRunningReviewRun({
      reviewId: rehydrated.id,
      initial: rehydrated,
      mockMode: false,
      hasCustomCliRunner: true,
      inFlightPolls: new Set(),
      inFlightRereviews: new Set(),
      runEpochs: new Map([[rehydrated.id, 1]]),
      baselineCaptureMeta: new Map(),
      getRun: () => persistedR2 ?? rehydrated,
      takeSnapshotDetailed: captureWorkspaceSnapshotDetailed,
      upsertRun: async (rec) => { persistedR2 = rec; return true },
      runOrcaCliJson: async (args) => args[1] === 'worker-read'
        ? {
            ok: true,
            result: {
              status: { worker: 'succeeded' },
              projection: { outcome: 'succeeded' },
              transcript: {
                limited: false,
                messages: [
                  { role: 'user', blocks: [{ type: 'text', text: '[ORCA_PT_R2_DROP] rereview' }] },
                  { role: 'assistant', blocks: [{ type: 'text', text: '[ORCA_PT_R2_DROP]\nVERDICT: PASS\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"ok","findings":[]} -->' }] }
                ]
              }
            }
          }
        : { ok: true, result: { messages: [] } }
    })
    assert.equal(pollRes.run?.status, 'completed')
    assert.equal(pollRes.run?.verdict, 'PASS')
    assert.equal(pollRes.run?.readonlyCheckStatus, 'unavailable')
    assert.equal((persistedR2 as ReviewRunRecord | null)?.readonlyCheckStatus, 'unavailable')

    assert.deepEqual(parseReviewRereview({ reviewId: 'r1', extraNote: 'more', explicit: true }), { reviewId: 'r1', extraNote: 'more', explicit: true })
    const sentCliCalls: string[][] = []
    let dualDisk: ReviewRunRecord[] = [
      {
        id: 'rev-pass-dual', createdAt: 1, updatedAt: 1, workspaceId: 'repo1::' + gitDir, workspaceKind: 'worktree',
        workspacePath: gitDir, branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 2, maxRounds: 2,
        roundToken: '[ORCA_PT_R2_DONE]', status: 'completed', verdict: 'PASS', summary: 'passed',
        agent: 'codex', model: BUILTIN_ROLES['diff-review'].model, effort: 'high', findings: [], source: 'manual',
        reviewSessionId: 'ses-dual', dispatchId: 'ctx-dual-pref'
      }
    ]
    const dualMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get() { return structuredClone(dualDisk) }, async set(_k, v) { dualDisk = structuredClone(v as ReviewRunRecord[]) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + gitDir, workspaceKind: 'worktree', displayName: 'git', branch: 'main', path: gitDir }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: async (args) => {
        sentCliCalls.push(args)
        if (args[0] === 'orchestration' && args[1] === 'worker-read') {
          return { ok: true, result: { status: { worker: 'done' }, transcript: { limited: false, messages: [] } } }
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          return { ok: true, result: { dispatchId: 'ctx-dual-pref', delivery: 'follow_up', state: 'ready', messageId: 'msg-dual-1', receipt: { requestId: 'req-dual' } } }
        }
        return { ok: true, result: { messages: [] } }
      }
    })
    assert.equal((await dualMgr.rereview('rev-pass-dual', '')).ok, false)
    const expRes = await dualMgr.rereview('rev-pass-dual', 'explicit follow-up', { explicit: true })
    assert.equal(expRes.ok, true, expRes.error)
    assert.ok(sentCliCalls.some((c) => c[0] === 'orchestration' && c[1] === 'send' && c.includes('dispatch:ctx-dual-pref')))
    assert.equal(sentCliCalls.some((c) => c[0] === 'agent' && c[1] === 'send'), false)

    const copilot = { ...BUILTIN_ROLES['plan-review'], agent: 'copilot', model: '', effort: '' as const }
    const effCopilot = resolveEffectiveReviewSelection({ preset: copilot })
    assert.deepEqual({ agent: effCopilot.agent, model: effCopilot.model, effort: effCopilot.effort }, { agent: 'copilot', model: '', effort: '' })
    const recCopilot = buildInitialReviewRecord({
      runId: 'rev-cop', roundToken: '[ORCA_PT_R1_COP]', scope: 'plan', focusNote: '', targetPath: gitDir,
      branch: 'main', preset: copilot, maxRounds: 2
    })
    assert.deepEqual({ agent: recCopilot.agent, model: recCopilot.model, effort: recCopilot.effort }, { agent: 'copilot', model: '', effort: '' })
    const effSwitched = resolveEffectiveReviewSelection({ preset: BUILTIN_ROLES['plan-review'], overrideAgent: 'codex' })
    assert.deepEqual({ agent: effSwitched.agent, model: effSwitched.model, effort: effSwitched.effort }, { agent: 'codex', model: '', effort: '' })

    const tblOut = parseReviewOutput([
      '| 级别 | 标题 | 位置 |',
      '| --- | --- | --- |',
      '| P1 | 保存后丢失结果 | src/worker.ts:15 |',
      '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"无阻断","findings":[]} -->'
    ].join('\n'))
    assert.equal(tblOut.verdict, 'NEEDS_CHANGES')
    assert.equal(tblOut.findings.length, 1)
    assert.equal(tblOut.findings[0].severity, 'P1')
    assert.equal(tblOut.findings[0].file, 'src/worker.ts')
    assert.equal(tblOut.findings[0].line, 15)

    const p2Prose = ['## P2 建议', '- **微调建议** 在 `src/review-cli.ts:44` 补充说明'].join('\n')
    assert.equal(hasAuthoritativeReviewVerdict(p2Prose), true)
    const p2Out = parseReviewOutput(p2Prose)
    assert.equal(p2Out.verdict, 'PASS')
    assert.equal(p2Out.findings.length, 1)
    assert.equal(p2Out.findings[0].severity, 'P2')

    let wsOpenCalls = 0
    const liveTitle = createAgentLiveService({
      mockMode: false,
      log: () => {},
      focusSessionTabHost: async () => false,
      focusTerminalHost: async () => false,
      openWorkspaceHost: async () => { wsOpenCalls += 1; return true }
    })
    const tFoc = await liveTitle.focusAgent({ workspaceId: 'ws-title-only', title: 'Missing Title' })
    assert.equal(wsOpenCalls, 1)
    assert.equal(tFoc.ok, false)
    assert.equal(tFoc.focused, false)
    assert.equal(tFoc.closedTab, true)
    assert.equal(tFoc.workspaceOpened, true)

    // R1-07 failed openWorkspaceHost also called at most once
    let failWsCalls = 0
    const liveFail = createAgentLiveService({
      mockMode: false, log: () => {}, focusSessionTabHost: async () => false, focusTerminalHost: async () => false,
      openWorkspaceHost: async () => { failWsCalls += 1; return false }
    })
    const fRes = await liveFail.focusAgent({ workspaceId: 'ws-fail', title: 'Missing Title' })
    assert.equal(failWsCalls, 1)
    assert.equal(fRes.ok, false)
    assert.equal(fRes.closedTab, true)
  } finally {
    rmSync(gitDir, { recursive: true, force: true })
  }
})

test('R2 closure regressions: legacy baseline unavailable, empty-model effort, mixed plain P1 prose', async () => {
  // R2-01: legacy snapshot without Git fingerprints never resolves verified
  const legacySeed = {
    id: 'rev-legacy', createdAt: 1, updatedAt: 1, workspacePath: 'C:/legacy', branch: 'main',
    scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 1, maxRounds: 2, roundToken: '[ORCA_PT_R1_LEG]',
    status: 'running', verdict: 'PENDING', summary: 'running', agent: 'codex', model: BUILTIN_ROLES['diff-review'].model,
    effort: 'high', findings: [], source: 'manual', dispatchId: 'ctx_leg',
    readonlyBaseline: { capturedAt: 1, repoRoot: 'C:/legacy', entries: {} }
  }
  const reLeg = sanitizeStoredReviewRecord(legacySeed).record!
  assert.equal(reLeg.readonlyBaselineStatus, 'unavailable')
  const directRun: ReviewRunRecord = { ...reLeg, status: 'completed', verdict: 'PASS' }
  applyReadonlyViolationIfDirty(directRun, legacySeed.readonlyBaseline, {
    capturedAt: 2, repoRoot: 'C:/legacy', headRef: 'refs/heads/main', headOid: 'abc', indexTree: 'def', entries: {}
  })
  assert.equal(directRun.readonlyCheckStatus, 'unavailable')

  // R1-05: empty model forces effort='' & effortRequiresModel=true
  const emptyModelSel = resolveEffectiveReviewSelection({
    preset: { ...BUILTIN_ROLES['plan-review'], agent: 'copilot', model: '', effort: '' },
    overrideEffort: 'high', effortMode: 'explicit'
  })
  assert.equal(emptyModelSel.effortRequiresModel, true)
  assert.equal(emptyModelSel.effort, '')
  const recEmptyModel = buildInitialReviewRecord({
    runId: 'rev-no-m', roundToken: '[ORCA_PT_R1_NOM]', scope: 'plan', focusNote: '', targetPath: 'C:/ws',
    branch: 'main', preset: { ...BUILTIN_ROLES['plan-review'], agent: 'copilot', model: '', effort: '' },
    effortMode: 'explicit', effort: 'high', maxRounds: 2
  })
  assert.equal(recEmptyModel.effort, '')

  // R1-06: plain bullet under ## P1 blocks PASS while absence bullet skips & plain P2 passes
  const mixedOut = parseReviewOutput([
    '## P1',
    '- 并发保存会覆盖已写入的配置',
    '',
    '## P2 建议',
    '- **补齐提示** `src/panel.ts:42` 说明更清晰'
  ].join('\n'))
  assert.equal(mixedOut.verdict, 'NEEDS_CHANGES')
  assert.deepEqual(mixedOut.findings.map((f) => f.severity), ['P1', 'P2'])
  const plainP2Out = parseReviewOutput('## P2 建议\n- 建议补充一行注释')
  assert.equal(plainP2Out.verdict, 'PASS')
  assert.deepEqual(plainP2Out.findings.map((f) => f.severity), ['P2'])
  const absOut = parseReviewOutput('## P1\n- 无\n\n## P2 建议\n- 建议补充一行注释')
  assert.equal(absOut.verdict, 'PASS')
  assert.deepEqual(absOut.findings.map((f) => f.severity), ['P2'])
})
