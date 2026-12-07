#!/usr/bin/env node
// 真实渲染验收：经 Orca 的 DevTools 端口连到主渲染页，在后台执行一组步骤并截图，不抢窗口焦点。
// 用法：node scripts/cdp-verify.mjs --steps <steps.json> [--out dist/verify] [--port <n>]
//       node scripts/cdp-verify.mjs --status
//       node scripts/cdp-verify.mjs --provider-smoke [--out dist/verify]
//       node scripts/cdp-verify.mjs --render-matrix [--out dist/verify]
// 步骤 JSON 是数组，每项一种动作（选择器默认在插件 ShadowRoot 内查找，加 "light": true 改查页面本体）：
//   { "open": "overview" }                 打开工作台指定页签（overview|quotas|reviews|providers|settings）
//   { "click": "<selector>", "text"?: "按钮文字" }
//   { "fill": "<selector>", "value": "..." }
//   { "hover": "<selector>" }
//   { "key": "Escape" }
//   { "wait": 500 }
//   { "shot": "name", "selector"?: "<selector>" }   截图存为 <out>/<name>.png，可裁剪到元素
//   { "measure": "<selector>" }           输出元素盒模型、是否横向溢出与文字是否换行
//   { "close": true }                      关闭工作台
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { extractLiveEnhancerBundle, hashEnhancerBundle, loadEnhancerScriptBundle } from '../src/cdp-utils.ts'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'

const HOST_ID = 'orca-powertools-host'
const TAB_CAPTIONS = { overview: '概览', quotas: '额度', reviews: '审查', providers: '供应商', settings: '设置' }
const args = process.argv.slice(2)
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const outDir = path.resolve(flag('--out') || 'dist/verify')
const orcaData = path.join(process.platform === 'win32' ? process.env.APPDATA || '' : path.join(os.homedir(), 'Library', 'Application Support'), 'orca')

function readPort() {
  const explicit = Number(flag('--port'))
  if (explicit > 0) return explicit
  const raw = readFileSync(path.join(orcaData, 'DevToolsActivePort'), 'utf8')
  const port = Number(raw.split(/\r?\n/)[0])
  if (!(port > 0)) throw new Error('DevToolsActivePort 内容无效')
  return port
}

async function connect(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
  const target = list.find((t) => t.type === 'page' && /\/out\/renderer\/index\.html$/i.test(new URL(t.url).pathname))
  if (!target) throw new Error('未找到 Orca 主渲染页')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('CDP 连接失败')) })
  let next = 1
  const pending = new Map()
  const contexts = new Map()
  const scripts = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.method === 'Runtime.executionContextCreated') contexts.set(msg.params.context.id, msg.params.context)
    if (msg.method === 'Runtime.executionContextDestroyed') contexts.delete(msg.params.executionContextId)
    if (msg.method === 'Runtime.executionContextsCleared') contexts.clear()
    if (msg.method === 'Debugger.scriptParsed') scripts.set(msg.params.scriptId, msg.params)
    const p = msg.id && pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result)
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = next++
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)) }, 15000)
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
    ws.send(JSON.stringify({ id, method, params }))
  })
  return { send, contexts, scripts, close: () => ws.close() }
}

async function evaluate(cdp, fn, arg, contextId) {
  const expression = `(${fn})(${JSON.stringify(arg ?? null)}, ${JSON.stringify(HOST_ID)})`
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
  return res.result?.value
}

// 在页面里运行：按选择器（可选文字）找到元素，返回中心坐标与盒模型。
const locate = ({ selector, text, light, within }, hostId) => {
  const root = light ? document : document.getElementById(hostId)?.shadowRoot
  if (!root) return { error: '插件 ShadowRoot 不存在' }
  const scope = within ? root.querySelector(within) : root
  const all = [...(scope?.querySelectorAll(selector) || [])].filter((n) => n.getClientRects().length > 0)
  const el = text ? all.find((n) => (n.textContent || '').trim().includes(text) || n.getAttribute('aria-label') === text) : all[0]
  if (!el) return { error: `未找到 ${selector}${text ? ` / ${text}` : ''}` }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  const r = el.getBoundingClientRect()
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, rect: { x: r.left, y: r.top, width: r.width, height: r.height } }
}

