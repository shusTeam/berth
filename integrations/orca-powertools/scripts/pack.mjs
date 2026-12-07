#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const RUNTIME_ITEMS = ['orca-plugin.json', 'panel.html', 'tsconfig.json', 'README.md', 'src', 'injected', 'scripts']
const TEST_FILE_RE = /\.test\.(ts|mts|js|mjs)$/i
const EXCLUDED_NAMES = new Set(['pack.mjs', '.DS_Store', 'Thumbs.db'])

function isIncludedRuntimeFile(srcPath) {
  const base = path.basename(srcPath)
  if (EXCLUDED_NAMES.has(base)) return false
  if (TEST_FILE_RE.test(srcPath)) return false
  return true
}

function listFiles(dir, base = dir) {
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...listFiles(full, base))
    else out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out.sort()
}

// 运行期必须随包分发的文件：清单入口、面板入口与全部注入脚本（cdp-utils 按文件名逐个加载）。
export function requiredRuntimeFiles(sourceRoot, manifest) {
  const required = new Set(['orca-plugin.json', 'scripts/agent-helper.mjs'])
  const toPosix = (p) => p.split(path.win32.sep).join('/')
  if (typeof manifest.main === 'string' && manifest.main) required.add(toPosix(manifest.main))
  for (const panel of manifest.contributes?.panels ?? []) {
    if (typeof panel?.entry === 'string' && panel.entry) required.add(toPosix(panel.entry))
  }
  const injectedDir = path.join(sourceRoot, 'injected')
  if (existsSync(injectedDir)) {
    for (const rel of listFiles(injectedDir)) if (rel.endsWith('.js') && !TEST_FILE_RE.test(rel)) required.add(`injected/${rel}`)
  }
  return [...required].sort()
}

// 解压结果必须与「源目录按同一过滤规则应得的文件集」逐一相等，且不含测试文件、包含全部必需文件。
export function verifyPackagedLayout(extractedDir, sourceRoot, manifest) {
  const actual = listFiles(extractedDir)
  const expected = []
  for (const item of RUNTIME_ITEMS) {
    const srcPath = path.join(sourceRoot, item)
    if (!existsSync(srcPath)) continue
    if (statSync(srcPath).isDirectory()) {
      for (const rel of listFiles(srcPath)) if (isIncludedRuntimeFile(path.join(srcPath, rel))) expected.push(`${item}/${rel}`)
    } else if (isIncludedRuntimeFile(srcPath)) {
      expected.push(item)
    }
  }
  expected.sort()
  const missing = expected.filter((f) => !actual.includes(f))
  const extra = actual.filter((f) => !expected.includes(f))
  const tests = actual.filter((f) => TEST_FILE_RE.test(f))
  const missingRequired = requiredRuntimeFiles(sourceRoot, manifest).filter((f) => !actual.includes(f))
  if (missing.length || extra.length || tests.length || missingRequired.length) {
    throw new Error(`压缩包文件集校验失败: 缺少 [${[...missing, ...missingRequired].join(', ')}]，多出 [${extra.join(', ')}]，测试文件 [${tests.join(', ')}]`)
  }
  return actual.length
}

function resolveOrcaCli(explicitPath, localAppData = process.env.LOCALAPPDATA || '') {
  if (explicitPath) return explicitPath
  if (process.platform === 'win32' && localAppData) {
    const candidate = path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

function runOrcaJson(cliBin, args) {
  const stdout = execFileSync(cliBin, args, { encoding: 'utf8', windowsHide: true })
  return JSON.parse(stdout)
}

function createZipArchive(stageRoot, zipOut) {
  mkdirSync(path.dirname(zipOut), { recursive: true })
  if (existsSync(zipOut)) rmSync(zipOut, { force: true })
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '$root = [System.IO.Path]::GetFullPath($env:PACK_STAGE_ROOT).TrimEnd("\\", "/")',
      '$prefixLen = $root.Length + 1',
      '$zip = [System.IO.Compression.ZipFile]::Open($env:PACK_ZIP_OUT, [System.IO.Compression.ZipArchiveMode]::Create)',
      'try {',
      '  foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File) {',
      '    $rel = $f.FullName.Substring($prefixLen).Replace("\\", "/")',
      '    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal)',
      '  }',
      '} finally { $zip.Dispose() }'
    ].join('\n')
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PACK_STAGE_ROOT: stageRoot, PACK_ZIP_OUT: zipOut }
    })
    return
  }
  execFileSync('zip', ['-r', '-q', zipOut, 'orca-powertools'], {
    cwd: stageRoot,
    encoding: 'utf8'
  })
}

