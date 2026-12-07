#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = new Set(process.argv.slice(2))
const wantJson = args.has('--json')
const applyMode = args.has('--apply')

export function resolveUninstallTarget(appDataEnv = process.env.APPDATA || '') {
  if (!appDataEnv || !path.isAbsolute(appDataEnv)) {
    throw new Error('缺少有效的绝对路径 APPDATA 环境变量，拒绝计算卸载目录')
  }
  const pluginsRoot = path.resolve(appDataEnv, 'orca', 'plugins')
  const targetDir = path.resolve(pluginsRoot, 'local.powertools')
  const rel = path.relative(pluginsRoot, targetDir)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(targetDir) !== pluginsRoot) {
    throw new Error('卸载目录不在合法的 Orca 插件根目录内')
  }
  return targetDir
}

export function uninstallPlugin({
  apply = false,
  appData = process.env.APPDATA || '',
  localAppData = process.env.LOCALAPPDATA || '',
  orcaCliPath,
  runCli
} = {}) {
  const execCli =
    runCli ??
    ((cli, cliArgs) =>
      execFileSync(cli, cliArgs, {
        encoding: 'utf8',
        windowsHide: true
      }))
  const targetDir = resolveUninstallTarget(appData)
  const orcaCli =
    orcaCliPath !== undefined
      ? orcaCliPath
      : localAppData
        ? path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
        : ''
  const existed = existsSync(targetDir)
  let cliUninstalled = false

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      targetDir,
      existed,
      cliUninstalled: false,
      removed: false,
      message: existed
        ? `干跑检测：将核实宿主插件清单后卸载并清理目录 ${targetDir}（加 --apply 执行）`
        : `未发现已安装目录 ${targetDir}`
    }
  }

  if (!orcaCli || !existsSync(orcaCli)) {
    throw new Error('未找到 Orca CLI (resources/bin/orca.exe)，无法核实宿主插件注册状态，已保留原目录')
  }

  let listParsed = null
  try {
    const listOut = execCli(orcaCli, ['plugin', 'list', '--environment', 'local', '--json'])
    listParsed = JSON.parse(listOut || '{}')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`查询 Orca 插件列表失败，无法确认注销状态，已保留原目录：${msg}`)
  }

  if (listParsed?.ok !== true || !Array.isArray(listParsed?.result?.plugins)) {
    throw new Error('Orca plugin list 未返回有效结构化列表，已保留原目录')
  }

  const validPluginKeyRe = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9._-]*$/i
  const validEntries = listParsed.result.plugins.every(
    (p) => p && typeof p === 'object' && typeof p.pluginKey === 'string' && validPluginKeyRe.test(p.pluginKey)
  )
  if (!validEntries) {
    throw new Error('Orca plugin list 包含格式无效的插件记录，无法确认注销状态，已保留原目录')
  }

  const isRegistered = listParsed.result.plugins.some((p) => p.pluginKey === 'local.powertools')
  if (isRegistered) {
    let unParsed = null
    try {
      const unOut = execCli(orcaCli, ['plugin', 'uninstall', 'local.powertools', '--environment', 'local', '--json'])
      unParsed = JSON.parse(unOut || '{}')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`调用 Orca 注销插件失败，已保留原目录：${msg}`)
    }
    if (unParsed?.ok !== true || unParsed?.result?.pluginKey !== 'local.powertools') {
      const msg = String(unParsed?.error?.message || '宿主拒绝卸载或未确认注销 local.powertools')
      throw new Error(`Orca 卸载插件失败，已保留原目录以防止注册表与文件不一致：${msg}`)
    }
    cliUninstalled = true
  }

  let removedDir = false
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true })
    removedDir = true
  }

  return {
    ok: true,
    dryRun: false,
    targetDir,
    existed,
    cliUninstalled,
    removed: removedDir,
    message: `卸载完成（Orca 注销: ${cliUninstalled ? '是' : '宿主未注册'}, 清理目录: ${removedDir ? '是' : '无残留'}）`
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const res = uninstallPlugin({ apply: applyMode })
    if (wantJson) console.log(JSON.stringify(res, null, 2))
    else console.log(res.message)
  } catch (err) {
    const errRes = { ok: false, message: err instanceof Error ? err.message : String(err) }
    if (wantJson) console.log(JSON.stringify(errRes, null, 2))
    else console.error(errRes.message)
    process.exit(1)
  }
}
