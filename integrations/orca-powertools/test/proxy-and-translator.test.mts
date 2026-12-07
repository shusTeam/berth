import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import { DEFAULT_SETTINGS, type PowertoolsSettings } from '../src/protocol.ts'
import {
  createProxyRequester,
  detectAutoProxy,
  hasProxyCredentials,
  probeHttpConnectProxy,
  redactProxyUrl
} from '../src/proxy.ts'
import {
  createTranslator,
  maskProtectedSegments,
  PlaceholderIntegrityError,
  restoreProtectedSegments,
  shouldSkipText
} from '../src/translator.ts'

test('redactProxyUrl strips credentials including scheme-less inputs and malformed auth strings', () => {
  assert.equal(redactProxyUrl('http://user1:secretPass@127.0.0.1:7890/path'), 'http://127.0.0.1:7890')
  assert.equal(redactProxyUrl('https://alice:pw@proxy.local:8443'), 'https://proxy.local:8443')
  assert.equal(redactProxyUrl('userNoScheme:passNoScheme@127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(hasProxyCredentials('userNoScheme:passNoScheme@127.0.0.1:7890'), true)
  assert.equal(redactProxyUrl('alice:bad host port@127.0.0.1:7890'), 'http://127.0.0.1:7890')
})

test('maskProtectedSegments masks double-space, CJK, extensionless, and UNC raw paths without leaking to request body', async () => {
  const src =
    'Check   `authStore.ts   gap` at C:\\Program  Files\\Orca\\orca.exe and C:\\Users\\test\\本地  项目\\配置.json and inspect C:\\Program Files\\Windows  Defender carefully or read \\\\nas-01\\Shared  Docs\\架构  说明 before exiting /Library/Application  Support/Orca/config.json with [[ORCA_PH_0]].'
  const { masked, tokens, nonce } = maskProtectedSegments(src)
  assert.equal(tokens.includes('`authStore.ts   gap`'), true)
  assert.equal(tokens.includes('C:\\Program  Files\\Orca\\orca.exe'), true)
  assert.equal(tokens.includes('C:\\Users\\test\\本地  项目\\配置.json'), true)
  assert.equal(tokens.includes('C:\\Program Files\\Windows  Defender'), true)
  assert.equal(tokens.includes('\\\\nas-01\\Shared  Docs\\架构  说明'), true)
  assert.equal(tokens.includes('/Library/Application  Support/Orca/config.json'), true)
  assert.equal(masked.includes('[[ORCA_PH_0]]'), true)

  const mangled = masked.replace(new RegExp(`\\[\\[${nonce}_(\\d+)\\]\\]`, 'g'), `[[ ${nonce}_$1 ]]`)
  const restored = restoreProtectedSegments(mangled, tokens, nonce)
  assert.equal(restored.includes('C:\\Program  Files\\Orca\\orca.exe'), true)
  assert.equal(restored.includes('C:\\Users\\test\\本地  项目\\配置.json'), true)
  assert.equal(restored.includes('C:\\Program Files\\Windows  Defender'), true)
  assert.equal(restored.includes('\\\\nas-01\\Shared  Docs\\架构  说明'), true)

  // Verify outbound request body contains ZERO raw protected path segments
  const sentPayloads: string[] = []
  const t = createTranslator({
    getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true }),
    requestText: async (req) => {
      const decoded = decodeURIComponent(String(req.body || ''))
      sentPayloads.push(decoded)
      const qVal = decoded.replace(/^q=/, '')
      return { status: 200, headers: {}, body: JSON.stringify([[[qVal.replace('Check', '检查'), 'src']]]) }
    }
  })
  const tr = await t.translateText({ text: src, ephemeral: true })
  assert.equal(tr.ok, true)
  for (const forbidden of ['Program  Files', '本地  项目', 'Windows  Defender', 'nas-01', 'Shared  Docs', 'Application  Support']) {
    assert.equal(sentPayloads[0].includes(forbidden), false, `Outbound payload leaked path segment: ${forbidden}`)
  }
  assert.equal(tr.translatedText?.includes('C:\\Program  Files\\Orca\\orca.exe'), true)
  assert.equal(tr.translatedText?.includes('\\\\nas-01\\Shared  Docs\\架构  说明'), true)

  // TitleCase extensionless prepositions + comma UNC dir + triple plain spaces must hold
  const tricky =
    'Inspect   C:\\Builds\\Ready for Release carefully and check \\\\nas-01\\Dept, Private\\app.ts, please.'
  const maskedTricky = maskProtectedSegments(tricky)
  assert.equal(maskedTricky.tokens.includes('C:\\Builds\\Ready for Release'), true)
  assert.equal(maskedTricky.tokens.includes('\\\\nas-01\\Dept, Private\\app.ts'), true)
  assert.equal(maskProtectedSegments('Keep   triple   spaces').masked, 'Keep   triple   spaces')

  sentPayloads.length = 0
  const tr2 = await t.translateText({ text: tricky, ephemeral: true })
  assert.equal(tr2.ok, true)
  assert.equal(sentPayloads[0].includes('for Release'), false)
  assert.equal(sentPayloads[0].includes('Private\\app.ts'), false)
  assert.equal(sentPayloads[0].includes('Inspect   '), true)

  // Conjunction + 'and then' + dotted version dir + single-segment POSIX paths must mask completely
  const conjUnc =
    'Check \\\\nas-fixture\\Dept, Research and Development\\app.ts and \\\\nas-fixture\\Dept, Design and then Development\\app.ts plus /Volumes/Dept, Design and then Development/app.ts and /Volumes/Team.v2 Design/app.ts now and Open C:\\a\\b and C:\\c\\d and /a and /c/d.'
  const maskedConj = maskProtectedSegments(conjUnc)
  assert.equal(maskedConj.tokens.includes('\\\\nas-fixture\\Dept, Research and Development\\app.ts'), true)
  assert.equal(maskedConj.tokens.includes('\\\\nas-fixture\\Dept, Design and then Development\\app.ts'), true)
  assert.equal(maskedConj.tokens.includes('/Volumes/Dept, Design and then Development/app.ts'), true)
  assert.equal(maskedConj.tokens.includes('/Volumes/Team.v2 Design/app.ts'), true)
  assert.equal(maskedConj.tokens.includes('C:\\a\\b'), true)
  assert.equal(maskedConj.tokens.includes('C:\\c\\d'), true)
  assert.equal(maskedConj.tokens.includes('/a'), true)
  assert.equal(maskedConj.tokens.includes('/c/d'), true)
  sentPayloads.length = 0
  const tr3 = await t.translateText({ text: conjUnc, ephemeral: true })
  assert.equal(tr3.ok, true)
  assert.equal(sentPayloads[0].includes('Development'), false)
  assert.equal(sentPayloads[0].includes('app.ts'), false)
  assert.equal(sentPayloads[0].includes('Design'), false)
  assert.equal(sentPayloads[0].includes('Team.v2'), false)
  assert.equal(sentPayloads[0].includes('/a'), false)
  assert.equal(sentPayloads[0].includes('Research'), false)
  assert.equal(tr3.translatedText?.endsWith('/c/d.'), true)

  for (const engine of ['google', 'edge'] as const) {
    const wireOut: string[] = []
    const te = createTranslator({
      getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true, translateEngine: engine }),
      requestText: async (req) => {
        if (engine === 'edge' && String(req.url).includes('auth')) return { status: 200, headers: {}, body: 'tok' }
        const q = engine === 'google' ? new URLSearchParams(String(req.body || '')).get('q') || '' : String(JSON.parse(String(req.body || '[]'))[0] || '')
        wireOut.push(q.replace(/\[\[PTK[A-F0-9]+_(\d+)\]\]/g, '[PATH:$1]'))
        return { status: 200, headers: {}, body: JSON.stringify(engine === 'google' ? [[[q]]] : [{ translations: [{ text: q }] }]) }
      }
    })
    const trickySamples = [
      'Open "/Team.v2 Design" and check /a.',
      'Open /Volumes/Team.v2 Design and check /var/log.',
      'Open "/Team.v2: Design" and check /a.',
      'Open "/ Team.v2 Design" and check /a.',
      'Open "/Team`Draft`Plan" and check /a.',
      'Compare "/Team`A" with "/Team`B" now.',
      "Open '/Team`Draft`Plan' and check /a.",
      'Open "C:\\Team`Draft`Plan" and check /a.',
      'Open "/Team\nDesign" and check /a.',
      "Open '/Team\nDesign' and check /a.",
      'Open `/Team\nDesign` and check /a.'
    ]
    for (const sample of trickySamples) {
      const r = await te.translateText({ text: sample, forceFresh: true, ephemeral: true })
      assert.equal(r.ok, true, `${engine} failed on ${sample}: ${r.errorCode || r.error}`)
      assert.equal(r.translatedText, sample)
    }
    assert.deepEqual(wireOut, trickySamples.map((s) => (s.startsWith('Compare ') ? 'Compare [PATH:0] with [PATH:1] now.' : 'Open [PATH:0] and check [PATH:1].')))
  }
  assert.deepEqual(maskProtectedSegments('"/\n  "').tokens, [])

  assert.throws(
    () => restoreProtectedSegments(masked.replace(`[[${nonce}_0]]`, ''), tokens, nonce),
    PlaceholderIntegrityError
  )
  assert.throws(
    () => restoreProtectedSegments(`${masked} [[${nonce}_0]]`, tokens, nonce),
    PlaceholderIntegrityError
  )
})

