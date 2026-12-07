import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { mapWorkerStatusToUiState, readAllWorkerPages } from '../src/review-agents.ts'
import { resolveOrcaCliPath } from '../src/review-manager.ts'
import {
  extractFromAgentRead,
  extractFromWorkerReadPages,
  parseReviewOutput
} from '../src/review-parser.ts'

test('resolveOrcaCliPath selects resources/bin/orca.exe instead of desktop Orca.exe when forked by GUI', () => {
  const guiRoot = 'C:\\Users\\tester\\AppData\\Local\\Programs\\orca'
  const guiExe = path.join(guiRoot, 'Orca.exe')
  const sameDirLowerCli = path.join(guiRoot, 'orca.exe')
  const realCli = path.join(guiRoot, 'resources', 'bin', 'orca.exe')
  const existing = new Set([guiExe.toLowerCase(), sameDirLowerCli.toLowerCase(), realCli.toLowerCase()])

  const resolved = resolveOrcaCliPath({
    execPath: guiExe,
    env: {},
    platform: 'win32',
    fileExists: (p) => existing.has(p.toLowerCase())
  })
  assert.equal(resolved, realCli)
})

test('parseReviewOutput refuses to pass explicit NEEDS_CHANGES, bold/plus Markdown, or Chinese negative wording', () => {
  const res = parseReviewOutput([
    'VERDICT: NEEDS_CHANGES',
    '本次审查未通过，仍需修改关键边界。',
    '',
    '## P0（阻断）',
    '- **文件定位跨工作区越界** `src/review-manager.ts:78` 切换工作区后定位失败'
  ].join('\n'))
  assert.equal(res.verdict, 'NEEDS_CHANGES')
  assert.equal(res.findings.length, 1)
  assert.equal(res.findings[0].severity, 'P0')
  assert.equal(res.findings[0].file, 'src/review-manager.ts')
  assert.equal(res.findings[0].line, 78)

  const proseConflict = parseReviewOutput([
    'VERDICT: NEEDS_CHANGES',
    '存在严重隐患，仍需修改后再合并',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"看似通过","findings":[]} -->'
  ].join('\n'))
  assert.equal(proseConflict.verdict, 'NEEDS_CHANGES')

  const proseP1WithEmptyJson = parseReviewOutput([
    '## P1（高风险）',
    '- **越界写入** `src/worker.ts:10` 仍存在明文落盘风险',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"看似通过","findings":[]} -->'
  ].join('\n'))
  assert.equal(proseP1WithEmptyJson.verdict, 'NEEDS_CHANGES')
  assert.equal(proseP1WithEmptyJson.findings.length, 1)

  const p2AllowsPass = parseReviewOutput(
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"整体通过","findings":[{"severity":"P2","title":"小建议","impact":"可顺手收敛"}]} -->'
  )
  assert.equal(p2AllowsPass.verdict, 'PASS')
  assert.equal(p2AllowsPass.findings.length, 1)
  assert.equal(p2AllowsPass.findings[0].severity, 'P2')

  const p1BlocksPass = parseReviewOutput(
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"看似通过","findings":[{"severity":"P1","title":"状态失步","impact":"会丢记录"}]} -->'
  )
  assert.equal(p1BlocksPass.verdict, 'NEEDS_CHANGES')

  const corrupted = parseReviewOutput(
    '本轮测试通过\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[BROKEN -->'
  )
  assert.equal(corrupted.verdict, 'NEEDS_CHANGES')

  const ordinaryProse = parseReviewOutput('四条命令运行成功，单元测试全部通过，未触发异常。')
  assert.equal(ordinaryProse.verdict, 'NEEDS_CHANGES')

  const conflictVerdicts = parseReviewOutput([
    'VERDICT: PASS',
    '后续又发现问题：',
    'VERDICT: NEEDS_CHANGES'
  ].join('\n'))
  assert.equal(conflictVerdicts.verdict, 'NEEDS_CHANGES')

  // Bold VERDICT label + bold verdict value after PASS MUST fail closed
  const boldVerdictConflict = parseReviewOutput([
    'VERDICT: PASS',
    '**VERDICT:** **NEEDS_CHANGES**'
  ].join('\n'))
  assert.equal(boldVerdictConflict.verdict, 'NEEDS_CHANGES')

  // Plus-bullet P1 finding after VERDICT: PASS MUST downgrade and preserve finding
  const plusBulletFinding = parseReviewOutput([
    'VERDICT: PASS',
    '+ **P1 Broken review** in src/review-parser.ts:73 still leaks'
  ].join('\n'))
  assert.equal(plusBulletFinding.verdict, 'NEEDS_CHANGES')
  assert.equal(plusBulletFinding.findings.length, 1)
  assert.equal(plusBulletFinding.findings[0].severity, 'P1')
  assert.equal(plusBulletFinding.findings[0].file, 'src/review-parser.ts')
  assert.equal(plusBulletFinding.findings[0].line, 73)

  // Standalone finding containing word `verdict` MUST NOT be skipped
  const standaloneWithVerdictWord = parseReviewOutput([
    'P1 Wrong verdict in review.ts:7',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"ok","findings":[]} -->'
  ].join('\n'))
  assert.equal(standaloneWithVerdictWord.verdict, 'NEEDS_CHANGES')
  assert.equal(standaloneWithVerdictWord.findings.length, 1)
  assert.equal(standaloneWithVerdictWord.findings[0].severity, 'P1')
  assert.equal(standaloneWithVerdictWord.findings[0].file, 'review.ts')
  assert.equal(standaloneWithVerdictWord.findings[0].line, 7)

  const boldNumbered = parseReviewOutput([
    '1. **P1 越权风险**。位于 `src/worker.ts:12` 缺校验',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"看似通过","findings":[]} -->'
  ].join('\n'))
  assert.equal(boldNumbered.verdict, 'NEEDS_CHANGES')
  assert.equal(boldNumbered.findings.length, 1)
  assert.equal(boldNumbered.findings[0].severity, 'P1')

  const sameLocOverride = parseReviewOutput([
    '1. **P1 真实隐患**。未修复问题在 src/worker.ts:12',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"看似已修","findings":[{"severity":"P2","resolved":true,"title":"x","impact":"y","file":"src/worker.ts","line":12}]} -->'
  ].join('\n'))
  assert.equal(sameLocOverride.verdict, 'NEEDS_CHANGES')
  assert.equal(sameLocOverride.findings[0].severity, 'P1')
  assert.equal(sameLocOverride.findings[0].resolved, false)

  const findingContradiction = parseReviewOutput(
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"看似通过","findings":[{"severity":"P0","title":"越权","impact":"严重问题"}]} -->'
  )
  assert.equal(findingContradiction.verdict, 'NEEDS_CHANGES')

  const crossHeadingBackticks = [
    'Notice `unpaired1',
    '## P2（建议）',
    '- **定时器收口** `src/worker.ts`:15 可顺手检查 `pollTimer` 清理',
    'Tail `unpaired2',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"修复 `src/worker.ts` 定时器","findings":[{"severity":"P2","title":"检查 `src/proxy.ts`","impact":"可顺手收敛","file":"src/proxy.ts","line":10}]} -->'
  ].join('\n')
  assert.equal(parseReviewOutput(crossHeadingBackticks).verdict, 'PASS')
  const parsedCross = parseReviewOutput(crossHeadingBackticks)
  assert.equal(parsedCross.summary.includes('`src/worker.ts`'), true)
  assert.equal(parsedCross.findings.some((f) => f.title.includes('`src/proxy.ts`')), true)
  assert.equal(parsedCross.findings.some((f) => f.file === 'src/worker.ts' && f.line === 15), true)

  assert.equal(
    parseReviewOutput(
      '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[{"severity":"P1","title":"t","impact":"i","line":"15","resolved":true}]} -->'
    ).verdict,
    'NEEDS_CHANGES'
  )

  // Calibrated P1 #1 & P2 #1: "已通过，无需修改，仍有 1 项 P2 建议", explicitly resolved prose P1, and backticked path with spaces
  const passWithP2AndResolvedProse = parseReviewOutput([
    '已通过，无需修改，仍有 1 项 P2 建议：',
    '- [P1] 定时器漏开 `src/worker.ts`:374：已修复',
    '- [P2] 路径定位解析 `src/Foo Bar.ts`:12 建议补充空格兼容',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"已通过，仅余 P2 建议","findings":[{"severity":"P1","resolved":true,"title":"定时器","impact":"已修","file":"src/worker.ts","line":374},{"severity":"P2","title":"空格路径","impact":"定位截断","file":"src/Foo Bar.ts","line":12}]} -->'
  ].join('\n'))
  assert.equal(passWithP2AndResolvedProse.verdict, 'PASS')
  assert.equal(passWithP2AndResolvedProse.findings.find((f) => f.file === 'src/worker.ts')?.resolved, true)
  const spacePathFinding = parseReviewOutput('- [P2] 路径定位 `src/Foo Bar.ts`:12 建议支持空格').findings[0]
  assert.deepEqual([spacePathFinding?.file, spacePathFinding?.line], ['src/Foo Bar.ts', 12])

  // Calibrated Round 2 parser fixes: absence-prefixed rejection phrase, partial-fix contrast, and trailing backtick path:line
  const passWithAbsencePhrase = parseReviewOutput([
    '复审通过，未发现任何阻塞问题。',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"无阻断","findings":[]} -->'
  ].join('\n'))
  assert.equal(passWithAbsencePhrase.verdict, 'PASS')

  const partialFixStaysUnresolved = parseReviewOutput([
    '[P1] 会话保存已修复，但从命令入口启动后仍会漏开轮询',
    '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"x","findings":[]} -->'
  ].join('\n'))
  assert.equal(partialFixStaysUnresolved.verdict, 'NEEDS_CHANGES')
  assert.equal(partialFixStaysUnresolved.findings[0]?.resolved, false)

  const trailingBacktickLoc = parseReviewOutput('- [P2] 末尾引号含空格与行号 `src/Foo Bar.ts:12`').findings[0]
  assert.deepEqual([trailingBacktickLoc?.file, trailingBacktickLoc?.line], ['src/Foo Bar.ts', 12])
})

