import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { buildWorkspacePrelude, WORKSPACE_PAGE_MODULES } from '../src/cdp-utils.ts'

// 供应商页交互：用最小 DOM 桩驱动注入脚本，断言可见反馈与发出的载荷。
const injected = new URL('../injected/', import.meta.url)
const modules = ['chat-styles', ...WORKSPACE_PAGE_MODULES]
type Ev = { type: string; key?: string; target?: Node; preventDefault?: () => void }

class Node {
  className = ''
  children: Node[] = []
  parentElement: Node | null = null
  attributes = new Map<string, string>()
  listeners = new Map<string, ((event: Ev) => unknown)[]>()
  style = Object.assign(new Map<string, string>(), { setProperty(this: Map<string, string>, k: string, v: string) { this.set(k, v) } })
  value = ''
  hidden = false
  disabled = false
  scrollTop = 0
  offsetLeft = 3
  offsetTop = 3
  offsetWidth = 37
  offsetHeight = 25
  private text = ''
  readonly nodeName: string
  constructor(nodeName: string) { this.nodeName = nodeName }
  get tagName() { return this.nodeName.toUpperCase() }
  get firstElementChild() { return this.children[0] || null }
  get isConnected(): boolean { return this.nodeName === 'document' || !!this.parentElement?.isConnected }
  get textContent(): string { return this.text + this.children.map((node) => node.textContent).join('') }
  set textContent(value: string) { this.replaceChildren(); this.text = value }
  append(...nodes: Node[]) { for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node) } }
  remove() { const list = this.parentElement?.children; if (list) list.splice(list.indexOf(this), 1); this.parentElement = null }
  replaceChildren(...nodes: Node[]) { for (const node of [...this.children]) node.remove(); this.text = ''; this.append(...nodes) }
  contains(other?: Node): boolean { return this === other || this.children.some((node) => node.contains(other)) }
  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)) }
  getAttribute(key: string) { return this.attributes.get(key) ?? null }
  removeAttribute(key: string) { this.attributes.delete(key) }
  getBoundingClientRect() { return { left: 0, right: 0, width: 0, height: 0 } }
  focus() {}
  blur() {}
  addEventListener(type: string, cb: (event: Ev) => unknown) { this.listeners.set(type, [...(this.listeners.get(type) || []), cb]) }
  removeEventListener(type: string, cb: (event: Ev) => unknown) { this.listeners.set(type, (this.listeners.get(type) || []).filter((item) => item !== cb)) }
  closest(selector: string): Node | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null }
  matches(selector: string) {
    return selector.split(',').some((part) => {
      const tag = /^[a-z][a-z-]*/i.exec(part.trim())?.[0]
      if (tag && this.nodeName !== tag) return false
      for (const [, cls] of part.matchAll(/\.([\w-]+)/g)) if (!this.className.split(' ').includes(cls)) return false
      for (const [, key, value] of part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        if (!this.attributes.has(key) || value !== undefined && this.getAttribute(key) !== value) return false
      }
      return true
    })
  }
  querySelectorAll(selector: string): Node[] { return this.children.flatMap((node) => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]) }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null }
  dispatchEvent(event: Ev) { return this.emit(event.type, event) }
  emit(type: string, extra: Partial<Ev> = {}) { return Promise.all((this.listeners.get(type) || []).map((cb) => cb({ type, target: this, ...extra }))) }
  click() { return this.disabled ? Promise.resolve([]) : this.emit('click') }
}

type Provider = { id: string; name: string; protocol: string; baseUrl: string; enabled: boolean; models: string[]; hasApiKey: boolean; updatedAt: number }
type Reply = Record<string, unknown>

