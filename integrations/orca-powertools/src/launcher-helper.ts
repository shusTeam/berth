import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { toStrictJson } from './json-safe.ts'
import type { PatchShortcutResult } from './protocol.ts'

const execFileAsync = promisify(execFile)
const BACKUP_STORAGE_KEY = 'shortcutBackupsV1'
const DEBUG_FLAG = '--remote-debugging-port=0'

export interface ShortcutInfo {
  shortcutPath: string
  targetPath: string
  arguments: string
  hasDebugPort: boolean
  configuredPort?: number
  hasInvalidPortArg?: boolean
}

export interface LauncherHelperDeps {
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
  mockMode: boolean
  log: (msg: string) => void
}

async function listLnkFilesShallow(dir: string, depth = 0, maxDepth = 2): Promise<string[]> {
  if (!dir || !existsSync(dir)) return []
  const out: string[] = []
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.lnk')) {
        if (/orca/i.test(entry.name)) out.push(full)
      } else if (entry.isDirectory() && depth < maxDepth) {
        out.push(...(await listLnkFilesShallow(full, depth + 1, maxDepth)))
      }
    }
  } catch {}
  return out
}

export function getCandidateShortcutDirs(): string[] {
  const appData = process.env.APPDATA || ''
  const userProfile = process.env.USERPROFILE || ''
  return [
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(userProfile, 'Desktop')
  ].filter(Boolean)
}

interface ArgSpan {
  start: number
  end: number
  unquoted: string
}

export function scanWindowsCommandLine(raw: string): {
  spans: ArgSpan[]
  endsInOpenQuote: boolean
  trailingBackslashesInOpenQuote: number
} {
  const spans: ArgSpan[] = []
  let i = 0
  let lastQ = 0
  let lastOpenBs = 0
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i += 1
    if (i >= raw.length) break
    const start = i
    let bcount = 0
    let qcount = 0
    let unquoted = ''
    while (i < raw.length) {
      const ch = raw[i]
      if (ch !== '"' && qcount === 2) qcount = 0
      if ((ch === ' ' || ch === '\t') && qcount === 0) {
        if (bcount > 0) {
          unquoted += '\\'.repeat(bcount)
          bcount = 0
        }
        break
      }
      if (ch === '\\') {
        bcount += 1
        i += 1
        continue
      }
      if (ch === '"') {
        unquoted += '\\'.repeat(Math.floor(bcount / 2))
        if ((bcount & 1) !== 0) {
          unquoted += '"'
          bcount = 0
        } else {
          bcount = 0
          qcount += 1
          if (qcount === 3) {
            unquoted += '"'
            qcount = 0
          }
        }
        i += 1
        continue
      }
      if (bcount > 0) {
        unquoted += '\\'.repeat(bcount)
        bcount = 0
      }
      unquoted += ch
      i += 1
    }
    lastQ = qcount
    lastOpenBs = qcount === 1 ? bcount : 0
    if (bcount > 0) unquoted += '\\'.repeat(bcount)
    spans.push({ start, end: i, unquoted })
  }
  return {
    spans,
    endsInOpenQuote: lastQ === 1,
    trailingBackslashesInOpenQuote: lastOpenBs
  }
}

function trimOuterUnquotedWhitespace(raw: string): string {
  const leadTrimmed = raw.replace(/^[ \t]+/, '')
  if (!leadTrimmed) return ''
  if (scanWindowsCommandLine(leadTrimmed).endsInOpenQuote) {
    return leadTrimmed
  }
  return leadTrimmed.replace(/[ \t]+$/, '')
}

function removeExactSpans(raw: string, spansToRemove: ArgSpan[]): string {
  const sorted = [...spansToRemove].sort((a, b) => b.start - a.start)
  let out = raw
  for (const sp of sorted) {
    let from = sp.start
    let to = sp.end
    if (from > 0 && (out[from - 1] === ' ' || out[from - 1] === '\t')) from -= 1
    else if (to < out.length && (out[to] === ' ' || out[to] === '\t')) to += 1
    out = out.slice(0, from) + out.slice(to)
  }
  return trimOuterUnquotedWhitespace(out)
}

