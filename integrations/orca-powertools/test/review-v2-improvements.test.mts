import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DEFAULT_SETTINGS, type ReviewRunRecord } from '../src/protocol.ts'
import { createReviewActions } from '../src/review-actions.ts'
import { buildRereviewSpec, buildReviewSpec } from '../src/review-agents.ts'
import { createReviewManager } from '../src/review-manager.ts'
import { parseReviewOutput } from '../src/review-parser.ts'
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots } from '../src/review-readonly-guard.ts'

const execFileAsync = promisify(execFile)
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HELPER_PATH = path.join(PLUGIN_ROOT, 'scripts', 'agent-helper.mjs')

function initTempGitRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pt-review-guard-'))
  execFileSync('git', ['-C', dir, 'init'], { windowsHide: true })
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'tester@example.invalid'], { windowsHide: true })
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Tester'], { windowsHide: true })
  writeFileSync(path.join(dir, 'app.ts'), 'export const value = 1\n', 'utf8')
  execFileSync('git', ['-C', dir, 'add', 'app.ts'], { windowsHide: true })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { windowsHide: true })
  return dir
}

test('buildReviewSpec and buildRereviewSpec enforce impact scope, evidence gate, 6-item cap, and zero personal coupling', () => {
  const r1 = buildReviewSpec({
    scope: 'diff',
    workspacePath: '/tmp/repo-demo',
    branch: 'feat/demo',
    focusNote: '关注影响面',
    roundToken: '[ORCA_PT_R1_ABCD1234]'
  })
  const r2 = buildRereviewSpec(2, '[ORCA_PT_R2_EFGH5678]', '核对修复影响面')

  assert.equal(r1.startsWith('[[ORCA_REVIEW_READONLY [ORCA_PT_R1_ABCD1234]]]'), true)
  assert.match(r1, /沿起点向外展开影响面/)
  assert.match(r1, /证据门槛/)
  assert.match(r1, /P0\/P1 合计最多 6 项/)
  assert.match(r1, /\.orca\/review\.md/)
  assert.doesNotMatch(r1, /AGENTS\.md.*C:\//i)
  assert.equal(r1.includes('\u00b7'), false)

  assert.equal(r2.startsWith('[[ORCA_REVIEW_READONLY [ORCA_PT_R2_EFGH5678]]]'), true)
  assert.match(r2, /修复引入/)
  assert.match(r2, /不再开启第 3 轮/)
  assert.equal(r2.includes('\u00b7'), false)
})

test('parseReviewOutput preserves explicit finding IDs, extracts scope coverage, and sendToMain forwards them', async () => {
  const parsed = parseReviewOutput([
    'VERDICT: NEEDS_CHANGES',
    '<!-- ORCA_REVIEW_JSON ' + JSON.stringify({
      verdict: 'NEEDS_CHANGES',
      summary: '存在未处理调用方',
      scope: {
        startFiles: ['src/a.ts'],
        callers: ['src/caller.ts'],
        consumers: ['web/panel.tsx'],
        siblings: ['cli/cmd.ts']
      },
      findings: [
        {
          id: 'R1-01',
          severity: 'P1',
          title: '调用方漏传必填字段',
          impact: '会静默回退默认值',
          evidence: 'src/caller.ts:42',
          suggestion: '补传字段',
          file: 'src/caller.ts',
          line: 42
        }
      ]
    }) + ' -->'
  ].join('\n'))

  assert.equal(parsed.verdict, 'NEEDS_CHANGES')
  assert.equal(parsed.findings[0]?.id, 'R1-01')
  assert.deepEqual(parsed.reviewScope, {
    startFiles: ['src/a.ts'],
    callers: ['src/caller.ts'],
    consumers: ['web/panel.tsx'],
    siblings: ['cli/cmd.ts']
  })

  const sentPayloads: string[] = []
  const actions = createReviewActions({
    ensureLoaded: async () => {},
    getRuns: () => [{
      id: 'rev-stable-99',
      createdAt: 1,
      updatedAt: 2,
      workspaceId: 'repo::C:/ws-demo',
      workspaceKind: 'worktree',
      workspacePath: 'C:/ws-demo',
      branch: 'main',
      scope: 'diff',
      scopeLabel: 'Diff',
      focusNote: '',
      round: 1,
      maxRounds: 2,
      status: 'completed',
      verdict: 'NEEDS_CHANGES',
      summary: '待修',
      model: 'gpt-5.4-codex',
      effort: 'high',
      findings: parsed.findings,
      source: 'manual'
    }],
    upsertRun: async () => true,
    listLiveAgents: async () => [
      { id: 'c1', sessionId: 'chat-main', workspaceId: 'repo::C:/ws-demo', kind: 'chat', title: 'Main', agent: 'claude', state: 'done', latestStepText: '', startedAt: 1, updatedAt: 1, isWorker: false, canSendMain: true }
    ],
    getSettings: () => ({ ...DEFAULT_SETTINGS }),
    getWorkspaceContext: async () => ({ workspaceId: 'repo::C:/ws-demo', workspaceKind: 'worktree', displayName: 'demo', branch: 'main', path: 'C:/ws-demo' }),
    openFileHost: async () => true,
    runOrcaCliJson: async (args) => {
      sentPayloads.push(args.join(' '))
      return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-99' } } }
    },
    hasCustomCliRunner: true,
    mockMode: true,
    defaultMaxRounds: 2
  })

  const res = await actions.sendToMain({ reviewId: 'rev-stable-99', findingIds: ['R1-01'], sessionId: 'chat-main' })
  assert.equal(res.ok, true)
  assert.match(sentPayloads[0] || '', /审查 ID：rev-stable-99/)
  assert.match(sentPayloads[0] || '', /\[R1-01\]\[P1\]/)
  assert.match(sentPayloads[0] || '', /调用方、契约消费者与同语义兄弟入口/)
})

test('workspace readonly snapshot guard invalidates verdict on repo mutation and helper CLI detects changes', async () => {
  const repoDir = initTempGitRepo()
  try {
    const snapBefore = await captureWorkspaceSnapshot(repoDir)
    assert.ok(snapBefore)
    assert.deepEqual(diffWorkspaceSnapshots(snapBefore, (await captureWorkspaceSnapshot(repoDir))!), [])

    // Test agent-helper.mjs spec + clean snapshot compare (exit 0)
    const specRes = await execFileAsync(process.execPath, [HELPER_PATH, 'spec', '--role', 'diff-review', '--task', '只读审查', '--file', path.join(repoDir, '.git', 'roles.json'), '--token', '[TOK_1]'], { cwd: PLUGIN_ROOT, windowsHide: true })
    assert.match(specRes.stdout, /\[\[ORCA_REVIEW_READONLY \[TOK_1\]\]\]/)

    const snapFile = path.join(repoDir, '.git', 'pt-snap.json')
    await execFileAsync(process.execPath, [HELPER_PATH, 'snapshot', '--dir', repoDir, '--out', snapFile], { cwd: PLUGIN_ROOT, windowsHide: true })
    const cleanCmp = await execFileAsync(process.execPath, [HELPER_PATH, 'compare', '--dir', repoDir, '--baseline', snapFile], { cwd: PLUGIN_ROOT, windowsHide: true })
    assert.equal(JSON.parse(cleanCmp.stdout).ok, true)

    // Mutate workspace during simulated review and verify manager forces ERROR + blocks rereview
    let capturedPrompt = ''
    let mutatedDuringReview = false
    const storageMap = new Map<string, unknown>()
    const mgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) { return storageMap.get(k) ?? null },
        async set(k, v) { storageMap.set(k, v) }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({ workspaceId: `repo::${repoDir}`, workspaceKind: 'worktree', displayName: 'demo', branch: 'main', path: repoDir }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: true,
      runCliJson: async (args) => {
        if (args[0] === 'agent' && args[1] === 'list') return { ok: true, result: { agents: [] } }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
        if (args[0] === 'agent' && args[1] === 'launch') {
          const idx = args.indexOf('--prompt')
          capturedPrompt = idx >= 0 ? args[idx + 1] : ''
          return { ok: true, result: { worktreeId: `repo::${repoDir}`, outcome: { kind: 'structured', sessionId: 'ses-ro' }, prompt: { outcome: 'submitted' } } }
        }
        if (args[0] === 'agent' && args[1] === 'show') {
          if (!mutatedDuringReview) {
            mutatedDuringReview = true
            writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = 2 // tampered\n', 'utf8')
          }
          return { ok: true, result: { places: [{ state: 'done', orcaSessionId: 'ses-ro' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          const tok = /\[ORCA_PT_R1_[0-9A-F]+\]/.exec(capturedPrompt)?.[0] || ''
          return { ok: true, result: { entries: [{ kind: 'message', role: 'user', text: capturedPrompt }, { kind: 'message', role: 'assistant', text: `${tok}\nVERDICT: PASS\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"ok","findings":[]} -->` }] } }
        }
        return { ok: true, result: {} }
      }
    })

    const started = await mgr.startReview({ scope: 'diff' })
    assert.equal(started.ok, true)
    const polled = await mgr.pollReview(started.run!.id)
    assert.equal(polled.run?.status, 'failed')
    assert.equal(polled.run?.verdict, 'ERROR')
    assert.deepEqual(polled.run?.readonlyViolatedFiles, ['app.ts'])

    const rrBlocked = await mgr.rereview(started.run!.id)
    assert.equal(rrBlocked.ok, false)
    assert.match(rrBlocked.error || '', /违反只读约束/)

    // Also verify helper CLI compare returns exit code 2 when repo changed
    let exitCode = 0
    let cmpOut = ''
    try {
      await execFileAsync(process.execPath, [HELPER_PATH, 'compare', '--dir', repoDir, '--baseline', snapFile], { cwd: PLUGIN_ROOT, windowsHide: true })
    } catch (err) {
      const e = err as { code?: number; stdout?: string }
      exitCode = e.code ?? 1
      cmpOut = e.stdout || ''
    }
    assert.equal(exitCode, 2)
    assert.deepEqual(JSON.parse(cmpOut).changedFiles, ['app.ts'])
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('rereview enforces PASS closure and 2-round user-decision cap', async () => {
  const storageMap = new Map<string, unknown>([[
    'reviewsHistoryV1',
    [
      {
        id: 'rev-pass', createdAt: 1, updatedAt: 1, workspacePath: 'C:/ws', branch: 'main', scope: 'diff', scopeLabel: 'Diff',
        focusNote: '', round: 1, maxRounds: 2, status: 'completed', verdict: 'PASS', summary: 'pass', model: 'm', effort: 'high',
        reviewSessionId: 'ses-pass', findings: [{ id: 'R1-01', severity: 'P2', title: 'minor', impact: 'i', evidence: 'e', suggestion: 's' }], source: 'manual'
      },
      {
        id: 'rev-limit', createdAt: 1, updatedAt: 1, workspacePath: 'C:/ws', branch: 'main', scope: 'diff', scopeLabel: 'Diff',
        focusNote: '', round: 2, maxRounds: 2, status: 'completed', verdict: 'NEEDS_CHANGES', summary: 'still p1', model: 'm', effort: 'high',
        reviewSessionId: 'ses-limit', findings: [{ id: 'R1-01', severity: 'P1', title: 'open', impact: 'i', evidence: 'e', suggestion: 's' }], source: 'manual'
      }
    ] satisfies ReviewRunRecord[]
  ]])

  const mgr = createReviewManager({
    orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
    storage: { async get(k) { return storageMap.get(k) ?? null }, async set(k, v) { storageMap.set(k, v) } },
    getHostAgents: async () => [],
    getWorkspaceContext: async () => ({ workspaceId: 'repo::C:/ws', workspaceKind: 'worktree', displayName: 'ws', branch: 'main', path: 'C:/ws' }),
    focusTerminalHost: async () => true,
    openFileHost: async () => true,
    onRunUpdated: () => {},
    log: () => {},
    mockMode: true
  })

  const passRes = await mgr.rereview('rev-pass')
  assert.equal(passRes.ok, false)
  assert.match(passRes.error || '', /PASS/)

  const limitRes = await mgr.rereview('rev-limit')
  assert.equal(limitRes.ok, false)
  assert.match(limitRes.error || '', /交由用户裁决/)
})
