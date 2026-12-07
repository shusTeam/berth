#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const args = new Set(process.argv.slice(2))
const wantJson = args.has('--json')
const applyMode = args.has('--apply')

export function resolveInstallPaths(appDataEnv = process.env.APPDATA || '', localAppDataEnv = process.env.LOCALAPPDATA || '') {
  if (!appDataEnv || !path.isAbsolute(appDataEnv)) {
    throw new Error('缺少有效的绝对路径 APPDATA 环境变量')
  }
  const pluginsRoot = path.resolve(appDataEnv, 'orca', 'plugins')
  const targetDir = path.resolve(pluginsRoot, 'local.powertools')
  const rel = path.relative(pluginsRoot, targetDir)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(targetDir) !== pluginsRoot) {
    throw new Error('安装目标目录越出受允许的 Orca 插件目录')
  }
  const suffix = `${process.pid}-${Date.now()}`
  const stagingDir = path.resolve(pluginsRoot, `.staging-local.powertools-${suffix}`)
  const backupDir = path.resolve(pluginsRoot, `.backup-local.powertools-${suffix}`)
  const orcaCli = localAppDataEnv
    ? path.join(localAppDataEnv, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    : ''
  return { pluginsRoot, targetDir, stagingDir, backupDir, orcaCli }
}

function finish(payload, exitCode = 0) {
  if (wantJson) {
    console.log(JSON.stringify(payload, null, 2))
  } else {
    console.log(payload.message)
    if (payload.nextSteps) {
      for (const s of payload.nextSteps) console.log(`- ${s}`)
    }
  }
  process.exit(exitCode)
}

export function installPlugin({
  apply = false,
  appData = process.env.APPDATA || '',
  localAppData = process.env.LOCALAPPDATA || '',
  sourceRoot = PLUGIN_ROOT,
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
  const paths = resolveInstallPaths(appData, localAppData)
  const orcaCli = orcaCliPath !== undefined ? orcaCliPath : paths.orcaCli

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      sourceDir: sourceRoot,
      targetDir: paths.targetDir,
      message: `干跑检查通过：准备暂存校验并部署 Berth Powertools 到 ${paths.targetDir}`,
      nextSteps: [
        `运行 node "${path.join(sourceRoot, 'scripts', 'install.mjs')}" --apply 校验并复制文件`,
        `确认权限后执行: "${orcaCli || 'orca.exe'}" plugin install "${paths.targetDir}" --environment local`
      ]
    }
  }

  if (!orcaCli || !existsSync(orcaCli)) {
    throw new Error('未找到可用的 Orca CLI (resources/bin/orca.exe)，拒绝跳过校验直接替换已安装目录')
  }

  mkdirSync(paths.pluginsRoot, { recursive: true })
  rmSync(paths.stagingDir, { recursive: true, force: true })
  mkdirSync(paths.stagingDir, { recursive: true })

  let validation = null
  let movedExistingToBackup = false
  let deployedTarget = false

  try {
    const runtimeFilter = (src) => !/\.test\.(ts|mts|js|mjs)$/i.test(src) && path.basename(src) !== 'pack.mjs'
    for (const item of ['orca-plugin.json', 'panel.html', 'tsconfig.json', 'README.md', 'src', 'injected', 'scripts']) {
      const srcPath = path.join(sourceRoot, item)
      if (existsSync(srcPath)) {
        cpSync(srcPath, path.join(paths.stagingDir, item), { recursive: true, filter: runtimeFilter })
      }
    }

    const out = execCli(orcaCli, ['plugin', 'validate', paths.stagingDir, '--json'])
    validation = JSON.parse(out)
    if (validation?.ok !== true || validation?.result?.valid !== true) {
      throw new Error('Orca plugin validate 校验未通过')
    }

    if (existsSync(paths.targetDir)) {
      renameSync(paths.targetDir, paths.backupDir)
      movedExistingToBackup = true
    }

    renameSync(paths.stagingDir, paths.targetDir)
    deployedTarget = true

    let inspectInfo = null
    const inspectOut = execCli(orcaCli, ['plugin', 'inspect', paths.targetDir, '--json'])
    inspectInfo = JSON.parse(inspectOut || '{}')
    if (inspectInfo?.ok !== true || inspectInfo?.result?.valid !== true) {
      throw new Error('部署后 Orca plugin inspect 校验未通过，已回滚原版本')
    }

    if (movedExistingToBackup && existsSync(paths.backupDir)) {
      rmSync(paths.backupDir, { recursive: true, force: true })
    }

    return {
      ok: true,
      dryRun: false,
      sourceDir: sourceRoot,
      targetDir: paths.targetDir,
      validation,
      inspectInfo,
      agentHelperPath: path.join(paths.targetDir, 'scripts', 'agent-helper.mjs'),
      message: `已通过暂存校验与部署检查并部署至 ${paths.targetDir}`,
      nextSteps: [
        `查看权限清单与指纹: "${orcaCli}" plugin inspect "${paths.targetDir}" --json`,
        `确认权限后执行正式安装: "${orcaCli}" plugin install "${paths.targetDir}" --environment local`
      ]
    }
  } catch (err) {
    if (movedExistingToBackup && existsSync(paths.backupDir)) {
      try {
        if (existsSync(paths.targetDir)) rmSync(paths.targetDir, { recursive: true, force: true })
        renameSync(paths.backupDir, paths.targetDir)
      } catch {}
    } else if (deployedTarget && existsSync(paths.targetDir)) {
      try {
        rmSync(paths.targetDir, { recursive: true, force: true })
      } catch {}
    }
    throw err
  } finally {
    rmSync(paths.stagingDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    finish(installPlugin({ apply: applyMode }))
  } catch (err) {
    finish({ ok: false, message: err instanceof Error ? err.message : String(err) }, 1)
  }
}