export function inspectDebugPortArgs(rawArgs: string): {
  validPort?: number
  hasDynamicPort: boolean
  hasInvalidOrConflict: boolean
  cleanedArgsWithoutPort: string
} {
  const raw = String(rawArgs || '')
  const { spans } = scanWindowsCommandLine(raw)
  const removeSpans: ArgSpan[] = []
  const ports: number[] = []
  let hasInvalid = false

  for (let i = 0; i < spans.length; i += 1) {
    const { unquoted } = spans[i]
    const eqMatch = /^--remote-debugging-port=(.*)$/i.exec(unquoted)
    if (eqMatch) {
      removeSpans.push(spans[i])
      const val = eqMatch[1]
      if (/^(?:0|[1-9]\d{0,4})$/.test(val)) {
        const num = Number(val)
        if (Number.isInteger(num) && num >= 0 && num <= 65535) {
          ports.push(num)
          continue
        }
      }
      hasInvalid = true
      continue
    }
    if (/^--remote-debugging-port$/i.test(unquoted)) {
      removeSpans.push(spans[i])
      const nextSpan = spans[i + 1]
      const nextVal = nextSpan?.unquoted ?? ''
      if (nextSpan && /^(?:0|[1-9]\d{0,4})$/.test(nextVal)) {
        const num = Number(nextVal)
        if (Number.isInteger(num) && num >= 0 && num <= 65535) {
          removeSpans.push(nextSpan)
          ports.push(num)
          i += 1
          continue
        }
      }
      hasInvalid = true
      if (nextSpan && !nextSpan.unquoted.startsWith('-')) {
        removeSpans.push(nextSpan)
        i += 1
      }
      continue
    }
  }

  const cleanedArgsWithoutPort = removeExactSpans(raw, removeSpans)
  const distinct = Array.from(new Set(ports))
  const hasConflict = distinct.length > 1
  if (hasInvalid || hasConflict || distinct.length === 0) {
    return {
      validPort: undefined,
      hasDynamicPort: false,
      hasInvalidOrConflict: hasInvalid || hasConflict,
      cleanedArgsWithoutPort
    }
  }
  const port = distinct[0]
  return port === 0
    ? { validPort: undefined, hasDynamicPort: true, hasInvalidOrConflict: false, cleanedArgsWithoutPort }
    : { validPort: port, hasDynamicPort: false, hasInvalidOrConflict: false, cleanedArgsWithoutPort }
}

export function extractDebugPortFromArgs(rawArgs: string): number | undefined {
  const inspected = inspectDebugPortArgs(rawArgs)
  if (inspected.hasInvalidOrConflict) return undefined
  return inspected.hasDynamicPort ? 0 : inspected.validPort
}

export function mergeDebugPortArgument(existingArgs: string): string {
  const raw = String(existingArgs || '')
  const inspected = inspectDebugPortArgs(raw)
  if ((inspected.validPort !== undefined || inspected.hasDynamicPort) && !inspected.hasInvalidOrConflict) {
    return trimOuterUnquotedWhitespace(raw)
  }
  const base = inspected.cleanedArgsWithoutPort
  if (!base) return DEBUG_FLAG
  const scan = scanWindowsCommandLine(base)
  const closer = scan.endsInOpenQuote ? `${'\\'.repeat(scan.trailingBackslashesInOpenQuote)}"` : ''
  return `${base}${closer} ${DEBUG_FLAG}`
}

async function readShortcutsViaPowerShell(paths: string[]): Promise<ShortcutInfo[]> {
  if (process.platform !== 'win32' || paths.length === 0) return []
  const psScript = [
    "$ErrorActionPreference = 'Stop';",
    '$sh = New-Object -ComObject WScript.Shell;',
    '$paths = $env:ORCA_PT_SHORTCUTS -split "`n" | Where-Object { $_ -ne "" };',
    '$items = foreach ($p in $paths) {',
    '  try {',
    '    $sc = $sh.CreateShortcut($p);',
    '    [PSCustomObject]@{ shortcutPath = $p; targetPath = $sc.TargetPath; arguments = $sc.Arguments }',
    '  } catch {}',
    '};',
    '@($items) | ConvertTo-Json -Compress'
  ].join(' ')

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { env: { ...process.env, ORCA_PT_SHORTCUTS: paths.join('\n') }, timeout: 5000, windowsHide: true }
    )
    const trimmed = stdout.trim()
    if (!trimmed) return []
    const parsed = JSON.parse(trimmed) as
      | { shortcutPath: string; targetPath: string; arguments: string }
      | Array<{ shortcutPath: string; targetPath: string; arguments: string }>
    const arr = Array.isArray(parsed) ? parsed : [parsed]
    return arr
      .filter((item) => item && /[/\\]orca\.exe$/i.test(item.targetPath || ''))
      .map((item) => {
        const inspected = inspectDebugPortArgs(item.arguments || '')
        const configuredPort = inspected.hasDynamicPort ? 0 : inspected.validPort
        return {
          shortcutPath: item.shortcutPath,
          targetPath: item.targetPath,
          arguments: item.arguments || '',
          hasDebugPort: (inspected.validPort !== undefined || inspected.hasDynamicPort) && !inspected.hasInvalidOrConflict,
          configuredPort,
          hasInvalidPortArg: inspected.hasInvalidOrConflict
        }
      })
  } catch {
    return []
  }
}

