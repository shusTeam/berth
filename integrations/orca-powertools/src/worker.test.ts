import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { assertStrictJson } from './json-safe.ts'
import * as worker from './worker.ts'

test('worker covers panel handlers, all 6 commands, secret proxy isolation, and zero host refusals', async () => {
  const tmpWs = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-worker-'))
  writeFileSync(path.join(tmpWs, 'demo.ts'), 'export const demo = 1\n', 'utf8')

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'repo1::' + tmpWs,
        displayName: 'Demo Workspace',
        branch: 'feat/test',
        terminals: [{ id: 'term-main-1', title: 'Main Terminal' }]
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'repo1::' + tmpWs,
            kind: 'worktree',
            name: 'Demo',
            path: tmpWs,
            branch: 'feat/test',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: null,
            title: '主对话会话',
            agent: 'claude',
            state: 'done',
            stateStartedAt: 1000,
            sessionId: 'chat-main-1',
            task: null
          }
        ]
      },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })

  try {
    const w = await mountWorker(worker, { host })

    const initial = (await w.request('overview.getState')) as {
      mockMode: boolean
      pendingManualTranslate: boolean
      settings: { autoExpandReasoning: boolean; translateConsent: boolean; customProxyUrl: string }
      proxy: { hasCredentials: boolean }
    }
    assertStrictJson(initial)
    assert.equal(initial.mockMode, true)
    assert.equal(initial.settings.autoExpandReasoning, false)
    assert.equal(initial.settings.translateConsent, false)
    assert.equal(initial.proxy.hasCredentials, false)

    const refreshed = (await w.request('overview.refresh')) as { updatedAt: number }
    assertStrictJson(refreshed)
    assert.equal(typeof refreshed.updatedAt, 'number')

    // Proxy auth URL must be vaulted in secrets and NEVER appear in snapshot/settings
    const withProxyCreds = (await w.request('settings.update', {
      proxyMode: 'custom',
      customProxyUrl: 'http://userSecret:topPass123@127.0.0.1:7890'
    })) as { settings: { customProxyUrl: string }; proxy: { hasCredentials: boolean } }
    assertStrictJson(withProxyCreds)
    assert.equal(withProxyCreds.settings.customProxyUrl, 'http://127.0.0.1:7890')
    assert.equal(withProxyCreds.proxy.hasCredentials, true)
    const serializedSnap = JSON.stringify(withProxyCreds)
    assert.equal(serializedSnap.includes('userSecret'), false)
    assert.equal(serializedSnap.includes('topPass123'), false)
    assert.equal(host.data().secrets.customProxyAuthUrl, 'http://userSecret:topPass123@127.0.0.1:7890')

    const clearedAuth = (await w.request('settings.update', { clearProxyAuth: true })) as {
      settings: { customProxyUrl: string }
      proxy: { hasCredentials: boolean }
    }
    assertStrictJson(clearedAuth)
    assert.equal(clearedAuth.settings.customProxyUrl, 'http://127.0.0.1:7890')
    assert.equal(clearedAuth.proxy.hasCredentials, false)
    assert.equal(host.data().secrets.customProxyAuthUrl, undefined)

    const deniedTranslate = (await w.request('translate.text', {
      text: 'Inspect virtualized scrolling container carefully'
    })) as { ok: boolean; consentRequired?: boolean }
    assertStrictJson(deniedTranslate)
    assert.equal(deniedTranslate.ok, false)
    assert.equal(deniedTranslate.consentRequired, true)

    const clearCacheRes = (await w.request('translate.clearCache')) as { ok: boolean; clearedCount: number }
    assertStrictJson(clearCacheRes)
    assert.equal(clearCacheRes.ok, true)

    // Commands coverage (all 6 commands)
    assert.match(String(await w.command('powertools.openOverview')), /概览/)
    assert.equal(await w.command('powertools.toggleReasoning'), '已开启推理自动展开')
    assert.equal(await w.command('powertools.toggleReasoning'), '已关闭推理自动展开')

    const translateCmdRes = String(await w.command('powertools.translateSelection'))
    assert.match(translateCmdRes, /试译|选区/)
    const afterCmdSnap = (await w.request('overview.getState')) as { pendingManualTranslate: boolean }
    assert.equal(afterCmdSnap.pendingManualTranslate, true)

    const consumeRes = (await w.request('overview.consumeManualTranslateFlag')) as { ok: boolean }
    assertStrictJson(consumeRes)
    assert.equal(consumeRes.ok, true)
    const afterConsumeSnap = (await w.request('overview.getState')) as { pendingManualTranslate: boolean }
    assert.equal(afterConsumeSnap.pendingManualTranslate, false)

    assert.match(String(await w.command('powertools.reviewDiff')), /模拟模式|Codex/)
    assert.match(String(await w.command('powertools.reviewPlan')), /模拟模式|Codex/)
    const patchCmdOut = String(await w.command('powertools.patchShortcut'))
    assert.equal(patchCmdOut.length > 0, true)

    const startedReview = (await w.request('review.start', { scope: 'diff' })) as { ok: boolean; run?: { id: string } }
    assertStrictJson(startedReview)
    assert.equal(startedReview.ok, true)

    const imported = (await w.request('review.importReport', {
      scope: 'diff',
      rawText: [
        '<!-- ORCA_REVIEW_JSON',
        JSON.stringify({
          verdict: 'NEEDS_CHANGES',
          summary: '发现需要修复的边界问题',
          findings: [
            {
              severity: 'P0',
              title: '缺少空指针校验',
              impact: '会导致崩溃',
              evidence: 'demo.ts:1',
              suggestion: '增加空值检查',
              file: 'demo.ts',
              line: 1
            }
          ]
        }),
        '-->'
      ].join('\n')
    })) as { ok: boolean; run?: { id: string; verdict: string; findings: Array<{ id: string }> } }

    assertStrictJson(imported)
    assert.equal(imported.ok, true)
    assert.equal(imported.run?.verdict, 'NEEDS_CHANGES')
    const reviewId = imported.run!.id
    const findingId = imported.run!.findings[0].id

    const polled = (await w.request('review.poll', { reviewId })) as { ok: boolean; run?: { id: string } }
    assertStrictJson(polled)
    assert.equal(polled.ok, true)

    const emptySend = (await w.request('review.sendToMain', { reviewId, findingIds: [] })) as {
      ok: boolean
      error?: string
    }
    assertStrictJson(emptySend)
    assert.equal(emptySend.ok, false)

    const validSend = (await w.request('review.sendToMain', {
      reviewId,
      findingIds: [findingId],
      sessionId: 'chat-main-1'
    })) as { ok: boolean; targetSessionId?: string; error?: string }
    assertStrictJson(validSend)
    assert.equal(validSend.ok, true, validSend.error)
    assert.equal(validSend.targetSessionId, 'chat-main-1')

    const badLoc = (await w.request('review.openLocation', { file: 'demo.ts', reviewId: 'nonexistent-rev' })) as {
      ok: boolean
    }
    assertStrictJson(badLoc)
    assert.equal(badLoc.ok, false)

    const okLoc = (await w.request('review.openLocation', { file: 'demo.ts', line: 1, reviewId })) as { ok: boolean }
    assertStrictJson(okLoc)
    assert.equal(okLoc.ok, true)

    const r2 = (await w.request('review.rereview', { reviewId })) as { ok: boolean; run?: { round: number } }
    assertStrictJson(r2)
    assert.equal(r2.ok, true)
    assert.equal(r2.run?.round, 2)

    const r3 = (await w.request('review.rereview', { reviewId })) as { ok: boolean; error?: string }
    assertStrictJson(r3)
    assert.equal(r3.ok, false)
    assert.match(r3.error || '', /进行中/)

    const focusMissing = (await w.request('agent.focus', { terminalId: '' })) as { ok: boolean }
    assertStrictJson(focusMissing)
    assert.equal(focusMissing.ok, false)

    const focusOk = (await w.request('agent.focus', { terminalId: 'term-main-1' })) as {
      ok: boolean
      focused: boolean
    }
    assertStrictJson(focusOk)
    assert.equal(focusOk.ok, true)
    assert.equal(focusOk.focused, true)

    const focusWs = (await w.request('agent.focus', { workspaceId: 'repo1::' + tmpWs })) as {
      ok: boolean
      focused: boolean
    }
    assertStrictJson(focusWs)
    assert.equal(focusWs.ok, true)
    assert.equal(focusWs.focused, true)

    assert.equal((await w.request('worktree.tree')).ok, false)
    assert.equal((await w.request('subagent.start', { roleId: 'missing', task: '' })).code, 'invalid')
    const liveDetail = (await w.request('agent.readDetail', {
      id: 'chat-main-1',
      sessionId: 'chat-main-1',
      kind: 'chat'
    })) as { ok: boolean; canSend: boolean; sendChannel: string }
    assertStrictJson(liveDetail)
    assert.equal(liveDetail.ok, true)
    assert.equal(liveDetail.canSend, true)
    assert.equal(liveDetail.sendChannel, 'chat')

    const sendEmpty = (await w.request('agent.sendMessage', {
      id: 'chat-main-1',
      sessionId: 'chat-main-1',
      text: '   '
    })) as { ok: boolean; error?: string }
    assertStrictJson(sendEmpty)
    assert.equal(sendEmpty.ok, false)

    const sendOk = (await w.request('agent.sendMessage', {
      id: 'chat-main-1',
      sessionId: 'chat-main-1',
      text: '请汇报进度',
      steer: true
    })) as { ok: boolean; channel?: string; requestId?: string }
    assertStrictJson(sendOk)
    assert.equal(sendOk.ok, true)
    assert.equal(sendOk.channel, 'chat')
    assert.equal(Boolean(sendOk.requestId), true)

    const shortcutRes = (await w.request('cdp.patchShortcut', { apply: false })) as { ok: boolean }
    assertStrictJson(shortcutRes)
    assert.equal(shortcutRes.ok, true)

    const restoreRes = (await w.request('cdp.restoreShortcut')) as { ok: boolean }
    assertStrictJson(restoreRes)
    assert.equal(restoreRes.ok, true)

    const reconnectRes = (await w.request('cdp.reconnect')) as { connected: boolean; mountedCount: number }
    assertStrictJson(reconnectRes)
    assert.equal(reconnectRes.connected, false)
    assert.equal(reconnectRes.mountedCount, 0)

    const enabledState = (await w.request('settings.update', { translateConsent: true })) as {
      settings: { translateConsent: boolean }
    }
    assertStrictJson(enabledState)
    assert.equal(enabledState.settings.translateConsent, true)

    const revokedState = (await w.request('settings.update', { translateConsent: false })) as {
      settings: { translateConsent: boolean }
    }
    assertStrictJson(revokedState)
    assert.equal(revokedState.settings.translateConsent, false)

    await w.emit('workspace.changed', {
      context: { branch: 'feat/test', displayName: 'Test Workspace', terminals: [] }
    })
    await w.emit('agent.status.changed', {
      workspaceId: 'repo1::' + tmpWs,
      paneKey: 'pane-1',
      terminalId: 'term-main-1',
      title: 'Main Terminal',
      state: 'done',
      receivedAt: Date.now(),
      sessionId: 'chat-main-1'
    })
    for (const post of w.posts) {
      assertStrictJson(post)
    }
    assert.deepEqual(w.refusals, [])

    const cleanedLegacy = (await w.request('settings.update', { clearProxyAuth: true })) as {
      settings: { customProxyUrl: string }
      proxy: { hasCredentials: boolean }
    }
    assertStrictJson(cleanedLegacy)

    // Scheme-less credentialed proxy URL must STILL strip credentials from settings & snapshot
    const noSchemeCreds = (await w.request('settings.update', {
      proxyMode: 'custom',
      customProxyUrl: 'userNoScheme:passNoScheme@127.0.0.1:7890'
    })) as { settings: { customProxyUrl: string }; proxy: { hasCredentials: boolean } }
    assertStrictJson(noSchemeCreds)
    assert.equal(noSchemeCreds.settings.customProxyUrl, 'http://127.0.0.1:7890')
    assert.equal(noSchemeCreds.proxy.hasCredentials, true)
    assert.equal(JSON.stringify(noSchemeCreds).includes('userNoScheme'), false)
    assert.equal(JSON.stringify(noSchemeCreds).includes('passNoScheme'), false)
    assert.equal(host.data().secrets.customProxyAuthUrl, 'http://userNoScheme:passNoScheme@127.0.0.1:7890')

    const clearedNoScheme = (await w.request('settings.update', { clearProxyAuth: true })) as {
      settings: { customProxyUrl: string }
      proxy: { hasCredentials: boolean }
    }
    assert.equal(clearedNoScheme.proxy.hasCredentials, false)

    await w.deactivate()
  } finally {
    rmSync(tmpWs, { recursive: true, force: true })
  }
})

