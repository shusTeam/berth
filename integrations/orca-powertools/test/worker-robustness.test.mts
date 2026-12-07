import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { toStrictJson } from '../src/json-safe.ts'
import { activateWithRejectionGuard, installUnhandledRejectionGuard, shouldGuardUnhandledRejections, type RejectionGuardProcess } from '../src/fire-and-forget.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')

// 历史裸调用已全部清零：新增后台调用一律改用 fireAndForget，不得往清单里加条目。键为「相对路径 + 去首尾空白的行内容」。
const PENDING_BARE_VOID_ALLOWLIST: ReadonlyArray<{ file: string; line: string }> = []

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full))
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

// 从 openIdx（指向 '('）开始做括号配对，跳过字符串、模板字面量与注释；返回匹配 ')' 之后的下标。
function skipBalanced(src: string, openIdx: number): number {
  let depth = 0
  let i = openIdx
  while (i < src.length) {
    const ch = src[i]
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) return src.length; continue }
    if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) return src.length; i += 2; continue }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      i += 1
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i += 1
        else if (quote === '`' && src[i] === '$' && src[i + 1] === '{') { i = skipBalanced(src, i + 1) - 1 }
        i += 1
      }
      i += 1
      continue
    }
    if (ch === '(' || ch === '{' || ch === '[') depth += 1
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth -= 1
      if (depth === 0) return i + 1
    }
    i += 1
  }
  return src.length
}

// 收集调用之后的方法链（.then/.catch/.finally）；以 .catch 收尾（其后只允许 .finally）才算已兜底。
function chainIsHandled(src: string, afterCall: number): boolean {
  const links: string[] = []
  let i = afterCall
  const link = /^\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/
  while (true) {
    const m = link.exec(src.slice(i, i + 200))
    if (!m) break
    links.push(m[1])
    i = skipBalanced(src, i + m[0].length - 1)
  }
  const lastCatch = links.lastIndexOf('catch')
  return lastCatch >= 0 && links.slice(lastCatch + 1).every((n) => n === 'finally')
}