test('shouldSkipText skips short punctuation, CJK target when already CJK, and EN target when plain EN', () => {
  assert.equal(shouldSkipText('  ... 123 ', 'zh-CN'), true)
  assert.equal(shouldSkipText('这段推理内容已经是中文表达，不需要重复翻译。', 'zh-CN'), true)
  assert.equal(shouldSkipText('Already written in English prose.', 'en'), true)
  assert.equal(shouldSkipText('Verify lockfile integrity before compiling module.', 'zh-CN'), false)
})

test('proxy blocks HTTP/non-443/redirects/mockMode, redacts credentials, and probes CONNECT capability accurately', async () => {
  const requesterProd = createProxyRequester({
    getConfig: () => ({ mode: 'direct', customProxyUrl: '' }),
    mockMode: false
  })
  await assert.rejects(
    () => requesterProd.requestText({ url: 'http://translate.googleapis.com/x', method: 'GET' }),
    /HTTPS/
  )
  await assert.rejects(
    () => requesterProd.requestText({ url: 'https://translate.googleapis.com:8443/x', method: 'GET' }),
    /端口/
  )

  const requesterMock = createProxyRequester({
    getConfig: () => ({ mode: 'direct', customProxyUrl: '' }),
    mockMode: true
  })
  await assert.rejects(
    () => requesterMock.requestText({ url: 'https://translate.googleapis.com/x', method: 'GET' }),
    /模拟模式/
  )

  const plainHttp = http.createServer((_req, res) => {
    res.writeHead(405).end()
  })
  await new Promise<void>((resolve) => plainHttp.listen(0, '127.0.0.1', resolve))
  const plainPort = (plainHttp.address() as net.AddressInfo).port
  const isPlainProxy = await probeHttpConnectProxy('127.0.0.1', plainPort, 400)
  assert.equal(isPlainProxy, false)

  let redirectMode: 'none' | 'downgrade-http' | 'cross-host' | '302-post' = 'none'
  let upstreamHits = 0
  const targetServer = http.createServer((req, res) => {
    upstreamHits += 1
    if (redirectMode === 'downgrade-http') {
      res.writeHead(307, { Location: `http://127.0.0.1:${(targetServer.address() as net.AddressInfo).port}/next` })
      res.end()
      return
    }
    if (redirectMode === 'cross-host') {
      res.writeHead(307, { Location: 'https://edge.microsoft.com/translate' })
      res.end()
      return
    }
    if (redirectMode === '302-post') {
      res.writeHead(302, { Location: `http://127.0.0.1:${(targetServer.address() as net.AddressInfo).port}/other` })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
  const targetPort = (targetServer.address() as net.AddressInfo).port

  let proxyBehavior: 'tunnel' | '407' | 'drop' = 'tunnel'
  const proxyServer = http.createServer((_req, res) => res.writeHead(405).end())
  proxyServer.on('connect', (req, clientSocket, head) => {
    if (proxyBehavior === '407') {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      clientSocket.destroy()
      return
    }
    if (proxyBehavior === 'drop') {
      clientSocket.destroy()
      return
    }
    const [host, portStr] = String(req.url || '').split(':')
    const upstreamSocket = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })
    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      clientSocket.destroy()
    })
    clientSocket.on('error', () => upstreamSocket.destroy())
  })
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  const proxyPort = (proxyServer.address() as net.AddressInfo).port

  try {
    assert.equal(await probeHttpConnectProxy('127.0.0.1', proxyPort, 400), true)

    const requester = createProxyRequester({
      getConfig: () => ({
        mode: 'custom',
        customProxyUrl: `http://userSecret:topPass123@127.0.0.1:${proxyPort}`
      }),
      allowedHosts: new Set(['127.0.0.1', 'edge.microsoft.com']),
      allowInsecureLoopbackForTest: true,
      mockMode: false
    })

    const res = await requester.requestText({
      url: `http://127.0.0.1:${targetPort}/ok`,
      method: 'POST',
      body: 'hello'
    })
    assert.equal(res.status, 200)

    const status = await requester.inspectStatus(false)
    assert.equal(status.effectiveProxy, `http://127.0.0.1:${proxyPort}`)
    assert.equal(status.customProxyUrl.includes('topPass123'), false)

    redirectMode = 'cross-host'
    await assert.rejects(
      () => requester.requestText({ url: `http://127.0.0.1:${targetPort}/ok`, method: 'POST', body: 'hi' }),
      /跨源/
    )

    redirectMode = '302-post'
    await assert.rejects(
      () => requester.requestText({ url: `http://127.0.0.1:${targetPort}/ok`, method: 'POST', body: 'hi' }),
      /302/
    )

    redirectMode = 'none'
    const hitsBeforeError = upstreamHits
    proxyBehavior = '407'
    await assert.rejects(
      () => requester.requestText({ url: `http://127.0.0.1:${targetPort}/ok`, method: 'GET' }),
      /407/
    )
    assert.equal(upstreamHits, hitsBeforeError)

    proxyBehavior = 'drop'
    await assert.rejects(
      () => requester.requestText({ url: `http://127.0.0.1:${targetPort}/ok`, method: 'GET' }),
      /代理/
    )
    assert.equal(upstreamHits, hitsBeforeError)
  } finally {
    plainHttp.closeAllConnections?.()
    plainHttp.close()
    proxyServer.closeAllConnections?.()
    proxyServer.close()
    targetServer.closeAllConnections?.()
    targetServer.close()
  }
})