test('extractFromAgentRead and extractFromWorkerReadPages handle roundToken, scroll-out, and stale worker_done attachments', () => {
  const showDone = { ok: true, result: { places: [{ state: 'done', orcaSessionId: 'ses-1' }] } }
  const readWithToken = {
    ok: true,
    result: {
      entries: [
        { kind: 'message', role: 'assistant', text: 'round 1 report VERDICT: PASS' },
        { kind: 'message', role: 'user', text: '[ORCA_PT_R2_ABCD] rereview prompt' },
        {
          kind: 'message',
          role: 'assistant',
          text: 'VERDICT: NEEDS_CHANGES\n<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"二轮复核仍有遗漏","findings":[]} -->'
        }
      ]
    }
  }
  const ext = extractFromAgentRead(showDone, readWithToken, { roundToken: '[ORCA_PT_R2_ABCD]' })
  assert.equal(ext.done, true)
  assert.equal(ext.reportText.includes('二轮复核仍有遗漏'), true)

  const scrolledOut = extractFromAgentRead(
    showDone,
    { ok: true, result: { limited: true, entries: [{ kind: 'message', role: 'assistant', text: 'VERDICT: PASS' }] } },
    { roundToken: '[ORCA_PT_R2_MISSING]', prevAssistantHash: 'diff-hash' }
  )
  assert.equal(scrolledOut.done, true)
  assert.equal(scrolledOut.failed, true)
  assert.match(scrolledOut.error || '', /超出读取窗口/)

  const untruncatedMismatch = extractFromAgentRead(
    showDone,
    { ok: true, result: { limited: false, entries: [{ kind: 'message', role: 'assistant', text: 'unrelated old pass VERDICT: PASS' }] } },
    { roundToken: '[ORCA_PT_R2_MISSING]', prevAssistantHash: 'older-hash' }
  )
  assert.equal(untruncatedMismatch.done, true)
  assert.equal(untruncatedMismatch.failed, true)
  assert.match(untruncatedMismatch.error || '', /未找到本轮/)

  const baseHash = extractFromAgentRead(showDone, {
    ok: true,
    result: { entries: [{ kind: 'message', role: 'assistant', text: '[ORCA_PT_R2_STALE] VERDICT: PASS' }] }
  }).lastAssistantHash
  const staleHashReject = extractFromAgentRead(
    showDone,
    {
      ok: true,
      result: {
        limited: false,
        entries: [{ kind: 'message', role: 'assistant', text: '[ORCA_PT_R2_STALE] VERDICT: PASS' }]
      }
    },
    { roundToken: '[ORCA_PT_R2_STALE]', prevAssistantHash: baseHash }
  )
  assert.equal(staleHashReject.done, true)
  assert.equal(staleHashReject.failed, true)

  const workerUnattributed = extractFromWorkerReadPages(
    [
      {
        result: {
          status: { worker: 'succeeded' },
          projection: { outcome: 'succeeded' },
          transcript: {
            limited: false,
            messages: [
              { role: 'user', blocks: [{ type: 'text', text: '[ORCA_PT_R1_OLD] round 1' }] },
              { role: 'assistant', blocks: [{ type: 'text', text: 'VERDICT: PASS' }] }
            ]
          }
        }
      }
    ],
    [],
    'ctx_abc',
    { roundToken: '[ORCA_PT_R2_NEW]', minMessageCount: 1 }
  )
  assert.equal(workerUnattributed.done, true)
  assert.equal(workerUnattributed.failed, true)

  // Stale unconsumed Round 1 worker_done attachment (lacking roundToken & post-token reply) MUST NOT be adopted for Round 2
  const staleReportPath = path.join(os.tmpdir(), `orca-pt-stale-r1-${Date.now()}.md`)
  writeFileSync(staleReportPath, 'VERDICT: PASS\nRound 1 old report', 'utf8')
  try {
    const staleAttachmentBlocked = extractFromWorkerReadPages(
      [
        {
          result: {
            status: { worker: 'succeeded' },
            projection: { outcome: 'succeeded' },
            transcript: {
              limited: false,
              messages: [
                { role: 'user', timestamp: 2000, blocks: [{ type: 'text', text: '[ORCA_PT_R2_WAIT] round 2 prompt' }] }
              ]
            }
          }
        }
      ],
      [
        {
          id: 'inbox-r1-stale',
          type: 'worker_done',
          timestamp: 1000,
          payload: JSON.stringify({ dispatchId: 'ctx_abc', outcome: 'succeeded', reportPath: staleReportPath })
        }
      ],
      'ctx_abc',
      { roundToken: '[ORCA_PT_R2_WAIT]' }
    )
    assert.equal(staleAttachmentBlocked.done, true)
    assert.equal(staleAttachmentBlocked.failed, true)
    assert.equal(staleAttachmentBlocked.reportText, '')
    assert.equal(staleAttachmentBlocked.consumedInboxId, undefined)

    // Equal-timestamp PASS attachment AND timestamp-less old failure MUST be ignored; tokenized inbox body succeeds
    const eqTsRes = extractFromWorkerReadPages(
      [
        {
          result: {
            status: { worker: 'succeeded' },
            projection: { outcome: 'succeeded' },
            transcript: {
              limited: false,
              messages: [
                { role: 'user', timestamp: 2000, blocks: [{ type: 'text', text: '[ORCA_PT_R2_EQTS] r2 prompt' }] },
                { role: 'assistant', timestamp: 2100, blocks: [{ type: 'text', text: 'VERDICT: NEEDS_CHANGES' }] }
              ]
            }
          }
        }
      ],
      [
        {
          id: 'inbox-r1-fail-nots',
          type: 'worker_done',
          payload: JSON.stringify({ dispatchId: 'ctx_abc', outcome: 'failed' })
        },
        {
          id: 'inbox-r1-eqts',
          type: 'worker_done',
          timestamp: 2000,
          payload: JSON.stringify({ dispatchId: 'ctx_abc', outcome: 'succeeded', reportPath: staleReportPath })
        }
      ],
      'ctx_abc',
      { roundToken: '[ORCA_PT_R2_EQTS]' }
    )
    assert.equal(eqTsRes.failed, false)
    assert.equal(eqTsRes.reportText.includes('NEEDS_CHANGES'), true)

    const bodyTokenRes = extractFromWorkerReadPages(
      [{ result: { status: { worker: 'succeeded' }, projection: { outcome: 'succeeded' }, transcript: { limited: true, messages: [] } } }],
      [
        {
          id: 'inbox-body-tok',
          type: 'worker_done',
          body: '[ORCA_PT_R2_BODY]\nVERDICT: PASS',
          payload: JSON.stringify({ dispatchId: 'ctx_abc', outcome: 'succeeded', reportPath: staleReportPath })
        }
      ],
      'ctx_abc',
      { roundToken: '[ORCA_PT_R2_BODY]' }
    )
    assert.equal(bodyTokenRes.failed, false)
    assert.equal(bodyTokenRes.reportPath, undefined)
    assert.equal(bodyTokenRes.reportText.includes('VERDICT: PASS'), true)
  } finally {
    rmSync(staleReportPath, { force: true })
  }

  const workerNoReport = extractFromWorkerReadPages(
    [{ result: { status: { worker: 'succeeded' }, transcript: { limited: false, messages: [] } } }],
    [],
    'ctx_empty',
    {}
  )
  assert.equal(workerNoReport.done, true)
  assert.equal(workerNoReport.failed, true)

  const page1 = {
    result: {
      transcript: {
        limited: true,
        nextCursor: 'cursor-2',
        messages: [
          { role: 'user', blocks: [{ type: 'text', text: '[ORCA_PT_R1_0001] old' }] },
          { role: 'assistant', blocks: [{ type: 'text', text: 'round 1 VERDICT: NEEDS_CHANGES' }] }
        ]
      }
    }
  }
  const page2 = {
    result: {
      status: { worker: 'succeeded' },
      projection: { outcome: 'succeeded', stage: { dispatch: 'completed' } },
      transcript: {
        limited: false,
        messages: [
          { role: 'user', blocks: [{ type: 'text', text: '[ORCA_PT_R2_9999] rereview' }] },
          {
            role: 'assistant',
            blocks: [{ type: 'text', text: '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"分页复核全绿","findings":[]} -->' }]
          }
        ]
      }
    }
  }
  const workerExt = extractFromWorkerReadPages(
    [page1, page2],
    [
      { id: 'inbox-r1', type: 'worker_done', payload: JSON.stringify({ dispatchId: 'ctx_abc', outcome: 'failed' }) },
      { id: 'inbox-r2', type: 'worker_done', payload: JSON.stringify({ dispatchId: 'ctx_abc', outcome: 'succeeded' }) }
    ],
    'ctx_abc',
    { roundToken: '[ORCA_PT_R2_9999]', seenInboxIds: ['inbox-r1'] }
  )
  assert.equal(workerExt.done, true)
  assert.equal(workerExt.failed, false)
  assert.equal(workerExt.consumedInboxId, 'inbox-r2')
  assert.equal(workerExt.reportText.includes('分页复核全绿'), true)
})