const measure = ({ selector, light }, hostId) => {
  const root = light ? document : document.getElementById(hostId)?.shadowRoot
  const nodes = root ? [...root.querySelectorAll(selector)] : []
  return nodes.filter((n) => n.getClientRects().length).map((n) => {
    const r = n.getBoundingClientRect()
    const cs = getComputedStyle(n)
    const textLines = new Set()
    if (n.children.length === 0 && n.textContent?.trim()) {
      const range = document.createRange()
      range.selectNodeContents(n)
      for (const rect of range.getClientRects()) if (rect.width > 0) textLines.add(Math.round(rect.top))
    }
    return {
      text: (n.textContent || '').trim().slice(0, 40),
      width: Math.round(r.width), height: Math.round(r.height),
      overflowX: n.scrollWidth > n.clientWidth + 1,
      wrapped: textLines.size > 1,
      fontSize: cs.fontSize, overflowY: cs.overflowY, scrollable: n.scrollHeight > n.clientHeight + 1,
      verticalGutter: n.offsetWidth - n.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth)
    }
  })
}

const status = (_arg, hostId) => {
  const shadow = document.getElementById(hostId)?.shadowRoot
  const css = [...(shadow?.querySelectorAll('style') || [])].map((s) => s.textContent || '').join('\n')
  return {
    host: Boolean(shadow),
    bundle: { toasts: css.includes('.pt-ws-toasts'), overview: css.includes('.pt-ov-'), providerForm: css.includes('.pt-ws-prov-form') },
    hiddenNativeAttr: document.querySelectorAll('[data-orca-pt-hidden-native]').length,
    legacyDimmedAttr: document.querySelectorAll('[data-orca-pt-dimmed-codex]').length,
    pageOpen: Boolean(shadow?.querySelector('.pt-ws-page')),
    entry: Boolean(document.querySelector('.orca-pt-sidebar-top-btn, .orca-pt-titlebar-btn'))
  }
}

async function pointer(cdp, type, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
}

async function runStep(cdp, step, log) {
  if (step.wait) { await new Promise((r) => setTimeout(r, step.wait)); return }
  if (step.open) {
    const entry = await evaluate(cdp, locate, { selector: '.orca-pt-sidebar-top-btn, .orca-pt-titlebar-btn', light: true })
    if (entry.error) throw new Error(entry.error)
    const already = await evaluate(cdp, (_a, id) => Boolean(document.getElementById(id)?.shadowRoot?.querySelector('.pt-ws-page')), null)
    if (!already) { await pointer(cdp, 'mousePressed', entry.x, entry.y); await pointer(cdp, 'mouseReleased', entry.x, entry.y) }
    await new Promise((r) => setTimeout(r, 600))
    const tab = await evaluate(cdp, locate, { selector: '.pt-ws-head .pt-ws-tab', text: TAB_CAPTIONS[step.open] || step.open })
    if (!tab.error) { await pointer(cdp, 'mousePressed', tab.x, tab.y); await pointer(cdp, 'mouseReleased', tab.x, tab.y) }
    else throw new Error(tab.error)
    await new Promise((r) => setTimeout(r, 500))
    return
  }
  if (step.close) {
    if (await evaluate(cdp, status, null).then((s) => s.pageOpen)) await runStep(cdp, { click: '[aria-label="关闭工作台"]' }, log)
    return
  }
  if (step.key) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: step.key, code: step.key })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: step.key, code: step.key })
    return
  }
  if (step.measure) {
    const boxes = await evaluate(cdp, measure, { selector: step.measure, light: step.light })
    log.push({ measure: step.measure, boxes })
    if (step.assertLayout) {
      assert.ok(boxes.length, '未测量到可见元素')
      assert.equal(boxes.some((box) => box.overflowX || box.wrapped), false, '发现横向溢出或意外换行')
    }
    return
  }
  if (step.shot) {
    mkdirSync(outDir, { recursive: true })
    let clip
    if (step.selector) {
      const box = await evaluate(cdp, locate, { selector: step.selector, light: step.light })
      if (box.error) throw new Error(box.error)
      clip = { ...box.rect, scale: 1 }
    }
    const img = await cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) })
    const file = path.join(outDir, `${step.shot}.png`)
    writeFileSync(file, Buffer.from(img.data, 'base64'))
    log.push({ shot: file })
    return
  }
  const target = step.click || step.fill || step.hover
  const box = await evaluate(cdp, locate, { selector: target, text: step.text, light: step.light, within: step.within })
  if (box.error) throw new Error(box.error)
  await pointer(cdp, 'mouseMoved', box.x, box.y)
  if (step.hover) return
  await pointer(cdp, 'mousePressed', box.x, box.y)
  await pointer(cdp, 'mouseReleased', box.x, box.y)
  if (step.fill !== undefined) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, commands: ['selectAll'] })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 })
    if (!step.value) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
    }
    if (step.value) await cdp.send('Input.insertText', { text: String(step.value) })
  }
}