function harness(initial: Provider[] = []) {
  const document = Object.assign(new Node('document'), { body: new Node('body'), hidden: false, activeElement: null as Node | null })
  const shadow = Object.assign(new Node('shadow'), { activeElement: null as Node | null })
  document.append(document.body)
  document.body.append(shadow)
  const context = vm.createContext({ document: Object.assign(document, { createElement: (tag: string) => new Node(tag), createElementNS: (_: string, tag: string) => new Node(tag) }),
    URL, window: Object.assign(new Node('window'), { innerWidth: 1399 }), Event: class { type: string; constructor(type: string) { this.type = type } },
    requestAnimationFrame: (cb: () => void) => { queueMicrotask(cb); return 1 }, cancelAnimationFrame() {} })
  vm.runInContext(buildWorkspacePrelude(), context)
  for (const name of modules) vm.runInContext(readFileSync(new URL(name + '.js', injected), 'utf8'), context, { filename: name + '.js' })
  let providers = initial
  const calls: [string, Reply][] = []
  const pending = new Map<string, PromiseWithResolvers<Reply>[]>()
  const replies: Record<string, (payload: Reply) => Reply> = {}
  const host = { ensureShadow: () => shadow, getConfig: () => ({ ...DEFAULT_SETTINGS }), applyConfigLocal() {},
    async callHost(op: string, payload: Reply) {
      calls.push([op, payload])
      if (op === 'getFullState') return { settings: { ...DEFAULT_SETTINGS }, workspace: {}, cdp: {}, providers, telemetry: { quotas: [] } }
      if (pending.has(op)) { const deferred = Promise.withResolvers<Reply>(); pending.get(op)!.push(deferred); return deferred.promise }
      if (replies[op]) return replies[op](payload)
      return { ok: true }
    } }
  const all = (label: string) => shadow.querySelectorAll('button').filter((node) => node.textContent === label || node.getAttribute('aria-label') === label)
  const button = (label: string) => { const node = all(label).find((item) => !item.hidden); assert.ok(node, label); return node }
  const input = (label: string) => { const node = shadow.querySelectorAll('input').find((item) => item.getAttribute('aria-label') === label); assert.ok(node, label); return node }
  const type = async (label: string, value: string) => { const node = input(label); node.value = value; await node.emit('input') }
  const toast = () => shadow.querySelectorAll('.pt-ws-toast').at(-1)?.getAttribute('data-text')
  const open = () => context.__orcaPtWorkspace.openPage('providers', host)
  return { api: context.__orcaPtWorkspace, shadow, calls, pending, replies, all, button, input, type, toast, open,
    setProviders: (next: Provider[]) => { providers = next }, last: (op: string) => { const hit = calls.findLast(([name]) => name === op)?.[1]; return hit && JSON.parse(JSON.stringify(hit)) as Reply } }
}

const sample = (patch: Partial<Provider> = {}): Provider => ({ id: 'api', name: '测试供应商', protocol: 'openai', baseUrl: 'https://example.test/v1',
  enabled: true, models: ['model-a'], hasApiKey: true, updatedAt: 1, ...patch })

const settle = () => new Promise(setImmediate)

async function addCustom(h: ReturnType<typeof harness>) {
  await h.button('添加供应商').click()
  await h.shadow.querySelectorAll('.pt-ws-preset').find((node) => node.textContent.startsWith('自定义'))!.click()
  await h.type('名称', '新建供应商')
  await h.type('接口地址', 'https://new.example/v1')
}

test('供应商草稿：切换 A 到 B 后丢弃 A 的获取模型和测试连接回包', async () => {
  const h = harness([sample({ id: 'a', name: 'A' }), sample({ id: 'b', name: 'B' })])
  await h.open()
  await h.all('编辑')[0].click()
  await h.shadow.querySelector('.pt-ws-summary')!.click()
  h.pending.set('providers.fetchModels', [])
  h.pending.set('providers.test', [])
  const fetching = h.button('获取模型').click()
  const testing = h.button('测试连接').click()
  await settle()
  await h.button('取消').click()
  await h.all('编辑')[1].click()
  h.pending.get('providers.fetchModels')![0].resolve({ ok: true, models: ['stale-a'] })
  h.pending.get('providers.test')![0].resolve({ ok: true, latencyMs: 1234 })
  await Promise.all([fetching, testing])
  assert.equal(h.input('名称').value, 'B')
  assert.doesNotMatch(h.shadow.textContent, /stale-a|1234/)
  await h.button('保存').click()
  assert.equal(h.last('providers.upsert')?.id, 'b')
  assert.equal(h.last('providers.upsert')?.discoveredModels, undefined)
})