async function writeShortcutArguments(
  updates: Array<{ path: string; expectedTarget: string; expectedArgs: string; nextArgs: string }>
): Promise<{ saved: string[]; failed: string[] }> {
  const psScript = [
    "$ErrorActionPreference = 'Stop';",
    '$sh = New-Object -ComObject WScript.Shell;',
    '$items = $env:ORCA_PT_PATCH | ConvertFrom-Json;',
    '$saved = @(); $failed = @();',
    'foreach ($it in @($items)) {',
    '  try {',
    '    $sc = $sh.CreateShortcut($it.path);',
    '    if ($sc.TargetPath -notmatch "(?i)[/\\\\]orca\\.exe$") { throw "目标程序不是 Orca.exe" }',
    '    if ($sc.TargetPath -ne [string]$it.expectedTarget) { throw "快捷方式目标已发生变化，已保留用户更改" }',
    '    if (([string]$sc.Arguments) -cne ([string]$it.expectedArgs)) { throw "快捷方式参数在写入前已变更，已跳过" }',
    '    $sc.Arguments = [string]$it.nextArgs;',
    '    $sc.Save();',
    '    $saved += $it.path',
    '  } catch {',
    '    $failed += ($it.path + ": " + $_.Exception.Message)',
    '  }',
    '};',
    '[PSCustomObject]@{ saved = @($saved); failed = @($failed) } | ConvertTo-Json -Compress'
  ].join(' ')

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { env: { ...process.env, ORCA_PT_PATCH: JSON.stringify(updates) }, timeout: 6000, windowsHide: true }
  )
  const parsed = JSON.parse(stdout.trim() || '{}') as { saved?: string[]; failed?: string[] }
  return {
    saved: Array.isArray(parsed.saved) ? parsed.saved : [],
    failed: Array.isArray(parsed.failed) ? parsed.failed : []
  }
}