function storedProviderCount(name, id) {
  const storePath = path.join(orcaData, 'plugins-data', 'local.powertools', 'storage.json')
  const store = JSON.parse(readFileSync(storePath, 'utf8'))
  return Object.values(store).filter(Array.isArray).flat().filter((row) => row?.name === name || (id && row?.id === id)).length
}

async function providerSmoke(cdp, log) {
  const run = (step) => runStep(cdp, step, log)
  const name = 'Powertools 验收 ' + Date.now()
  const draft = 'powertools-unconfirmed-model'
  const cardId = () => evaluate(cdp, (name, hostId) => {
    const root = document.getElementById(hostId)?.shadowRoot
    const card = [...(root?.querySelectorAll('.pt-ws-prov-card') || [])].find((n) => n.querySelector('.pt-ws-prov-name')?.textContent === name)
    return card?.getAttribute('data-provider') || ''
  }, name)
  const formOpen = () => evaluate(cdp, (_arg, hostId) => Boolean(document.getElementById(hostId)?.shadowRoot?.querySelector('.pt-ws-prov-form')), null)
  const shot = (name) => run({ shot: name, selector: '.pt-ws-page' })
  let id = ''
  let saveAttempted = false
  let deleted = false
  async function removeFixture() {
    if (await formOpen()) await run({ click: '.pt-ws-prov-foot .pt-btn', text: '取消' })
    if (!await cardId()) await run({ open: 'providers' })
    id ||= await cardId()
    if (!id) return
    const within = '.pt-ws-prov-card[data-provider="' + id + '"]'
    const confirm = await evaluate(cdp, locate, { selector: '.pt-ws-confirm button', text: '确认删除', within })
    if (confirm.error) await run({ click: '.pt-ws-confirm button', text: '删除', within })
    await run({ click: '.pt-ws-confirm button', text: '确认删除', within })
    await run({ wait: 1000 })
    deleted = !await cardId() && storedProviderCount(name, id) === 0
  }
  await run({ open: 'providers' })
  assert.equal(await formOpen(), false, '请先结束当前供应商编辑，再运行验收')
  assert.equal(storedProviderCount(name), 0)
  try {
    await run({ click: 'button', text: '添加供应商' })
    await run({ fill: 'input[aria-label="搜索预设"]', value: '自定义' })
    await shot('providers-filtered')
    await run({ click: '.pt-ws-preset', text: '自定义供应商' })
    await run({ fill: 'input[aria-label="名称"]', value: name })
    await run({ fill: 'input[aria-label="接口地址"]', value: 'https://fixture.invalid/v1' })
    await run({ click: '.pt-ws-select-trigger', text: 'OpenAI 兼容' })
    await shot('providers-protocol')
    await run({ key: 'Escape' })
    await run({ measure: '.pt-ws-prov-form, .pt-ws-select-label, .pt-ws-select-chevron, .pt-ws-prov-foot .pt-btn', assertLayout: true })
    saveAttempted = true
    await run({ click: '.pt-ws-prov-foot .pt-btn-primary', text: '保存' })
    await run({ wait: 1000 })
    id = await cardId()
    assert.ok(id, '保存后供应商应出现在列表')
    assert.equal(storedProviderCount(name, id), 1, '应恰有一条持久化记录')
    log.push({ providerCreated: true, persistedCount: 1, withoutKey: true, directSave: true })
    await shot('providers-saved')
    await run({ click: 'button', text: '编辑', within: '.pt-ws-prov-card[data-provider="' + id + '"]' })
    await run({ click: '.pt-ws-prov-form .pt-ws-summary' })
    await run({ fill: 'input[aria-label="手动添加模型"]', value: draft })
    await run({ close: true })
    await run({ open: 'providers' })
    const restored = await evaluate(cdp, (value, hostId) => document.getElementById(hostId)?.shadowRoot?.querySelector('input[aria-label="手动添加模型"]')?.value === value, draft)
    assert.equal(restored, true, '关闭重开应保留未确认模型')
    log.push({ unconfirmedModelRestored: true })
    await shot('providers-draft-restored')
  } finally {
    if (saveAttempted) {
      await removeFixture()
      if (!deleted) await removeFixture()
      assert.equal(deleted, true, '验收供应商清理失败：' + name)
      log.push({ providerDeleted: true, visibleCount: 0, persistedCount: 0 })
      await shot('providers-cleaned')
    } else if (await formOpen()) {
      await run({ click: '.pt-ws-prov-foot .pt-btn', text: '取消' })
    }
  }
}