for (const isNew of [false, true]) {
  test(`供应商草稿：${isNew ? '新建' : '编辑'}保存期间保留新输入，再保存复用同一条目`, async () => {
    const h = harness(isNew ? [] : [sample()])
    await h.open()
    if (isNew) await addCustom(h)
    else await h.button('编辑').click()
    h.pending.set('providers.upsert', [])
    const sending = h.button('保存').click()
    await settle()
    await h.type('名称', '保存期间的新输入')
    const saved = sample({ id: isNew ? 'created' : 'api', name: '已存名称', updatedAt: 2 })
    h.pending.get('providers.upsert')![0].resolve({ ok: true, provider: saved, providers: [saved] })
    await sending
    assert.equal(h.input('名称').value, '保存期间的新输入')
    assert.equal(h.toast(), '已保存，当前草稿仍有未保存修改')
    const again = h.button('保存').click()
    await settle()
    assert.equal(h.last('providers.upsert')?.id, saved.id)
    assert.equal(h.last('providers.upsert')?.clientRequestId, undefined)
    assert.equal(h.last('providers.upsert')?.name, '保存期间的新输入')
    h.pending.get('providers.upsert')![1].resolve({ ok: true, provider: saved, providers: [saved] })
    await again
  })
}

test('供应商草稿：关闭重开保留未确认的手动模型，回车后清空输入', async () => {
  const h = harness([sample()])
  await h.open()
  await h.button('编辑').click()
  await h.shadow.querySelector('.pt-ws-summary')!.click()
  await h.type('手动添加模型', 'unconfirmed-model')
  h.api.closePage()
  await h.open()
  assert.equal(h.input('手动添加模型').value, 'unconfirmed-model')
  await h.input('手动添加模型').emit('keydown', { key: 'Enter' })
  assert.equal(h.input('手动添加模型').value, '')
  assert.match(h.shadow.textContent, /unconfirmed-model/)
})

test('供应商草稿：改输入后忽略在途的字段错误、连接测试和模型结果', async () => {
  const h = harness([sample()])
  await h.open()
  await h.button('编辑').click()
  await h.shadow.querySelector('.pt-ws-summary')!.click()
  for (const op of ['providers.upsert', 'providers.test', 'providers.fetchModels']) h.pending.set(op, [])
  const running = ['保存', '测试连接', '获取模型'].map((label) => h.button(label).click())
  await settle()
  await h.type('手动添加模型', 'updated-model')
  h.pending.get('providers.upsert')![0].resolve({ ok: false, field: 'baseUrl', error: '过期错误' })
  h.pending.get('providers.test')![0].resolve({ ok: true, latencyMs: 9876 })
  h.pending.get('providers.fetchModels')![0].resolve({ ok: true, models: ['stale-model'] })
  await Promise.all(running)
  assert.equal(h.shadow.querySelector('.pt-ws-field-error'), null)
  assert.doesNotMatch(h.shadow.textContent, /9876|stale-model/)
  assert.equal(h.input('手动添加模型').value, 'updated-model')
})

