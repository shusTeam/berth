import { BUILTIN_ROLES } from '../src/agent-roles.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractDebugPortFromArgs, inspectDebugPortArgs } from '../src/launcher-helper.ts'
import { DEFAULT_SETTINGS, type ReviewRunRecord } from '../src/protocol.ts'
import { redactProxyUrl } from '../src/proxy.ts'
import { buildRereviewSpec, buildReviewSpec, readAllWorkerPages } from '../src/review-agents.ts'
import { createReviewManager } from '../src/review-manager.ts'
import { extractFromAgentRead, extractFromWorkerReadPages, hasAuthoritativeReviewVerdict, parseReviewOutput } from '../src/review-parser.ts'
import { createTranslator, maskProtectedSegments } from '../src/translator.ts'

test('round 10 regressions: worker-read faults, truncated agent placeholders, strict verdicts, checkpoint guard, translator & proxy', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r10-'))
  try {
    const tok = '[ORCA_PT_R2_R10REG]'
    const stalePath = path.join(wsDir, 'stale.md')
    writeFileSync(stalePath, `${tok}\nVERDICT: PASS\n`, 'utf8')

    const makeSeed = (id: string, extra: Partial<ReviewRunRecord> = {}): ReviewRunRecord => ({
      id,
      createdAt: 1,
      updatedAt: 1,
      workspaceId: 'repo1::' + wsDir,
      workspaceKind: 'worktree',
      workspacePath: wsDir,
      branch: 'main',
      scope: 'diff',
      scopeLabel: 'Diff',
      focusNote: '',
      round: 2,
      maxRounds: 2,
      roundToken: tok,
      status: 'running',
      verdict: 'PENDING',
      summary: 'running',
      model: BUILTIN_ROLES['diff-review'].model,
      effort: 'high',
      findings: [],
      source: 'manual',
      dispatchId: 'd-r10',
      ...extra
    })

    const mkMgr = (seed: ReviewRunRecord, runCliJson: (args: string[]) => Promise<Record<string, unknown>>) => {
      const store = new Map<string, unknown>([['reviewsHistoryV1', [structuredClone(seed)]]])
      const mgr = createReviewManager({
        orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
        storage: {
          async get(k) {
            return structuredClone(store.get(k) ?? null)
          },
          async set(k, v) {
            store.set(k, structuredClone(v))
          }
        },
        getHostAgents: async () => [],
        getWorkspaceContext: async () => ({
          workspaceId: 'repo1::' + wsDir,
          workspaceKind: 'worktree',
          displayName: 'r10',
          branch: 'main',
          path: wsDir
        }),
        focusTerminalHost: async () => true,
        openFileHost: async () => true,
        onRunUpdated: () => {},
        log: () => {},
        mockMode: false,
        runCliJson
      })
      return { mgr, store }
    }

    // 1. worker-read throws -> inbox still checked: none settles failed/ERROR & clears stale path; report/failure wins
    const throwNone = mkMgr(makeSeed('r10-throw-none', { rawReportPath: stalePath, seenInboxIds: ['seen-1'] }), async (args) => {
      if (args[1] === 'worker-read') throw new Error('worker read offline')
      return {
        ok: true,
        result: {
          messages: [
            { id: 'seen-1', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r10', outcome: 'succeeded' } },
            { id: 'other-d', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'foreign', outcome: 'succeeded' } }
          ]
        }
      }
    })
    const throwNoneRes = await throwNone.mgr.pollReview('r10-throw-none')
    assert.deepEqual(
      [throwNoneRes.ok, throwNoneRes.run?.status, throwNoneRes.run?.verdict, throwNoneRes.run?.rawReportPath],
      [false, 'failed', 'ERROR', undefined]
    )
    const persistedNone = (throwNone.store.get('reviewsHistoryV1') as ReviewRunRecord[])[0]
    assert.equal(persistedNone.status, 'failed')
    assert.equal(persistedNone.rawReportPath, undefined)

    const throwReport = mkMgr(makeSeed('r10-throw-win', { rawReportPath: stalePath }), async (args) => {
      if (args[1] === 'worker-read') throw new Error('worker read offline')
      return {
        ok: true,
        result: {
          messages: [{ id: 'inbox-win', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r10', outcome: 'succeeded' } }]
        }
      }
    })
    const throwWinRes = await throwReport.mgr.pollReview('r10-throw-win')
    assert.deepEqual([throwWinRes.ok, throwWinRes.run?.status, throwWinRes.run?.verdict, throwWinRes.run?.seenInboxIds], [true, 'completed', 'PASS', ['inbox-win']])

    // 2. Authoritative inbox PASS wins over conflicting worker: failed projection
    const conflictMgr = mkMgr(makeSeed('r10-conflict'), async (args) =>
      args[1] === 'worker-read'
        ? { ok: true, result: { status: { worker: 'failed' }, transcript: { limited: true, messages: [] } } }
        : { ok: true, result: { messages: [{ id: 'final-ok', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r10', outcome: 'succeeded' } }] } }
    )
    const conflictRes = await conflictMgr.mgr.pollReview('r10-conflict')
    assert.deepEqual([conflictRes.run?.status, conflictRes.run?.verdict, conflictRes.run?.seenInboxIds], ['completed', 'PASS', ['final-ok']])

    // 3. Truncated direct agent read ignores VERDICT: pending and preserves earlier valid PASS
    const directScroll = mkMgr(makeSeed('r10-dir-scroll', { dispatchId: undefined, reviewSessionId: 'ses-r10' }), async (args) =>
      args[1] === 'show'
        ? { ok: true, result: { places: [{ state: 'working' }] } }
        : { ok: true, result: { limited: true, entries: [{ kind: 'message', role: 'assistant', text: `${tok}\nVERDICT: pending` }] } }
    )
    const dirScrollRes = await directScroll.mgr.pollReview('r10-dir-scroll')
    assert.deepEqual([dirScrollRes.run?.status, dirScrollRes.run?.verdict], ['running', 'PENDING'])

    const preserved = extractFromAgentRead(
      { ok: true, result: { places: [{ state: 'working' }] } },
      {
        ok: true,
        result: {
          limited: true,
          entries: [
            { kind: 'message', role: 'assistant', text: `${tok}\nVERDICT: PASS` },
            { kind: 'message', role: 'assistant', text: `${tok}\nVERDICT: pending` }
          ]
        }
      },
      { roundToken: tok }
    )
    assert.deepEqual([preserved.done, preserved.reportText], [false, `${tok}\nVERDICT: PASS`])

    // 4. Conditional prose, empty [P1], and non-string title: {} are rejected
    assert.equal(hasAuthoritativeReviewVerdict('If all checks pass, use VERDICT: PASS'), false)
    assert.equal(hasAuthoritativeReviewVerdict('## P1\n- [P1]'), false)
    assert.equal(hasAuthoritativeReviewVerdict('<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[{"severity":"P1","title":{},"resolved":true}]} -->'), false)
    assert.equal(parseReviewOutput('Still reviewing. If all checks pass, use VERDICT: PASS').verdict, 'NEEDS_CHANGES')

    // 5. Multiple ORCA_REVIEW_JSON blocks or trailing unclosed marker fail closed
    const multiBlock =
      '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"first","findings":[]} -->\n' +
      '<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"second","findings":[{"severity":"P1","title":"Open bug","impact":"Repro"}]} -->'
    const trailingUnclosed = '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"first","findings":[]} -->\n<!-- ORCA_REVIEW_JSON {broken'
    assert.equal(parseReviewOutput(multiBlock).verdict, 'NEEDS_CHANGES')
    assert.equal(parseReviewOutput(trailingUnclosed).verdict, 'NEEDS_CHANGES')
    assert.equal(hasAuthoritativeReviewVerdict(trailingUnclosed), false)

    // 6. Persisted dispatch checkpoint missing requestId blocks unsafe resend
    let dispatchSends = 0
    const unsafeCp = mkMgr(
      makeSeed('r10-dispatch-nocred', {
        round: 1,
        roundToken: undefined,
        status: 'completed',
        verdict: 'PASS',
        pendingRereview: { round: 2, roundToken: tok, bodyText: `${tok} body`, hadUnknownAttempt: true }
      }),
      async (args) => {
        if (args[1] === 'send') {
          dispatchSends += 1
          return { ok: true, result: { messageId: 'unexpected' } }
        }
        return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }
      }
    )
    const unsafeRes = await unsafeCp.mgr.rereview('r10-dispatch-nocred')
    assert.deepEqual([unsafeRes.ok, dispatchSends], [false, 0])

    // 7 & 8. Dual-engine translator protects adjacent path + inline code & repeated leading slashes
    for (const engine of ['google', 'edge'] as const) {
      const sentWire: string[] = []
      const tr = createTranslator({
        getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true, translateEngine: engine }),
        requestText: async (req) => {
          const q = engine === 'google' ? new URLSearchParams(String(req.body || '')).get('q') || '' : String(JSON.parse(String(req.body || '[]'))[0] || '')
          sentWire.push(q.replace(/\[\[PTK[A-F0-9]+_(\d+)\]\]/g, '[SEG_$1]'))
          const out = q.replace('Open', 'Inspect')
          return { status: 200, headers: {}, body: JSON.stringify(engine === 'google' ? [[[out]]] : [{ translations: [{ text: out }] }]) }
        }
      })
      const backtickAndCode = 'Open "/Team`Draft`Plan" and check /a. Then use `call`. 0'
      const multiLeading = 'Open "///Team\nPrivate Folder" and check /a.'
      const r1 = await tr.translateText({ text: backtickAndCode, forceFresh: true, ephemeral: true })
      const r2 = await tr.translateText({ text: multiLeading, forceFresh: true, ephemeral: true })
      assert.deepEqual([r1.ok, r1.translatedText, r2.ok, r2.translatedText], [true, backtickAndCode.replace('Open', 'Inspect'), true, multiLeading.replace('Open', 'Inspect')])
      assert.deepEqual(sentWire, ['Open [SEG_0] and check [SEG_1]. Then use [SEG_2]. 0', 'Open [SEG_0] and check [SEG_1].'])
    }
    for (const emptyPath of ['"/"', '"//"', '"/\n  "', '"///\n  "']) {
      assert.equal(maskProtectedSegments(`Keep ${emptyPath} here.`).tokens.length, 0)
    }

    // 9. Malformed proxy auth username before :/ or :? never leaks as hostname
    for (const malformed of [
      'fixture-account:/fixture-value@proxy.test:7890',
      'fixture-account:?fixture-value@proxy.test:7890',
      'http://fixture-account:/fixture-value@proxy.test:7890'
    ]) {
      assert.equal(redactProxyUrl(malformed), 'http://proxy.test:7890')
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('round 11 regressions: malformed inbox, empty error, storage retry, fenced guides, missing outcome, slash paths, ordered lists, trimmed ID, IPv6 port', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r11-'))
  try {
    const tok = '[ORCA_PT_R2_R11REG]'
    const stalePath = path.join(wsDir, 'stale.md')
    writeFileSync(stalePath, `${tok}\nVERDICT: PASS\n`, 'utf8')
    const baseSeed = (id: string, extra: Partial<ReviewRunRecord> = {}): ReviewRunRecord => ({
      id, createdAt: 1, updatedAt: 1, workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', workspacePath: wsDir,
      branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 2, maxRounds: 2, roundToken: tok,
      status: 'running', verdict: 'PENDING', summary: 'running', model: BUILTIN_ROLES['diff-review'].model, effort: 'high',
      findings: [], source: 'manual', dispatchId: 'd-r11', ...extra
    })
    const mkMgr = (seed: ReviewRunRecord, cli: (args: string[]) => Promise<Record<string, unknown>>, onSet?: (v: unknown) => Promise<void>) => {
      const store = new Map<string, unknown>([['reviewsHistoryV1', [structuredClone(seed)]]])
      const mgr = createReviewManager({
        orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
        storage: {
          async get(k) { return structuredClone(store.get(k) ?? null) },
          async set(k, v) { await onSet?.(v); store.set(k, structuredClone(v)) }
        },
        getHostAgents: async () => [],
        getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r11', branch: 'main', path: wsDir }),
        focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false, runCliJson: cli
      })
      return { mgr, store }
    }

    // 1. Null/malformed inbox entries skip gracefully without blocking settlement or masking valid mail
    const nullOnly = mkMgr(baseSeed('r11-null', { rawReportPath: stalePath }), async (a) => {
      if (a[1] === 'worker-read') throw new Error('offline')
      return { ok: true, result: { messages: [null] } }
    })
    const nullRes = await nullOnly.mgr.pollReview('r11-null')
    assert.deepEqual([nullRes.ok, nullRes.run?.status, nullRes.run?.verdict, nullRes.run?.rawReportPath], [false, 'failed', 'ERROR', undefined])

    const validBeforeNull = mkMgr(baseSeed('r11-null-good'), async (a) => {
      if (a[1] === 'worker-read') throw new Error('offline')
      return { ok: true, result: { messages: [{ id: 'ok-1', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r11', outcome: 'succeeded' } }, null] } }
    })
    const validRes = await validBeforeNull.mgr.pollReview('r11-null-good')
    assert.deepEqual([validRes.ok, validRes.run?.status, validRes.run?.verdict], [true, 'completed', 'PASS'])

    // 2. Empty new Error() on worker-read settles failed/ERROR
    const emptyErr = mkMgr(baseSeed('r11-empty-err'), async (a) => {
      if (a[1] === 'worker-read') throw new Error()
      return { ok: true, result: { messages: [] } }
    })
    const emptyRes = await emptyErr.mgr.pollReview('r11-empty-err')
    assert.deepEqual([emptyRes.ok, emptyRes.run?.status, emptyRes.run?.verdict], [false, 'failed', 'ERROR'])

    // 3. Transient storage.set failure during failed poll retries persistence once storage recovers
    let diskOffline = true
    const retryPersist = mkMgr(baseSeed('r11-retry', { rawReportPath: stalePath }), async (a) => {
      if (a[1] === 'worker-read') throw new Error('read outage')
      return { ok: true, result: { messages: [] } }
    }, async () => { if (diskOffline) throw new Error('disk down') })
    const pFail = await retryPersist.mgr.pollReview('r11-retry')
    assert.deepEqual([pFail.ok, pFail.run?.status, (retryPersist.store.get('reviewsHistoryV1') as ReviewRunRecord[])[0].status], [false, 'failed', 'running'])
    diskOffline = false
    const pRecover = await retryPersist.mgr.pollReview('r11-retry')
    const saved = (retryPersist.store.get('reviewsHistoryV1') as ReviewRunRecord[])[0]
    assert.deepEqual([pRecover.run?.status, saved.status, saved.rawReportPath], ['failed', 'failed', undefined])

    // 4 & 5 & 7. Markdown fenced code guides rejected, missing outcome rejected, ordered-list verdicts accepted
    const guide = `${tok}\nStill reviewing. Output format:\n\`\`\`text\nVERDICT: PASS\n\`\`\``
    assert.equal(hasAuthoritativeReviewVerdict(guide), false)
    assert.equal(parseReviewOutput(guide).verdict, 'NEEDS_CHANGES')
    assert.equal(extractFromAgentRead({ ok: true, result: { places: [{ state: 'working' }] } }, { ok: true, result: { limited: true, entries: [{ kind: 'message', role: 'assistant', text: guide }] } }, { roundToken: tok }).reportText, '')
    assert.equal(extractFromWorkerReadPages([{ result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }], [{ id: 'g', type: 'worker_done', body: guide, payload: { dispatchId: 'd-r11', outcome: 'succeeded' } }], 'd-r11', { roundToken: tok }).done, false)
    const noOutcome = extractFromWorkerReadPages([{ result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }], [{ id: 'm', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r11' } }], 'd-r11', { roundToken: tok })
    assert.deepEqual([noOutcome.done, noOutcome.fromAuthoritativeInbox], [false, false])
    for (const ordered of ['1. VERDICT: PASS', '2) VERDICT: PASS']) {
      assert.deepEqual([hasAuthoritativeReviewVerdict(ordered), parseReviewOutput(ordered).verdict], [true, 'PASS'])
    }

    // 6. Unquoted POSIX path with internal double slashes masks cleanly in both engines
    for (const engine of ['google', 'edge'] as const) {
      let sent = ''
      const tr = createTranslator({
        getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true, translateEngine: engine }),
        requestText: async (req) => {
          const q = engine === 'google' ? new URLSearchParams(String(req.body || '')).get('q') || '' : String(JSON.parse(String(req.body || '[]'))[0] || '')
          sent = q.replace(/\[\[PTK[A-F0-9]+_(\d+)\]\]/g, '[SEG_$1]')
          return { status: 200, headers: {}, body: JSON.stringify(engine === 'google' ? [[[q]]] : [{ translations: [{ text: q }] }]) }
        }
      })
      const text = 'Inspect ///Example//Fixture/report.txt before translating.'
      const res = await tr.translateText({ text, forceFresh: true, ephemeral: true })
      assert.deepEqual([res.ok, sent, res.translatedText], [true, 'Inspect [SEG_0] before translating.', text])
    }

    // 8. Whitespace-padded requestId sends trimmed value to --retry-request
    let retryArg = ''
    const padded = mkMgr(baseSeed('r11-pad', {
      round: 1, roundToken: undefined, status: 'completed', verdict: 'NEEDS_CHANGES', dispatchId: undefined, reviewSessionId: 'ses-11',
      pendingRereview: { round: 2, roundToken: tok, bodyText: `${tok} body`, hadUnknownAttempt: true, requestId: '  req-trim-11  ' }
    }), async (a) => {
      if (a[1] === 'send') {
        retryArg = a[a.indexOf('--retry-request') + 1]
        return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-trim-11' } } }
      }
      return { ok: true, result: { entries: [] } }
    })
    assert.equal((await padded.mgr.rereview('r11-pad')).ok, true)
    assert.equal(retryArg, 'req-trim-11')

    // 9. Bracketed IPv6 empty port rejected while valid IPv6 ports remain accepted
    assert.equal(redactProxyUrl('http://[2001:db8::1]:'), '')
    assert.equal(redactProxyUrl('http://[2001:db8::1]:8080'), 'http://[2001:db8::1]:8080')
    assert.equal(redactProxyUrl('http://[2001:db8::1]'), 'http://[2001:db8::1]')
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('round 12 regressions: primitive object guards, baseline alignment, revision watermark, CommonMark fences & launcher sentinel', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r12-'))
  try {
    const tok = '[ORCA_PT_R2_R12REG]'
    const mdPath = path.join(wsDir, 'stale.md')
    writeFileSync(mdPath, `${tok}\nVERDICT: PASS\n`, 'utf8')
    const baseSeed = (id: string, extra: Partial<ReviewRunRecord> = {}): ReviewRunRecord => ({
      id, createdAt: 1, updatedAt: 1, workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', workspacePath: wsDir,
      branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 2, maxRounds: 2, roundToken: tok,
      status: 'running', verdict: 'PENDING', summary: 'running', model: BUILTIN_ROLES['diff-review'].model, effort: 'high',
      findings: [], source: 'manual', dispatchId: 'd-r12', ...extra
    })
    let diskWrites = 0
    const mkSys = (rows: ReviewRunRecord[], cli: (args: string[]) => Promise<Record<string, unknown>>, onSet?: (v: unknown, n: number) => Promise<void>) => {
      let diskRows = structuredClone(rows)
      const mgr = createReviewManager({
        orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
        storage: {
          async get() { return structuredClone(diskRows) },
          async set(_k, v) { diskWrites += 1; await onSet?.(v, diskWrites); diskRows = structuredClone(v as ReviewRunRecord[]) }
        },
        getHostAgents: async () => [],
        getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r12', branch: 'main', path: wsDir }),
        focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false, runCliJson: cli
      })
      return { mgr, readDisk: () => structuredClone(diskRows) }
    }

    // 1. Object field with toString: null is skipped safely without blocking earlier valid receipt
    const badObjMail = mkSys([baseSeed('r12-bad-obj', { rawReportPath: mdPath })], async (a) =>
      a[1] === 'worker-read'
        ? Promise.reject(new Error('offline'))
        : {
            ok: true,
            result: {
              messages: [
                { id: 'ok-12', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r12', outcome: 'succeeded' } },
                { id: Object.assign({ toString: null }), type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r12', outcome: 'succeeded' } }
              ]
            }
          }
    )
    const rObj = await badObjMail.mgr.pollReview('r12-bad-obj')
    assert.deepEqual([rObj.ok, rObj.run?.status, rObj.run?.verdict, rObj.run?.rawReportPath], [true, 'completed', 'PASS', undefined])

    // 2. readAllWorkerPages & extractFromWorkerReadPages count only plain record messages for baseline alignment
    const oldMsgs = [{ role: 'assistant', blocks: [{ type: 'text', text: 'old' }] }, null, false]
    const basePaged = await readAllWorkerPages(async () => ({ ok: true, result: { status: { worker: 'succeeded' }, transcript: { limited: false, messages: oldMsgs } } }), 'd-r12')
    const ext = extractFromWorkerReadPages(
      [{ result: { status: { worker: 'succeeded' }, transcript: { limited: false, messages: [...oldMsgs, { role: 'user', blocks: [{ type: 'text', text: tok }] }, { role: 'assistant', blocks: [{ type: 'text', text: `${tok}\nVERDICT: PASS` }] }] } } }],
      [], 'd-r12', { roundToken: tok, minMessageCount: basePaged.totalMessages }
    )
    assert.deepEqual([basePaged.totalMessages, ext.done, ext.failed, ext.reportText], [1, true, false, `${tok}\nVERDICT: PASS`])

    // 3. Out-of-order concurrent snapshot overwrite + failed corrective write flushes on subsequent poll
    diskWrites = 0
    let enterFirst!: () => void
    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((res) => { enterFirst = res })
    const firstHold = new Promise<void>((res) => { releaseFirst = res })
    const concurrent = mkSys([baseSeed('r12-slow'), baseSeed('r12-fast', { rawReportPath: mdPath })], async (a) => {
      if (a[1] === 'worker-read') throw new Error('offline')
      return { ok: true, result: { messages: [] } }
    }, async (_v, n) => {
      if (n === 1) { enterFirst(); await firstHold }
      if (n === 3) throw new Error('corrective down')
    })
    const pSlow = concurrent.mgr.pollReview('r12-slow')
    await firstEntered
    await concurrent.mgr.pollReview('r12-fast')
    releaseFirst()
    await pSlow
    assert.equal(diskWrites, 3)
    await concurrent.mgr.pollRunningRuns()
    assert.deepEqual([concurrent.readDisk()[1].status, concurrent.readDisk()[1].rawReportPath, diskWrites], ['failed', undefined, 4])

    // 4, 5 & 6. Inline structured code, json fence examples, blockquote/list tildes, and longer closing fences
    const inlineStruct = '`' + '<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[]} -->' + '`'
    assert.deepEqual([hasAuthoritativeReviewVerdict(inlineStruct), parseReviewOutput(inlineStruct).verdict], [false, 'NEEDS_CHANGES'])
    const jsonExample = `${tok}\nExample:\n\`\`\`json\n{"verdict":"PASS","findings":[]}\n\`\`\``
    assert.deepEqual([hasAuthoritativeReviewVerdict(jsonExample), parseReviewOutput(jsonExample).verdict], [false, 'NEEDS_CHANGES'])
    for (const containerFence of ['> ~~~\n> VERDICT: PASS\n> ~~~', '- ~~~\n  VERDICT: PASS\n  ~~~']) {
      assert.deepEqual([hasAuthoritativeReviewVerdict(containerFence), parseReviewOutput(containerFence).verdict], [false, 'NEEDS_CHANGES'])
    }
    const longCloseWithPass = '```\nexample\n````\nVERDICT: PASS'
    assert.deepEqual([hasAuthoritativeReviewVerdict(longCloseWithPass), parseReviewOutput(longCloseWithPass).verdict], [true, 'PASS'])

    // 7. Launcher separates dynamic sentinel 0 from validPort (1..65535)
    for (const sentinel of ['--remote-debugging-port=0', '--remote-debugging-port 0']) {
      const inspected = inspectDebugPortArgs(sentinel)
      assert.deepEqual([inspected.validPort, inspected.hasDynamicPort, inspected.hasInvalidOrConflict], [undefined, true, false])
      assert.equal(extractDebugPortFromArgs(sentinel), 0)
    }
    assert.equal(inspectDebugPortArgs('--remote-debugging-port=9222').validPort, 9222)
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('round 13 regressions & calibrated review convergence: dirty persist, session retention, backtick safety, non-Error throw, top-level page', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r13-'))
  try {
    const tok = '[ORCA_PT_R1_CONVERGE]'
    const runSeed = (id: string, extra: Partial<ReviewRunRecord> = {}): ReviewRunRecord => ({
      id, createdAt: 1, updatedAt: 1, workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', workspacePath: wsDir,
      branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 1, maxRounds: 2, roundToken: tok,
      status: 'running', verdict: 'PENDING', summary: 'running', model: BUILTIN_ROLES['diff-review'].model, effort: 'high',
      findings: [], source: 'manual', ...extra
    })

    let disk: ReviewRunRecord[] = []
    let failWrites = false
    let writeCount = 0
    const mkSys = (seed: ReviewRunRecord[], cli: (a: string[]) => Promise<Record<string, unknown>>) => {
      disk = structuredClone(seed)
      writeCount = 0
      failWrites = false
      return createReviewManager({
        orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
        storage: {
          async get() { return structuredClone(disk) },
          async set(_k, v) {
            writeCount += 1
            if (failWrites) throw Object.assign({ toString: null })
            disk = structuredClone(v as ReviewRunRecord[])
          }
        },
        getHostAgents: async () => [],
        getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r13', branch: 'main', path: wsDir }),
        focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false, runCliJson: cli
      })
    }

    // 1. startReview session receipt persistence failure sets pendingPersist and flushes on next pollRunningRuns
    let phaseWrites = 0
    const startMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get() { return structuredClone(disk) },
        async set(_k, v) {
          phaseWrites += 1
          if (phaseWrites === 2) throw new Error('second set down')
          disk = structuredClone(v as ReviewRunRecord[])
        }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r13', branch: 'main', path: wsDir }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
      runCliJson: async (a) => {
        if (a[0] === 'agent' && a[1] === 'launch') {
          return { ok: true, result: { outcome: { kind: 'structured', sessionId: 'ses-r13-retain' }, prompt: { outcome: 'submitted' }, worktreeId: 'repo1::' + wsDir } }
        }
        if (a[0] === 'agent' && a[1] === 'show') return { ok: true, result: { places: [{ state: 'working', orcaSessionId: 'ses-r13-retain' }] } }
        return { ok: true, result: {} }
      }
    })
    const sr = await startMgr.startReview({ scope: 'diff' })
    assert.deepEqual([sr.ok, sr.run?.reviewSessionId, startMgr.hasPendingPersist()], [false, 'ses-r13-retain', true])
    await startMgr.pollRunningRuns()
    assert.deepEqual([startMgr.hasPendingPersist(), disk[0]?.reviewSessionId], [false, 'ses-r13-retain'])

    // 2. Last review completes while storage.set fails -> hasPendingPersist stays true until pollRunningRuns flushes
    const finalDirty = mkSys([runSeed('r13-dirty', { dispatchId: 'd-13' })], async (a) =>
      a[1] === 'worker-read'
        ? Promise.reject(Object.assign({ toString: null }))
        : { ok: true, result: { messages: [{ id: 'm13', type: 'worker_done', body: `${tok}\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"通过","findings":[]} -->`, payload: { dispatchId: 'd-13', outcome: 'succeeded' } }] } }
    )
    failWrites = true
    const pDone = await finalDirty.pollReview('r13-dirty')
    assert.deepEqual([pDone.ok, pDone.run?.status, pDone.run?.verdict, finalDirty.hasRunningReviews(), finalDirty.hasPendingPersist(), disk[0].status], [true, 'completed', 'PASS', false, true, 'running'])
    failWrites = false
    await finalDirty.pollRunningRuns()
    assert.deepEqual([finalDirty.hasPendingPersist(), disk[0].status, disk[0].verdict, writeCount], [false, 'completed', 'PASS', 2])

    // 3. Top-level transcript envelope aligned + strict line & multi-block verdict authority checks
    const topPaged = await readAllWorkerPages(async (a) =>
      a.includes('--cursor')
        ? { transcript: { limited: false, messages: [{ role: 'assistant', blocks: [{ type: 'text', text: `${tok}\nVERDICT: PASS` }] }] } }
        : { transcript: { limited: true, nextCursor: 'c2', messages: [{ role: 'user', blocks: [{ type: 'text', text: tok }] }] } }, 'd-top'
    )
    assert.equal(topPaged.totalMessages, 2)
    assert.equal(topPaged.cursorError, undefined)
    assert.equal(hasAuthoritativeReviewVerdict('<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[{"severity":"P1","title":"x","impact":"y","line":"1","resolved":true}]} -->'), false)
    assert.equal(hasAuthoritativeReviewVerdict('<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[]} -->\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS","findings":[]} -->'), false)

    // 4. Built-in prompts include reachability gate, P2 non-blocking PASS, Round 2 scope lock, and zero middle dot
    const r1Spec = buildReviewSpec({ scope: 'diff', workspacePath: wsDir, branch: 'main', focusNote: '', roundToken: tok })
    const r2Spec = buildRereviewSpec(2, tok, '')
    for (const s of [r1Spec, r2Spec]) assert.equal(s.includes('\u00b7'), false)
    assert.match(r1Spec, /P0=0 且 P1=0.*verdict 必须输出 PASS/)
    assert.match(r1Spec, /真实外部入口/)
    assert.match(r2Spec, /严禁对未改动代码扩面/)

    // 5. Accepted Round 2 with transient persistence failure keeps round=2/running & recovers via pollRunningRuns without clicking rereview again
    let r2SendCount = 0
    const r2Mgr = mkSys(
      [runSeed('r13-r2-flush', { status: 'completed', verdict: 'NEEDS_CHANGES', reviewSessionId: 'ses-r2' })],
      async (a) => {
        if (a[0] === 'agent' && a[1] === 'send') {
          r2SendCount += 1
          failWrites = true
          return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-r2-flush' } } }
        }
        if (a[0] === 'agent' && a[1] === 'show') return { ok: true, result: { places: [{ state: 'done', orcaSessionId: 'ses-r2' }] } }
        if (a[0] === 'agent' && a[1] === 'read') {
          if (r2SendCount === 0) {
            return { ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: `${tok}\nround 1` }] } }
          }
          const r2Tok = disk[0]?.roundToken || ''
          return {
            ok: true,
            result: {
              entries: [
                { kind: 'message', role: 'user', text: `${r2Tok} rereview` },
                { kind: 'message', role: 'assistant', text: `${r2Tok}\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS","summary":"第 2 轮已收口","findings":[]} -->` }
              ]
            }
          }
        }
        return { ok: true, result: {} }
      }
    )
    const rrBlocked = await r2Mgr.rereview('r13-r2-flush', 'check fix')
    assert.deepEqual([rrBlocked.ok, rrBlocked.run?.round, rrBlocked.run?.status, r2Mgr.hasRunningReviews(), r2Mgr.hasPendingPersist(), r2SendCount], [false, 2, 'running', true, true, 1])
    failWrites = false
    await r2Mgr.pollRunningRuns()
    assert.deepEqual([r2Mgr.hasRunningReviews(), r2Mgr.hasPendingPersist(), disk[0]?.round, disk[0]?.status, disk[0]?.verdict, disk[0]?.errorMessage, r2SendCount], [false, false, 2, 'completed', 'PASS', undefined, 1])
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})