async function readBundleEvidence(cdp) {
  await cdp.send('Runtime.enable')
  await cdp.send('Debugger.enable')
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const bundle = await loadEnhancerScriptBundle()
  const sourceSha256 = hashEnhancerBundle(bundle)
  for (const context of cdp.contexts.values()) {
    if (context.name !== 'orca-powertools' || context.auxData?.frameId !== frameTree.frame.id) continue
    const live = await evaluate(cdp, () => ({
      reviewRules: typeof globalThis.__orcaPtReviewTargets?.eligible === 'function',
      providerForm: typeof globalThis.__orcaPtWsProviderForm?.renderEditor === 'function',
      draftFeedback: globalThis.__orcaPtCopy?.provider?.savedWithDraft === '已保存，当前草稿仍有未保存修改'
    }), null, context.id)
    if (!live.providerForm) continue
    const matches = []
    for (const script of cdp.scripts.values()) {
      if (script.executionContextId !== context.id || script.length < 10000) continue
      const { scriptSource = '' } = await cdp.send('Debugger.getScriptSource', { scriptId: script.scriptId })
      const liveBundle = extractLiveEnhancerBundle(scriptSource)
      if (!liveBundle) continue
      matches.push({ scriptId: Number(script.scriptId) || 0, liveSha256: hashEnhancerBundle(liveBundle) })
    }
    if (matches.length) {
      const latest = matches.sort((a, b) => b.scriptId - a.scriptId)[0]
      return { ...live, sourceSha256, liveSha256: latest.liveSha256, match: sourceSha256 === latest.liveSha256 }
    }
    return { ...live, sourceSha256, match: false }
  }
  return null
}

function matrixFixtures() {
  const now = Date.now()
  const date = new Date(now)
  const ymd = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
  const usageRow = { ymd, provider: '验收账号', model: 'fixture-model', requests: 2, success: 2, errors: 0, errorTracked: 2,
    inputTokens: 450, outputTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 0, cacheUnknown: 0, costUsd: null, pricedRequests: 0,
    speedOutputTokens: 110, speedMs: 2500, peakTps: 48 }
  const window = { label: '周限额', windowKind: 'weekly', remainingPercent: 0, tone: 'danger', resetsAt: now + 7200000 }
  const quota = { id: 'qa', name: '验收账号', kind: 'windows', source: 'custom-api', active: true, windows: [window] }
  const review = { id: 'matrix-review', scope: 'diff', workspaceId: 'matrix', summary: '已发现一条边界遗漏', status: 'completed', verdict: 'NEEDS_CHANGES',
    round: 1, maxRounds: 2, reviewSessionId: 'matrix-review-chat', originSessionId: 'closed', createdAt: now,
    findings: [{ id: 'R1-05', title: '检查无效投递目标', severity: 'P1', file: 'src/review-targets.ts', line: 11 }] }
  const agent = (sessionId, title, extra = {}) => ({ kind: 'chat', canSendMain: true, isWorker: false, workspaceId: 'matrix', sessionId, title, ...extra })
  const agents = [agent('candidate-1', '验收主对话甲'), agent('candidate-2', '验收主对话乙'), agent('candidate-x', '跨工作区候选', { workspaceId: 'other' })]
  const base = { workspace: { displayName: '验收工作区', workspaceId: 'matrix' }, settings: DEFAULT_SETTINGS, cdp: { connected: true },
    agents: [], reviews: [], providers: [], telemetry: { quotas: [], usage: { rows: [], health: [] } } }
  const populated = { ...base, agents, reviews: [review], telemetry: { quotas: [quota], usage: { rows: [usageRow], health: [] } } }
  const zero = { ...populated, telemetry: { quotas: [quota], usage: { health: [], rows: [{ ...usageRow, requests: 0, success: 0, errorTracked: 0,
    inputTokens: 0, outputTokens: 0, speedOutputTokens: 0, speedMs: 0, peakTps: 0 }] } } }
  return { empty: base, populated, zero, single: { ...populated, agents: agents.slice(0, 1) }, noTarget: { ...populated, agents: agents.slice(2) },
    running: { ...populated, reviews: [{ ...review, status: 'running', verdict: 'PENDING', findings: [], summary: '' }] } }
}