export function extractZipArchive(zipPath, destDir) {
  mkdirSync(destDir, { recursive: true })
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:PACK_ZIP_OUT, $env:PACK_EXTRACT_DIR)'
    ].join('\n')
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, PACK_ZIP_OUT: zipPath, PACK_EXTRACT_DIR: destDir }
    })
    return
  }
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { encoding: 'utf8' })
}

export function packPlugin(opts = {}) {
  const sourceRoot = opts.sourceRoot ? path.resolve(opts.sourceRoot) : PLUGIN_ROOT
  const manifestPath = path.join(sourceRoot, 'orca-plugin.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const id = String(manifest.id || 'powertools').trim() || 'powertools'
  const version = String(manifest.version || '0.1.0').trim() || '0.1.0'
  const zipPath = opts.outPath
    ? path.resolve(opts.outPath)
    : path.join(sourceRoot, 'dist', `orca-${id}-v${version}.zip`)
  const cliBin = resolveOrcaCli(opts.orcaCliPath)

  const stageRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-pack-stage-'))
  const verifyRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-pack-verify-'))
  try {
    const stagePluginDir = path.join(stageRoot, 'orca-powertools')
    mkdirSync(stagePluginDir, { recursive: true })
    for (const item of RUNTIME_ITEMS) {
      const srcPath = path.join(sourceRoot, item)
      if (!existsSync(srcPath)) continue
      cpSync(srcPath, path.join(stagePluginDir, item), { recursive: true, filter: isIncludedRuntimeFile })
    }

    let contentHash = null
    let consentFingerprint = null
    if (!opts.skipValidate) {
      const val = runOrcaJson(cliBin, ['plugin', 'validate', stagePluginDir, '--json'])
      if (val?.ok !== true || val?.result?.valid !== true) {
        throw new Error('暂存目录未通过 orca plugin validate 校验')
      }
      const insp = runOrcaJson(cliBin, ['plugin', 'inspect', stagePluginDir, '--json'])
      if (insp?.ok !== true || insp?.result?.valid !== true) {
        throw new Error('暂存目录未通过 orca plugin inspect 校验')
      }
      contentHash = insp.result.contentHash ?? insp.result.plugin?.contentHash ?? null
      consentFingerprint = insp.result.plugin?.consentFingerprint ?? null
    }

    createZipArchive(stageRoot, zipPath)
    extractZipArchive(zipPath, verifyRoot)
    const extractedDir = path.join(verifyRoot, 'orca-powertools')
    const fileCount = verifyPackagedLayout(extractedDir, sourceRoot, manifest)

    if (!opts.skipValidate) {
      const reVal = runOrcaJson(cliBin, ['plugin', 'validate', extractedDir, '--json'])
      if (reVal?.ok !== true || reVal?.result?.valid !== true) {
        throw new Error('压缩包解压后未通过 orca plugin validate 校验')
      }
      const reChk = runOrcaJson(cliBin, ['plugin', 'check', extractedDir, '--json'])
      if (reChk?.ok !== true || reChk?.result?.valid !== true) {
        throw new Error('压缩包解压后未通过 orca plugin check 校验')
      }
      if (!contentHash) contentHash = reVal.result?.contentHash ?? null
    }

    const zipBytes = readFileSync(zipPath)
    const sha256 = createHash('sha256').update(zipBytes).digest('hex')
    const sizeBytes = statSync(zipPath).size
    return {
      ok: true,
      id,
      version,
      zipPath,
      sizeBytes,
      sha256,
      fileCount,
      contentHash,
      consentFingerprint
    }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true })
    rmSync(verifyRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      out: { type: 'string', default: '' },
      json: { type: 'boolean', default: false },
      'skip-validate': { type: 'boolean', default: false }
    },
    allowPositionals: false
  })
  try {
    const res = packPlugin({
      ...(values.out ? { outPath: values.out } : {}),
      skipValidate: Boolean(values['skip-validate'])
    })
    if (values.json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`已打包发布归档: ${res.zipPath} (${res.fileCount} 个文件, ${res.sizeBytes} 字节, sha256=${res.sha256})`)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (values.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2))
    else console.error(msg)
    process.exit(1)
  }
}