test('清除已存密钥：确认期间防重入，失败与未证实的回执均不报成功', async () => {
  const h = harness([sample()])
  await h.open()
  await h.button('编辑').click()
  await h.shadow.querySelector('.pt-ws-summary')!.click()
  h.pending.set('providers.upsert', [])
  for (const [index, response, feedback] of [
    [0, { ok: false, error: '密钥库不可用' }, '密钥库不可用'],
    [1, { ok: true, provider: sample() }, '清除密钥失败'],
    [2, { ok: true, provider: sample({ hasApiKey: false }), providers: [sample({ hasApiKey: false })] }, '已清除已存密钥']
  ] as const) {
    await h.button('清除已存密钥').click()
    const confirm = h.button('确认清除密钥')
    const pending = confirm.click()
    await settle()
    assert.equal(confirm.getAttribute('aria-busy'), 'true')
    await confirm.click()
    assert.equal(h.pending.get('providers.upsert')!.length, index + 1)
    h.pending.get('providers.upsert')![index].resolve(response)
    await pending
    assert.equal(h.toast(), feedback)
  }
})

test('空态从预设进入表单，预设只填空字段，不获取模型也能直接保存', async () => {
  const h = harness()
  await h.open()
  assert.match(h.shadow.textContent, /还没有自定义供应商/)
  await h.button('添加供应商').click()
  assert.match(h.shadow.textContent, /选择供应商类型/)
  assert.match(h.shadow.textContent, /中转平台/)
  await h.type('搜索预设', 'openrouter')
  assert.doesNotMatch(h.shadow.textContent, /DeepSeek/)
  await h.shadow.querySelectorAll('button').find((node) => node.className === 'pt-ws-preset' && node.textContent.startsWith('OpenRouter'))!.click()
  assert.equal(h.input('名称').value, 'OpenRouter')
  assert.match(h.shadow.textContent, /获取模型时请求 https:\/\/openrouter\.ai\/api\/v1\/models/)
  await h.type('名称', '我的路由')
  await h.button('返回预设').click()
  await h.type('搜索预设', '')
  await h.shadow.querySelectorAll('button').find((node) => node.className === 'pt-ws-preset' && node.textContent.startsWith('DeepSeek'))!.click()
  assert.equal(h.input('名称').value, '我的路由')
  assert.equal(h.input('接口地址').value, 'https://openrouter.ai/api/v1')
  await h.type('名称', '')
  assert.equal(h.button('保存').disabled, true)
  assert.match(h.shadow.textContent, /还需填写名称/)
  await h.type('名称', '我的路由')
  await h.type('API 密钥', 'sk-fixture')
  h.replies['providers.upsert'] = (payload) => ({ ok: true, provider: { ...sample({ id: 'p1', name: String(payload.name) }) }, providers: [sample({ id: 'p1', name: String(payload.name), updatedAt: 2 })] })
  await h.button('保存').click()
  const saved = h.last('providers.upsert')!
  assert.equal(typeof saved.clientRequestId, 'string')
  assert.deepEqual([saved.name, saved.protocol, saved.baseUrl, saved.apiKey, saved.id], ['我的路由', 'openai', 'https://openrouter.ai/api/v1', 'sk-fixture', undefined])
  assert.equal(h.calls.some(([op]) => op === 'providers.fetchModels'), false)
  assert.equal(h.toast(), '已保存供应商')
  assert.equal(h.shadow.querySelector('.pt-ws-prov-card')?.getAttribute('data-flash'), '1')
  assert.match(h.shadow.textContent, /我的路由/)
})