test('readAllWorkerPages follows cursor beyond 10 pages without truncating final page', async () => {
  const paged = await readAllWorkerPages(async (args) => {
    const cIdx = args.indexOf('--cursor')
    const cur = cIdx >= 0 ? Number(args[cIdx + 1].replace('c', '')) : 1
    const hasMore = cur < 12
    return {
      ok: true,
      result: {
        status: { worker: hasMore ? 'working' : 'succeeded' },
        transcript: {
          limited: hasMore,
          nextCursor: hasMore ? `c${cur + 1}` : undefined,
          messages: [{ role: 'assistant', blocks: [{ type: 'text', text: cur === 12 ? 'PAGE_12_FINAL' : `page ${cur}` }] }]
        }
      }
    }
  }, 'ctx_long_12')
  assert.equal(paged.cursorError, undefined)
  assert.equal(paged.pages.length, 12)
  assert.equal(paged.totalMessages, 12)
})

test('mapWorkerStatusToUiState maps live ready + in_progress to working', () => {
  assert.equal(
    mapWorkerStatusToUiState({ state: 'ready', liveness: 'live', projection: { outcome: 'in_progress' } }),
    'working'
  )
  assert.equal(mapWorkerStatusToUiState({ state: 'waiting', liveness: 'live' }), 'waiting')
  assert.equal(mapWorkerStatusToUiState({ state: 'stopped', liveness: 'stopped' }), 'done')
})