export function scanBareVoidCalls(files: string[]): Array<{ file: string; line: number; text: string }> {
  const hits: Array<{ file: string; line: number; text: string }> = []
  const pattern = /\bvoid[ \t]+[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*[ \t]*\(/g
  for (const abs of files) {
    const src = readFileSync(abs, 'utf8')
    const rel = path.relative(ROOT, abs).split(path.sep).join('/')
    for (const m of src.matchAll(pattern)) {
      const openIdx = (m.index ?? 0) + m[0].length - 1
      if (chainIsHandled(src, skipBalanced(src, openIdx))) continue
      const lineNo = src.slice(0, m.index).split('\n').length
      hits.push({ file: rel, line: lineNo, text: src.split('\n')[lineNo - 1].trim() })
    }
  }
  return hits
}

test('static gate: no bare `void call(` in worker-side sources (fireAndForget required)', () => {
  const hits = scanBareVoidCalls(listSourceFiles(SRC))
  const allowed = (h: { file: string; text: string }) => PENDING_BARE_VOID_ALLOWLIST.some((a) => a.file === h.file && a.line === h.text)
  const offenders = hits.filter((h) => !allowed(h))
  assert.deepEqual(offenders.map((h) => `${h.file}:${h.line} ${h.text}`), [], '发现未兜底的裸 void 调用，请改用 fireAndForget(label, promise)')
  const stale = PENDING_BARE_VOID_ALLOWLIST.filter((a) => !hits.some((h) => h.file === a.file && h.text === a.line))
  assert.deepEqual(stale, [], '待修清单中的条目已修复，请同步从 allowlist 移除')
})

test('static gate scanner: flags bare calls, accepts .catch-terminated chains', () => {
  const sample = [
    'void foo()',
    'void a.b.c(1, ")").then(() => x)',
    'void a.b(1).catch(() => undefined)',
    'void a.b(1).then(() => 1).catch((e) => log(e)).finally(() => done())',
    'void a.b(1).catch(() => 1).then(() => 2)',
    'const t: () => void = () => {}'
  ].join('\n')
  const file = path.join(ROOT, 'test', '__virtual__.ts')
  const hits: number[] = []
  const pattern = /\bvoid[ \t]+[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*[ \t]*\(/g
  for (const m of sample.matchAll(pattern)) {
    if (!chainIsHandled(sample, skipBalanced(sample, (m.index ?? 0) + m[0].length - 1))) hits.push(sample.slice(0, m.index).split('\n').length)
  }
  assert.deepEqual(hits, [1, 2, 5])
  assert.ok(file)
})

test('worker.ts wires fireAndForget logger and has no `.catch(() => undefined)` swallowing on background pushes', () => {
  const src = readFileSync(path.join(SRC, 'worker.ts'), 'utf8')
  assert.match(src, /setFireAndForgetLogger\(\(m\) => orca\.log\(m\)\)/)
  assert.match(src, /installUnhandledRejectionGuard\(/)
  assert.match(src, /finally\s*\{[\s\S]*?restoreRejectionGuard\(\)/)
  assert.doesNotMatch(src, /pushFullState\(false\)\.catch\(\(\) => undefined\)/)
})

function makeFakeProcess(): RejectionGuardProcess & EventEmitter {
  return new EventEmitter() as RejectionGuardProcess & EventEmitter
}

test('Worker 启动失败且清理抛错时恢复宿主拒绝监听并保留启动异常', async () => {
  const proc = makeFakeProcess()
  const hostListener = () => {}
  proc.on('unhandledRejection', hostListener)
  const restore = installUnhandledRejectionGuard(() => {}, proc)
  await assert.rejects(activateWithRejectionGuard(async () => { throw new Error('启动失败') },
    async () => { throw new Error('停止失败') }, restore), /启动失败/)
  assert.deepEqual(proc.listeners('unhandledRejection'), [hostListener])
})

test('unhandledRejection guard: replaces host exit listener with log-only handler and restores it', () => {
  const proc = makeFakeProcess()
  const exits: number[] = []
  const hostListener = () => { exits.push(1) }
  proc.on('unhandledRejection', hostListener)
  const logs: string[] = []
  const restore = installUnhandledRejectionGuard((m) => logs.push(m), proc)
  assert.equal(proc.listeners('unhandledRejection').includes(hostListener), false)
  proc.emit('unhandledRejection', new Error('boom'), Promise.resolve())
  proc.emit('unhandledRejection', 'plain-reason', Promise.resolve())
  assert.deepEqual(exits, [])
  assert.equal(logs.length, 2)
  assert.match(logs[0], /boom/)
  assert.match(logs[1], /plain-reason/)
  restore()
  restore()
  assert.deepEqual(proc.listeners('unhandledRejection'), [hostListener])
  proc.emit('unhandledRejection', new Error('after'), Promise.resolve())
  assert.deepEqual(exits, [1])
})

test('unhandledRejection guard: logger failure never escapes; env gate skips node --test and opt-out', () => {
  const proc = makeFakeProcess()
  installUnhandledRejectionGuard(() => { throw new Error('log down') }, proc)
  assert.doesNotThrow(() => proc.emit('unhandledRejection', new Error('x'), Promise.resolve()))
  assert.equal(shouldGuardUnhandledRejections({ NODE_TEST_CONTEXT: 'child-v8' }), false)
  assert.equal(shouldGuardUnhandledRejections({ ORCA_PT_DISABLE_REJECTION_GUARD: '1' }), false)
  assert.equal(shouldGuardUnhandledRejections({}), true)
})

test('toStrictJson sanitizes NaN/Infinity/undefined with path logging and keeps structural errors', () => {
  const logs: string[] = []
  const out = toStrictJson({ a: 1, n: Number.NaN, nested: { i: -Infinity, u: undefined }, list: [undefined, 2, Number.NaN] }, (m) => logs.push(m))
  assert.deepEqual(out, { a: 1, n: null, nested: { i: null }, list: [null, 2, null] })
  assert.equal(logs.length, 1)
  for (const p of ['$.n(NaN)', '$.nested.i(-Infinity)', '$.list[0](undefined)', '$.list[2](NaN)']) assert.ok(logs[0].includes(p), p)
  assert.deepEqual(toStrictJson({ ok: true, skip: undefined }, (m) => logs.push(m)), { ok: true })
  assert.equal(logs.length, 1, '仅删除对象内 undefined 键不算清洗告警')
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, Number.NaN]))
  const manyLogs: string[] = []
  toStrictJson(many, (m) => manyLogs.push(m))
  assert.match(manyLogs[0], /等 12 处/)
  assert.deepEqual(toStrictJson({ v: Number.NaN }), { v: null })
  const cyc: Record<string, unknown> = {}
  cyc.self = cyc
  assert.throws(() => toStrictJson(cyc), TypeError)
  assert.throws(() => toStrictJson({ d: new Date() }), TypeError)
  const shared = { x: 1 }
  assert.deepEqual(toStrictJson({ a: shared, b: shared }), { a: { x: 1 }, b: { x: 1 } })
})

test('model catalog: CLI failure and broken catalog are negatively cached for 60s', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const { createModelCatalogService } = await import('../src/model-catalog.ts')
  const home = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-catalog-'))
  try {
    const catalog = path.join(home, '.codex', 'magpie-models.json')
    mkdirSync(path.dirname(catalog), { recursive: true })
    writeFileSync(catalog, JSON.stringify({ models: [{ slug: 'sub2api/a', display_name: 'A' }] }), 'utf8')
    let nowMs = 1_000_000
    let cliCalls = 0
    const logs: string[] = []
    const svc = createModelCatalogService({
      homeDir: home,
      now: () => nowMs,
      log: (m) => logs.push(m),
      runCliJson: async () => { cliCalls += 1; throw new Error('cli timeout') }
    })
    await svc.getCatalog(false)
    assert.equal(cliCalls, 2, '首次查询 claude 与 antigravity 各一次')
    writeFileSync(catalog, JSON.stringify({ models: [{ slug: 'sub2api/a', display_name: 'A' }, { slug: 'sub2api/b' }] }), 'utf8')
    nowMs += 5_000
    const snap2 = await svc.getCatalog(false)
    assert.equal(cliCalls, 2, '60s 内目录变化也不重跑失败的 CLI')
    assert.equal(snap2.models.length, 2)
    nowMs += 61_000
    writeFileSync(catalog, JSON.stringify({ models: [{ slug: 'sub2api/c' }] }), 'utf8')
    await svc.getCatalog(false)
    assert.equal(cliCalls, 4, '负缓存过期后重新查询')
    await svc.getCatalog(true)
    assert.equal(cliCalls, 6, '强制刷新绕过负缓存')

    writeFileSync(catalog, '{ broken json', 'utf8')
    nowMs += 1_000
    const bad1 = await svc.getCatalog(false)
    const bad2 = await svc.getCatalog(false)
    assert.equal(bad1.source, 'fallback')
    assert.equal(bad2, bad1, '同一份损坏目录复用回退快照')
    assert.equal(logs.filter((m) => m.includes('读取 Magpie 模型目录失败')).length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('pack layout self-check: rejects missing injected files and stray test files; install copies the same runtime set', async () => {
  const { cpSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } = await import('node:fs')
  const os = await import('node:os')
  const { requiredRuntimeFiles, verifyPackagedLayout } = await import('../scripts/pack.mjs')
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  const required = requiredRuntimeFiles(ROOT, manifest)
  for (const f of ['orca-plugin.json', 'src/worker.ts', 'panel.html', 'injected/workspace-ui-kit.js', 'injected/chat-enhancer.js']) assert.ok(required.includes(f), f)
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-layout-'))
  try {
    const stage = path.join(tmp, 'orca-powertools')
    mkdirSync(stage)
    const filter = (p: string) => !/\.test\.(ts|mts|js|mjs)$/i.test(p) && path.basename(p) !== 'pack.mjs'
    for (const item of ['orca-plugin.json', 'panel.html', 'tsconfig.json', 'README.md', 'src', 'injected', 'scripts']) {
      cpSync(path.join(ROOT, item), path.join(stage, item), { recursive: true, filter })
    }
    const count = verifyPackagedLayout(stage, ROOT, manifest)
    assert.ok(count > 50)
    for (const f of ['src/ui-copy.ts', 'src/fire-and-forget.ts']) assert.ok(readFileSync(path.join(stage, f), 'utf8').length > 0, f)
    writeFileSync(path.join(stage, 'src', 'stray.test.ts'), '', 'utf8')
    assert.throws(() => verifyPackagedLayout(stage, ROOT, manifest), /stray\.test\.ts/)
    unlinkSync(path.join(stage, 'src', 'stray.test.ts'))
    unlinkSync(path.join(stage, 'injected', 'workspace-ui-kit.js'))
    assert.throws(() => verifyPackagedLayout(stage, ROOT, manifest), /injected\/workspace-ui-kit\.js/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  const items = /\['orca-plugin\.json', 'panel\.html', 'tsconfig\.json', 'README\.md', 'src', 'injected', 'scripts'\]/
  assert.match(readFileSync(path.join(ROOT, 'scripts', 'pack.mjs'), 'utf8'), items)
  assert.match(readFileSync(path.join(ROOT, 'scripts', 'install.mjs'), 'utf8'), items)
})