export function createLauncherHelper(deps: LauncherHelperDeps) {
  let inspectCache: {
    at: number
    value: { patched: boolean; hasFixedPort: boolean; fixedPorts: number[]; paths: string[]; infos: ShortcutInfo[] }
  } | null = null

  async function inspectShortcuts(): Promise<{
    patched: boolean
    hasFixedPort: boolean
    fixedPorts: number[]
    paths: string[]
    infos: ShortcutInfo[]
  }> {
    if (deps.mockMode || process.platform !== 'win32') {
      return { patched: false, hasFixedPort: false, fixedPorts: [], paths: [], infos: [] }
    }
    if (inspectCache && Date.now() - inspectCache.at < 30_000) return inspectCache.value
    const candidates: string[] = []
    for (const dir of getCandidateShortcutDirs()) {
      candidates.push(...(await listLnkFilesShallow(dir)))
    }
    const infos = await readShortcutsViaPowerShell(Array.from(new Set(candidates)))
    const fixedPorts = Array.from(
      new Set(infos.map((i) => i.configuredPort).filter((p): p is number => typeof p === 'number' && p > 0))
    )
    const out = {
      patched: infos.length > 0 && infos.every((i) => i.hasDebugPort),
      hasFixedPort: fixedPorts.length > 0,
      fixedPorts,
      paths: infos.map((i) => i.shortcutPath),
      infos
    }
    inspectCache = { at: Date.now(), value: out }
    return out
  }

  async function patchShortcuts(apply = true): Promise<PatchShortcutResult> {
    inspectCache = null
    if (deps.mockMode) {
      return toStrictJson({ ok: true, patchedCount: 0, paths: [], message: '模拟模式已跳过快捷方式操作' })
    }
    if (process.platform !== 'win32') {
      return toStrictJson({ ok: false, patchedCount: 0, paths: [], message: '当前仅支持 Windows 快捷方式' })
    }

    const { infos } = await inspectShortcuts()
    if (infos.length === 0) {
      return toStrictJson({ ok: false, patchedCount: 0, paths: [], message: '未在桌面或用户开始菜单中找到 Orca 快捷方式' })
    }

    const pending = infos.filter((i) => !i.hasDebugPort)
    if (!apply || pending.length === 0) {
      return toStrictJson({
        ok: true,
        patchedCount: pending.length === 0 ? infos.length : 0,
        paths: infos.map((i) => i.shortcutPath),
        message:
          pending.length === 0
            ? `已存在调试端口参数（${infos.length} 个快捷方式），从快捷方式重启 Orca 即生效`
            : `检测到 ${pending.length} 个待补充调试参数的 Orca 快捷方式`
      })
    }

    try {
      const prevBackups =
        ((await deps.storage.get(BACKUP_STORAGE_KEY)) as Record<
          string,
          string | { targetPath: string; args: string; patchedArgs?: string }
        > | null) || {}
      for (const item of pending) {
        if (!(item.shortcutPath in prevBackups)) {
          prevBackups[item.shortcutPath] = {
            targetPath: item.targetPath,
            args: item.arguments,
            patchedArgs: mergeDebugPortArgument(item.arguments)
          }
        }
      }
      await deps.storage.set(BACKUP_STORAGE_KEY, toStrictJson(prevBackups))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      deps.log(`备份快捷方式原始参数失败，已中止写入: ${msg}`)
      return toStrictJson({ ok: false, patchedCount: 0, paths: [], message: `无法写入原始参数备份，已中止修改：${msg}` })
    }

    const updates = pending.map((item) => ({
      path: item.shortcutPath,
      expectedTarget: item.targetPath,
      expectedArgs: item.arguments,
      nextArgs: mergeDebugPortArgument(item.arguments)
    }))

    try {
      const { saved, failed } = await writeShortcutArguments(updates)
      const ok = saved.length > 0 && failed.length === 0
      return toStrictJson({
        ok,
        patchedCount: saved.length,
        paths: saved,
        ...(failed.length > 0 ? { failedPaths: failed } : {}),
        message:
          failed.length === 0
            ? `已为 ${saved.length} 个 Orca 快捷方式补充 --remote-debugging-port=0，重启后生效`
            : `成功 ${saved.length} 个，跳过/失败 ${failed.length} 个（未破坏用户更改）`
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return toStrictJson({ ok: false, patchedCount: 0, paths: [], message: `快捷方式写入失败：${msg}` })
    }
  }

  async function restoreShortcuts(): Promise<PatchShortcutResult> {
    inspectCache = null
    if (deps.mockMode || process.platform !== 'win32') {
      return toStrictJson({ ok: true, patchedCount: 0, paths: [], message: '模拟模式已跳过恢复' })
    }
    const backups =
      ((await deps.storage.get(BACKUP_STORAGE_KEY)) as Record<
        string,
        string | { targetPath: string; args: string; patchedArgs?: string }
      > | null) || {}
    const userDirs = getCandidateShortcutDirs().map((d) => path.resolve(d).toLowerCase())
    const currentInfos = await inspectShortcuts()
    const infoByPath = new Map(currentInfos.infos.map((i) => [i.shortcutPath, i]))

    const updates: Array<{ path: string; expectedTarget: string; expectedArgs: string; nextArgs: string }> = []
    for (const [p, rawVal] of Object.entries(backups)) {
      if (!existsSync(p)) continue
      const inUserDir = userDirs.some((d) => path.resolve(p).toLowerCase().startsWith(d + path.sep))
      const cur = infoByPath.get(p)
      if (!inUserDir || !cur) continue
      const rec = typeof rawVal === 'string' ? { targetPath: cur.targetPath, args: rawVal } : rawVal
      const expectedPatched = rec.patchedArgs || mergeDebugPortArgument(rec.args)
      if (cur.targetPath !== rec.targetPath || cur.arguments !== expectedPatched) continue
      updates.push({
        path: p,
        expectedTarget: rec.targetPath,
        expectedArgs: cur.arguments,
        nextArgs: rec.args
      })
    }

    if (updates.length === 0) {
      return toStrictJson({ ok: false, patchedCount: 0, paths: [], message: '没有匹配插件补丁且未被用户改动的快捷方式可恢复' })
    }

    try {
      const { saved, failed } = await writeShortcutArguments(updates)
      return toStrictJson({
        ok: saved.length > 0 && failed.length === 0,
        patchedCount: saved.length,
        paths: saved,
        ...(failed.length > 0 ? { failedPaths: failed } : {}),
        message:
          failed.length === 0
            ? `已将 ${saved.length} 个快捷方式参数恢复为备份值`
            : `恢复成功 ${saved.length} 个，跳过/失败 ${failed.length} 个`
      })
    } catch (err) {
      return toStrictJson({
        ok: false,
        patchedCount: 0,
        paths: [],
        message: `恢复快捷方式失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }

  return { inspectShortcuts, patchShortcuts, restoreShortcuts }
}