test('保存进行中重开工作台，按钮恢复可用且重试复用同一提交标识', async () => {
  const h = harness()
  await h.open()
  await h.button('添加供应商').click()
  await h.shadow.querySelectorAll('button').find((node) => node.className === 'pt-ws-preset' && node.textContent.startsWith('自定义'))!.click()
  await h.type('名称', '慢接口')
  await h.type('接口地址', 'https://api.anthropic.example')
  assert.match(h.shadow.textContent, /获取模型时请求 https:\/\/api\.anthropic\.example\/v1\/models/)
  h.pending.set('providers.upsert', [])
  const first = h.button('保存').click()
  await new Promise(setImmediate)
  assert.equal(h.button('保存').getAttribute('aria-busy'), 'true')
  h.api.closePage()
  await h.open()
  const retry = h.button('保存')
  assert.equal(retry.disabled, false)
  assert.equal(retry.getAttribute('aria-busy'), null)
  const second = retry.click()
  await new Promise(setImmediate)
  const sent = h.calls.filter(([op]) => op === 'providers.upsert').map(([, payload]) => payload)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].clientRequestId, sent[1].clientRequestId)
  assert.equal(sent[1].protocol, 'anthropic')
  for (const deferred of h.pending.get('providers.upsert')!) deferred.resolve({ ok: false, error: '连接超时', field: 'baseUrl' })
  await Promise.all([first, second])
  await new Promise(setImmediate)
  assert.equal(h.shadow.querySelector('.pt-ws-field-error')?.textContent, '连接超时')
  assert.equal(h.button('保存').disabled, false)
})

test('删除正在编辑的供应商会关闭编辑视图', async () => {
  const h = harness([sample()])
  await h.open()
  await h.button('编辑').click()
  assert.match(h.shadow.textContent, /编辑供应商/)
  assert.equal(h.input('API 密钥').getAttribute('aria-label'), 'API 密钥')
  h.replies['providers.delete'] = () => ({ ok: true, providers: [] })
  await h.button('删除').click()
  await h.button('确认删除').click()
  assert.doesNotMatch(h.shadow.textContent, /编辑供应商/)
  assert.match(h.shadow.textContent, /还没有自定义供应商/)
  assert.equal(h.toast(), '已删除供应商')
})

test('卡片行内测试连接、启用开关、复制、排序与导入反馈', async () => {
  const h = harness([sample(), sample({ id: 'b', name: '第二个', hasApiKey: false, updatedAt: 1 })])
  await h.open()
  assert.match(h.shadow.textContent, /已存密钥/)
  assert.match(h.shadow.textContent, /无密钥/)
  h.replies['providers.test'] = () => ({ ok: true, latencyMs: 42, modelCount: 3 })
  await h.all('测试连接')[0].click()
  assert.deepEqual(h.last('providers.test'), { id: 'api', protocol: 'openai', baseUrl: 'https://example.test/v1' })
  assert.match(h.shadow.textContent, /42 ms/)
  h.replies['providers.upsert'] = () => ({ ok: true, providers: [sample({ enabled: false, updatedAt: 3 }), sample({ id: 'b', name: '第二个' })] })
  await h.button('启用 测试供应商').click()
  assert.equal(h.last('providers.upsert')?.enabled, false)
  assert.equal(h.button('启用 测试供应商').getAttribute('aria-checked'), 'false')
  h.replies['providers.reorder'] = (payload) => ({ ok: true, providers: (payload.ids as string[]).map((id) => id === 'b' ? sample({ id: 'b', name: '第二个' }) : sample()) })
  await h.all('拖动排序，或用上下方向键移动')[0].emit('keydown', { key: 'ArrowDown', preventDefault() {} })
  await new Promise(setImmediate)
  assert.deepEqual(h.last('providers.reorder'), { ids: ['b', 'api'] })
  assert.equal(h.shadow.querySelector('.pt-ws-prov-card')?.getAttribute('data-provider'), 'b')
  h.replies['providers.importAgy'] = () => ({ ok: true, importedCount: 1, skipped: [{ name: 'Relay', reason: '已存在' }] })
  await h.button('导入 Agy').click()
  assert.equal(h.toast(), '已导入 1 个，跳过 1 个：Relay（已存在）')
  await h.all('复制为新供应商')[0].click()
  assert.equal(h.input('名称').value, '第二个 副本')
  assert.equal(h.input('API 密钥').value, '')
  assert.match(h.shadow.textContent, /添加供应商/)
})