async function renderMatrix(cdp, log) {
  const run = (step) => runStep(cdp, step, log)
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'powertools-verification' })
  const inFixture = (fn, arg) => evaluate(cdp, fn, arg, executionContextId)
  const fixtures = matrixFixtures()
  await run({ close: true })
  try {
    const expression = await loadEnhancerScriptBundle()
    const compiled = await cdp.send('Runtime.evaluate', { expression, contextId: executionContextId })
    assert.equal(compiled.exceptionDetails, undefined, '验收隔离世界脚本加载失败')
    await inFixture((fixtures, hostId) => {
      const shadow = document.getElementById(hostId).shadowRoot
      const state = { fixtures, list: [], lastSend: '', refresh: null, name: 'empty' }
      state.host = { ensureShadow: () => shadow, getConfig: () => fixtures.empty.settings, applyConfigLocal() {},
        async callHost(op, payload) {
          if (op === 'getFullState') return fixtures[state.name]
          if (op === 'telemetry.refresh') return new Promise((resolve) => { state.refresh = () => resolve(fixtures[state.name]) })
          if (op === 'review.sendToMain') state.lastSend = payload.sessionId
          return { ok: true }
        } }
      globalThis.__ptVerification = state
    }, fixtures)
    const open = (tab, name, options) => inFixture(async ({ tab, name, options }) => {
      const state = globalThis.__ptVerification
      state.name = name
      await globalThis.__orcaPtWorkspace.openPage(tab, state.host, options)
    }, { tab, name, options })
    const shot = (name) => run({ shot: 'matrix-' + name, selector: '.pt-ws-page' })
    const assertText = async (text) => assert.equal(await inFixture((text, id) => document.getElementById(id).shadowRoot.querySelector('.pt-ws-panel')?.textContent.includes(text), text), true, text)
    const layout = async () => run({ measure: '.pt-ws-page, .pt-ws-scroll, .pt-ws-tab, .pt-ws-select-label, .pt-ws-select-chevron', assertLayout: true })
    const assertSend = async (disabled, reason = '') => {
      const state = await inFixture((_arg, id) => [...document.getElementById(id).shadowRoot.querySelectorAll('.pt-ws-panel button')]
        .find((button) => button.textContent === '发回主对话')?.disabled)
      assert.equal(state, disabled)
      if (reason) await assertText(reason)
    }
    await open('overview', 'empty')
    await assertText('暂无用量数据')
    await layout()
    await shot('overview-empty')
    await open('overview', 'zero')
    await assertText('未知')
    await layout()
    await shot('overview-zero')
    await open('overview', 'populated')
    await run({ click: '.pt-ws-select-trigger', text: '本轮周限额内' })
    const scroll = await evaluate(cdp, measure, { selector: '.pt-ws-scroll' })
    assert.equal(scroll[0].scrollable, true)
    await shot('overview-filter')
    await run({ key: 'Escape' })
    await open('quotas', 'empty')
    await assertText('还没有额度数据')
    await layout()
    await shot('quotas-empty')
    await open('quotas', 'zero')
    await assertText('剩余 0.0%')
    await layout()
    await shot('quotas-zero')
    const selector = '.pt-ws-panel button'
    const box = () => evaluate(cdp, locate, { selector, text: '刷新额度' })
    const before = await box()
    await run({ hover: selector, text: '刷新额度' })
    assert.deepEqual(await box(), before, '刷新按钮悬停不得移动')
    await run({ click: selector, text: '刷新额度' })
    assert.equal(await inFixture((_arg, id) => document.getElementById(id).shadowRoot.querySelector('.pt-ws-panel button[aria-busy="true"]')?.textContent), '刷新额度')
    await shot('quotas-busy')
    await inFixture(() => globalThis.__ptVerification.refresh())
    await open('reviews', 'empty')
    await assertText('暂无审查记录')
    await layout()
    await shot('reviews-empty')
    await open('reviews', 'running')
    await assertText('审查进行中')
    await shot('reviews-running')
    await open('reviews', 'populated')
    await assertSend(true, '请先选择目标主对话')
    await run({ click: 'input[aria-label="选择审查项：检查无效投递目标"]' })
    await run({ click: '[aria-label="目标主对话"]' })
    await assertText('验收主对话乙')
    await shot('reviews-choose')
    await run({ click: '.pt-ws-select-opt', text: '验收主对话乙' })
    await assertSend(false)
    const update = (name) => inFixture((name) => globalThis.__orcaPtWorkspace.updateSnapshot(globalThis.__ptVerification.fixtures[name]), name)
    await update('single')
    await assertSend(false)
    await run({ click: selector, text: '发回主对话' })
    assert.equal(await inFixture(() => globalThis.__ptVerification.lastSend), 'candidate-1')
    await update('noTarget')
    await assertSend(true, '当前工作区没有可接收的主对话')
    await layout()
    await shot('reviews-no-target')
    await open('providers', 'empty')
    await assertText('还没有自定义供应商')
    await layout()
    await shot('providers-empty')
    await open('settings', 'empty', { category: 'translate', action: 'manualTranslate' })
    assert.ok(!(await evaluate(cdp, locate, { selector: '[data-pt-manual-translate]' })).error, '规范打开协议应显示试译框')
    await shot('settings-translate')
    await run({ fill: 'input[aria-label="搜索设置"]', value: 'render-matrix-fixture-no-match' })
    await assertText('未找到匹配的设置项')
    const emptyScroll = await evaluate(cdp, measure, { selector: '.pt-ws-scroll' })
    assert.equal(emptyScroll[0].scrollable, false)
    await layout()
    await shot('settings-no-match')
    log.push({ fixtureMatrix: true, hoveredButtonStable: true, explicitReviewDestination: true, scrollbarOnDemand: true })
  } finally {
    await inFixture(() => {
      globalThis.__orcaPtWorkspace?.dispose()
      delete globalThis.__ptVerification
    })
  }
}

const cdp = await connect(readPort())
try {
  if (args.includes('--status')) {
    console.log(JSON.stringify({ ...await evaluate(cdp, status, null), sourceEvidence: await readBundleEvidence(cdp) }, null, 1))
  } else if (args.includes('--provider-smoke')) {
    const log = []
    try { await providerSmoke(cdp, log) }
    finally { console.log(JSON.stringify(log, null, 1)) }
  } else if (args.includes('--render-matrix')) {
    const log = []
    try { await renderMatrix(cdp, log) }
    finally { console.log(JSON.stringify(log, null, 1)) }
  } else {
    const stepsFile = flag('--steps')
    if (!stepsFile) throw new Error('缺少 --steps <steps.json>')
    const steps = JSON.parse(readFileSync(stepsFile, 'utf8'))
    if (!Array.isArray(steps)) throw new Error('步骤文件必须是数组')
    const log = []
    for (const step of steps) {
      try { await runStep(cdp, step, log) } catch (err) { log.push({ step, error: String(err?.message || err) }) }
    }
    console.log(JSON.stringify(log, null, 1))
    if (log.some((l) => l.error)) process.exitCode = 1
  }
} finally {
  cdp.close()
}