test('worker refuses saving proxy credentials when OS keyring fails and never falls back to storage', async () => {
  const lockedHost = mockHost({
    results: {
      'secrets.protection': { status: 'unavailable' },
      'secrets.set': () => {
        throw hostError('unavailable', 'keyring locked')
      },
      'secrets.delete': () => {
        throw hostError('action_failed', 'delete failed')
      }
    }
  })

  const wLocked = await mountWorker(worker, { host: lockedHost })
  await assert.rejects(
    () =>
      wLocked.request('settings.update', {
        proxyMode: 'custom',
        customProxyUrl: 'http://alice:secret123@127.0.0.1:7890'
      }),
    /密钥库|keyring/i
  )
  const storedText = JSON.stringify(lockedHost.data().storage)
  const settingsText = JSON.stringify(lockedHost.data().settings)
  assert.equal(storedText.includes('secret123'), false)
  assert.equal(settingsText.includes('secret123'), false)
  assert.equal('customProxyAuthFallbackV1' in lockedHost.data().storage, false)

  const clearWithoutKeyring = await wLocked.request('settings.patchFast', { clearProxyAuth: true }) as { ok: boolean; warning?: string }
  assert.equal(clearWithoutKeyring.ok, true)
  assert.match(clearWithoutKeyring.warning || '', /清理过期或已撤销的代理密钥失败|删除失败/)
  await wLocked.deactivate()

  // Fail closed when secrets.protection call itself throws or is unknown
  const protThrowHost = mockHost({
    results: {
      'secrets.protection': () => {
        throw hostError('unknown_method', 'unsupported')
      }
    }
  })
  const wProt = await mountWorker(worker, { host: protThrowHost })
  await assert.rejects(
    () => wProt.request('settings.update', { proxyMode: 'custom', customProxyUrl: 'http://u:p@127.0.0.1:7890' }),
    /保护状态/
  )
  await wProt.deactivate()

  // Scrub failure at boot exposes clear proxySecurityError instead of silent success
  const scrubFailHost = mockHost({
    settings: { customProxyUrl: 'http://rawUser:rawPass@127.0.0.1:7890' },
    results: {
      'settings.set': () => {
        throw hostError('action_failed', 'settings read-only')
      }
    }
  })
  const wScrub = await mountWorker(worker, { host: scrubFailHost })
  const scrubSnap = (await wScrub.request('overview.getState')) as {
    proxy: { lastError?: string; hasCredentials: boolean }
  }
  assert.match(scrubSnap.proxy.lastError || '', /清理普通设置中的明文代理凭据失败/)
  assert.equal(scrubSnap.proxy.hasCredentials, false)
  await wScrub.deactivate()

  // Stale secret for old proxy 7890 must be discarded when external setting points to 10808
  const staleSecretHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:10808' },
    secrets: { customProxyAuthUrl: 'http://u:p@127.0.0.1:7890' }
  })
  const wReconcile = await mountWorker(worker, { host: staleSecretHost })
  const recSnap = (await wReconcile.request('overview.getState')) as {
    settings: { customProxyUrl: string }
    proxy: { effectiveProxy: string; hasCredentials: boolean }
  }
  assert.equal(recSnap.settings.customProxyUrl, 'http://127.0.0.1:10808')
  assert.equal(recSnap.proxy.hasCredentials, false)
  assert.equal(staleSecretHost.data().secrets.customProxyAuthUrl, undefined)
  await wReconcile.deactivate()

  // Stale secret delete failure exposes proxy.lastError, survives unrelated updates, and never reactivates old secret
  const deleteFailHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:10808' },
    secrets: { customProxyAuthUrl: 'http://u:p@127.0.0.1:7890' },
    results: {
      'secrets.delete': () => {
        throw hostError('action_failed', 'keyring delete blocked')
      }
    }
  })
  const wDelFail = await mountWorker(worker, { host: deleteFailHost })
  const delFailSnap = (await wDelFail.request('overview.getState')) as {
    proxy: { lastError?: string; hasCredentials: boolean }
  }
  assert.match(delFailSnap.proxy.lastError || '', /清理过期或已撤销的代理密钥失败/)
  assert.equal(delFailSnap.proxy.hasCredentials, false)

  // Unrelated setting update MUST NOT erase existing proxy.lastError
  const afterUnrelated = (await wDelFail.request('settings.update', { autoExpandReasoning: false })) as {
    proxy: { lastError?: string; hasCredentials: boolean }
  }
  assert.match(afterUnrelated.proxy.lastError || '', /清理过期或已撤销的代理密钥失败/)

  // Switching back to 7890 without new credentials MUST NOT re-enable the unpurged stale secret
  const switchedBack = (await wDelFail.request('settings.update', { customProxyUrl: 'http://127.0.0.1:7890' })) as {
    proxy: { lastError?: string; hasCredentials: boolean }
  }
  assert.equal(switchedBack.proxy.hasCredentials, false)
  assert.match(switchedBack.proxy.lastError || '', /清理过期或已撤销的代理密钥失败/)
  await wDelFail.deactivate()

  // Failed clearProxyAuth MUST immediately drop effective credentials AND persist tombstone across worker reboot
  const revokeFailHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' },
    secrets: { customProxyAuthUrl: 'http://u:p@127.0.0.1:7890' },
    results: {
      'secrets.delete': () => {
        throw hostError('action_failed', 'keyring delete blocked')
      }
    }
  })
  const wRevFail = await mountWorker(worker, { host: revokeFailHost })
  const warnedClear = await wRevFail.request('settings.patchFast', { clearProxyAuth: true }) as { ok: boolean; warning?: string }
  assert.equal(warnedClear.ok, true)
  assert.match(warnedClear.warning || '', /清理过期或已撤销的代理密钥失败/)
  const afterFailClear = (await wRevFail.request('overview.getState')) as { proxy: { hasCredentials: boolean } }
  assert.equal(afterFailClear.proxy.hasCredentials, false)
  await wRevFail.deactivate()

  const wRebooted = await mountWorker(worker, { host: revokeFailHost })
  const rebootSnap = (await wRebooted.request('overview.getState')) as { proxy: { hasCredentials: boolean; lastError?: string } }
  assert.equal(rebootSnap.proxy.hasCredentials, false)
  assert.match(rebootSnap.proxy.lastError || '', /清理过期或已撤销的代理密钥失败/)
  await wRebooted.deactivate()

  // Legacy plaintext storage MUST NOT overwrite an existing newer keyring secret even if storage.delete fails
  const legacyDelFailHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' },
    secrets: { customProxyAuthUrl: 'http://newU:newP@127.0.0.1:7890' },
    storage: { customProxyAuthFallbackV1: 'http://old:pass@127.0.0.1:7890' },
    results: {
      'storage.delete': () => {
        throw hostError('action_failed', 'storage read-only')
      }
    }
  })
  const wLegFail = await mountWorker(worker, { host: legacyDelFailHost })
  const legSnap = (await wLegFail.request('overview.getState')) as { proxy: { lastError?: string; hasCredentials: boolean } }
  assert.match(legSnap.proxy.lastError || '', /清理旧版代理明文缓存失败/)
  assert.equal(legSnap.proxy.hasCredentials, true)
  assert.equal(legacyDelFailHost.data().secrets.customProxyAuthUrl, 'http://newU:newP@127.0.0.1:7890')
  await wLegFail.deactivate()

  // Revocation tombstone read failure MUST fail closed instead of reviving undeleted revoked secret
  const tombErrHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' },
    secrets: { customProxyAuthUrl: 'http://revokedU:revokedP@127.0.0.1:7890' },
    results: {
      'storage.get': (params: unknown) => {
        if ((params as { key?: string } | undefined)?.key === 'proxySecretRevokedV1') {
          throw hostError('action_failed', 'tombstone storage locked')
        }
        return null
      }
    }
  })
  const wTombErr = await mountWorker(worker, { host: tombErrHost })
  const tombErrSnap = (await wTombErr.request('overview.getState')) as { proxy: { lastError?: string; hasCredentials: boolean } }
  assert.equal(tombErrSnap.proxy.hasCredentials, false)
  assert.match(tombErrSnap.proxy.lastError || '', /读取代理密钥吊销标记失败/)
  await wTombErr.deactivate()

  // Clear succeeds on secrets.delete while legacy storage.delete fails -> must keep tombstone & NEVER revive on reboot
  const clearLegacyFailHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' },
    secrets: { customProxyAuthUrl: 'http://curU:curP@127.0.0.1:7890' },
    storage: { customProxyAuthFallbackV1: 'http://oldU:oldP@127.0.0.1:7890' },
    results: {
      'storage.delete': (params: unknown) => {
        if ((params as { key?: string } | undefined)?.key === 'customProxyAuthFallbackV1') {
          throw hostError('action_failed', 'legacy delete blocked')
        }
        return null
      }
    }
  })
  const wClrLeg = await mountWorker(worker, { host: clearLegacyFailHost })
  await wClrLeg.request('settings.update', { clearProxyAuth: true })
  assert.ok(wClrLeg.posts.some((post) => JSON.stringify(post).includes('清理旧版代理明文缓存失败') && JSON.stringify(post).includes('"tone":"warning"')))
  assert.equal(clearLegacyFailHost.data().secrets.customProxyAuthUrl, undefined)
  assert.equal(clearLegacyFailHost.data().storage.proxySecretRevokedV1, true)
  await wClrLeg.deactivate()

  const wClrReboot = await mountWorker(worker, { host: clearLegacyFailHost })
  const clrRebootSnap = (await wClrReboot.request('overview.getState')) as { proxy: { hasCredentials: boolean } }
  assert.equal(clrRebootSnap.proxy.hasCredentials, false)
  assert.equal(clearLegacyFailHost.data().secrets.customProxyAuthUrl, undefined)
  await wClrReboot.deactivate()

  // Boot with transient secrets.get failure must NEVER overwrite existing newer keyring secret with legacy plaintext
  const readErrHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' },
    secrets: { customProxyAuthUrl: 'http://newU:newP@127.0.0.1:7890' },
    storage: { customProxyAuthFallbackV1: 'http://old:pass@127.0.0.1:7890' },
    results: {
      'secrets.get': () => {
        throw hostError('action_failed', 'keyring read unavailable')
      }
    }
  })
  const wReadErr = await mountWorker(worker, { host: readErrHost })
  const readErrSnap = (await wReadErr.request('overview.getState')) as { proxy: { lastError?: string; hasCredentials: boolean } }
  assert.match(readErrSnap.proxy.lastError || '', /读取系统密钥库中的代理凭据失败/)
  assert.equal(readErrSnap.proxy.hasCredentials, false)
  assert.equal(readErrHost.data().secrets.customProxyAuthUrl, 'http://newU:newP@127.0.0.1:7890')
  assert.equal('customProxyAuthFallbackV1' in readErrHost.data().storage, false)
  await wReadErr.deactivate()

  // Revoked state with failing legacy cleanup MUST refuse new credentials instead of deleting tombstone early
  const revLegacyLockHost = mockHost({
    settings: { proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7890' },
    storage: {
      proxySecretRevokedV1: true,
      customProxyAuthFallbackV1: 'http://oldU:oldP@127.0.0.1:7890'
    },
    results: {
      'storage.delete': (params: unknown) => {
        if ((params as { key?: string } | undefined)?.key === 'customProxyAuthFallbackV1') {
          throw hostError('action_failed', 'legacy delete blocked')
        }
        return null
      }
    }
  })
  const wRevLegacyLock = await mountWorker(worker, { host: revLegacyLockHost })
  await assert.rejects(
    () => wRevLegacyLock.request('settings.update', { customProxyUrl: 'http://newU:newP@127.0.0.1:7890' }),
    /清理旧版代理明文缓存失败/
  )
  assert.equal(revLegacyLockHost.data().storage.proxySecretRevokedV1, true)
  const revLockSnap = (await wRevLegacyLock.request('overview.getState')) as { proxy: { hasCredentials: boolean } }
  assert.equal(revLockSnap.proxy.hasCredentials, false)
  await wRevLegacyLock.deactivate()

  // Shortcut commands powertools.reviewDiff / reviewPlan MUST report failure and update status bar via shared helper
  let cmdStatusUpdates = 0
  const cmdFailHost = mockHost({
    results: {
      'statusBar.update': () => {
        cmdStatusUpdates += 1
        return { ok: true }
      },
      'storage.set': () => {
        throw hostError('action_failed', 'review disk full')
      }
    }
  })
  const wCmdFail = await mountWorker(worker, { host: cmdFailHost })
  const baseSbCalls = cmdStatusUpdates
  const diffMsg = String(await wCmdFail.command('powertools.reviewDiff'))
  const planMsg = String(await wCmdFail.command('powertools.reviewPlan'))
  assert.match(diffMsg, /发起 Diff 审查失败/)
  assert.match(planMsg, /发起方案审查失败/)
  assert.equal(diffMsg.includes('Codex 正在执行'), false)
  assert.equal(planMsg.includes('Codex 正在执行'), false)
  assert.equal(cmdStatusUpdates >= baseSbCalls + 2, true)
  await wCmdFail.deactivate()
})