test('detectAutoProxy uses isolated env map, registry fallback, and honors AbortSignal', async () => {
  const res = await detectAutoProxy({
    mockMode: false,
    env: {},
    ports: [],
    readRegistryProxy: async () => 'http://127.0.0.1:17890'
  })
  assert.equal(res.proxyUrl, 'http://127.0.0.1:17890')
  assert.equal(res.source, 'registry')

  const aborted = new AbortController()
  aborted.abort()
  let probed = false
  await assert.rejects(
    () =>
      detectAutoProxy({
        mockMode: false,
        env: {},
        ports: [7890],
        signal: aborted.signal,
        readRegistryProxy: async () => '',
        probeProxyPort: async () => {
          probed = true
          return true
        }
      }),
    /取消/
  )
  assert.equal(probed, false)
})

test('translator honors pre-aborted signals, clears legacy+v2 caches strictly, and enforces 180 KiB limit', async () => {
  let settings: PowertoolsSettings = { ...DEFAULT_SETTINGS, translateConsent: true }
  const fakeStore = new Map<string, unknown>()
  fakeStore.set('translationCacheV1', { stale: true })
  let failStorageWrite = false

  const storage = {
    async get(k: string) {
      return fakeStore.get(k) ?? null
    },
    async set(k: string, v: unknown) {
      if (failStorageWrite) throw new Error('DISK_WRITE_FAILED')
      fakeStore.set(k, v)
    },
    async delete(k: string) {
      if (failStorageWrite) throw new Error('DISK_DELETE_FAILED')
      fakeStore.delete(k)
    }
  }

  let calls = 0
  const translator = createTranslator({
    getSettings: () => settings,
    storage,
    requestText: async (req) => {
      calls += 1
      const rawBody = String(req.body || '')
      let decoded = rawBody
      try {
        decoded = decodeURIComponent(rawBody)
      } catch {}
      const m = /\[\[([A-Z0-9]+)_0\]\]/.exec(decoded)
      const tokenStr = m ? `[[${m[1]}_0]]` : ''
      if (req.url.includes('translate.googleapis.com')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify([[['检查状态 ' + tokenStr, 'src']]])
        }
      }
      return {
        status: 200,
        headers: {},
        body: JSON.stringify([{ translations: [{ text: '检查状态 ' + tokenStr }] }])
      }
    }
  })

  // Pre-aborted signal must emit zero external requests
  const preAborted = new AbortController()
  preAborted.abort()
  const preAbortedRes = await translator.translateText(
    { text: 'Check pre-aborted signal handling carefully', ephemeral: true },
    preAborted.signal
  )
  assert.equal(preAbortedRes.ok, false)
  assert.equal(calls, 0)

  const first = await translator.translateText({
    text: 'Check state inside `C:\\secret\\token.ts` carefully',
    ephemeral: false
  })
  assert.equal(first.ok, true)
  assert.equal(first.translatedText, '检查状态 `C:\\secret\\token.ts`')
  assert.equal(calls, 1)

  await new Promise((r) => setTimeout(r, 20))
  const serialized = JSON.stringify(Array.from(fakeStore.entries()))
  assert.equal(serialized.includes('secret'), false)
  assert.equal(serialized.includes('token.ts'), false)
  assert.equal(serialized.includes('[[SEG_0]]'), true)

  const restoredSeg = await translator.translateText({
    text: "Inspect '/other: segment/中文 文件' carefully",
    ephemeral: false
  })
  assert.equal(restoredSeg.ok, true)
  await new Promise((r) => setTimeout(r, 20))
  const freshDiskReader = createTranslator({
    getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true }),
    storage,
    requestText: async () => assert.fail('Expected persistent SEG cache hit')
  })
  const diskHit = await freshDiskReader.translateText({
    text: "Inspect '/other: segment/中文 文件' carefully",
    ephemeral: false
  })
  assert.equal(diskHit.ok, true)
  assert.equal(diskHit.fromCache, true)
  assert.equal(diskHit.translatedText?.includes("'/other: segment/中文 文件'"), true)

  // clearCache removes v1 and resets v2 entries while keeping generation metadata
  await translator.clearCache()
  assert.equal(fakeStore.has('translationCacheV1'), false)
  assert.deepEqual((fakeStore.get('translationCacheV2') as { entries: Record<string, unknown> }).entries, {})

  failStorageWrite = true
  await assert.rejects(() => translator.clearCache(), /DISK_/)
  failStorageWrite = false

  let failDeleteV1Only = false
  const partialClearTranslator = createTranslator({
    getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true }),
    storage: {
      async get(k: string) {
        return fakeStore.get(k) ?? null
      },
      async set(k: string, v: unknown) {
        if (failStorageWrite) throw new Error('DISK_WRITE_FAILED')
        fakeStore.set(k, v)
      },
      async delete(k: string) {
        if (failDeleteV1Only && k === 'translationCacheV1') throw new Error('V1_DELETE_FAILED')
        if (failStorageWrite) throw new Error('DISK_DELETE_FAILED')
        fakeStore.delete(k)
      }
    },
    requestText: async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify([[['双键清理', 'src']]])
    })
  })
  await partialClearTranslator.translateText({ text: 'Verify independent cleanup across v1 and v2.', ephemeral: false })
  await new Promise((r) => setTimeout(r, 20))
  fakeStore.set('translationCacheV1', { stale: true })
  failDeleteV1Only = true
  await assert.rejects(() => partialClearTranslator.clearCache(), /V1_DELETE_FAILED/)
  assert.deepEqual((fakeStore.get('translationCacheV2') as { entries: Record<string, unknown> }).entries, {})
  failDeleteV1Only = false

  // Wrapped persisted cache strictly stays under 180 KiB
  const bigTranslator = createTranslator({
    getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true }),
    storage,
    requestText: async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify([[['检查大数据分片落盘长度限制结果 ' + '甲'.repeat(2400), 'src']]])
    })
  })
  for (let i = 0; i < 45; i += 1) {
    await bigTranslator.translateText({
      text: `Unique paragraph sample number ${i} verifying persisted payload size budget accurately.`,
      ephemeral: false
    })
  }
  await new Promise((r) => setTimeout(r, 30))
  const persistedObj = fakeStore.get('translationCacheV2') as { entries?: Record<string, unknown> } | undefined
  assert.equal(Boolean(persistedObj && persistedObj.entries && Object.keys(persistedObj.entries).length > 0), true)
  assert.equal(Buffer.byteLength(JSON.stringify(persistedObj), 'utf8') <= 180 * 1024, true)

  // Consent revocation aborts in-flight request and clears cache
  const slowTranslator = createTranslator({
    getSettings: () => settings,
    storage,
    requestText: async (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(new Error('ABORTED_BY_REVOKE')), { once: true })
      })
  })
  const inflight = slowTranslator.translateText({
    text: 'Wait until abort completes on consent revoke'
  })
  await new Promise((r) => setTimeout(r, 20))
  settings = { ...settings, translateConsent: false }
  await slowTranslator.revokeConsentAndClear()
  const abortedRes = await inflight
  assert.equal(abortedRes.ok, false)
  assert.equal(abortedRes.consentRequired, true)
})

test('live external translation smoke test runs only when ORCA_PT_LIVE_SMOKE=1', async (t) => {
  if (process.env.ORCA_PT_LIVE_SMOKE !== '1') {
    t.skip('Set ORCA_PT_LIVE_SMOKE=1 to exercise live network translation')
    return
  }
  const requester = createProxyRequester({
    getConfig: () => ({ mode: 'auto', customProxyUrl: '' }),
    mockMode: false
  })
  const translator = createTranslator({
    requestText: requester.requestText,
    getSettings: () => ({ ...DEFAULT_SETTINGS, translateConsent: true })
  })
  const res = await translator.translateText({
    text: 'Verify compiler cache layout before running tests.'
  })
  assert.equal(res.ok, true, res.error)
  assert.match(res.translatedText || '', /[\u4e00-\u9fff]/)
})
