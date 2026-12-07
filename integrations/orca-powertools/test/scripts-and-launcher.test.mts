import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { installPlugin } from '../scripts/install.mjs'
import { extractZipArchive, packPlugin } from '../scripts/pack.mjs'
import { resolveUninstallTarget, uninstallPlugin } from '../scripts/uninstall.mjs'
import { extractDebugPortFromArgs, mergeDebugPortArgument, scanWindowsCommandLine } from '../src/launcher-helper.ts'

test('launcher port parser handles trailing letters, escaped quotes, and install/uninstall contracts', () => {
  assert.equal(extractDebugPortFromArgs('--remote-debugging-port=9222abc'), undefined)
  assert.equal(extractDebugPortFromArgs('--remote-debugging-port=70000'), undefined)
  assert.equal(extractDebugPortFromArgs('--remote-debugging-port=0'), 0)
  assert.equal(mergeDebugPortArgument('--foo --remote-debugging-port=9222abc'), '--foo --remote-debugging-port=0')
  assert.equal(
    mergeDebugPortArgument('--user-data-dir="C:\\My  Data" --remote-debugging-port=9222abc'),
    '--user-data-dir="C:\\My  Data" --remote-debugging-port=0'
  )

  // Compound triple/consecutive quotes + unclosed quote closure + Win32 CommandLineToArgvW differential test
  assert.equal(extractDebugPortFromArgs('--name=x""" --remote-debugging-port=9222'), 9222)
  assert.equal(mergeDebugPortArgument('--name=x""" --remote-debugging-port=9222'), '--name=x""" --remote-debugging-port=9222')
  const unclosedMerged = mergeDebugPortArgument('--name="unclosed\\\\')
  assert.equal(unclosedMerged, '--name="unclosed\\\\\\\\" --remote-debugging-port=0')
  assert.equal(extractDebugPortFromArgs(unclosedMerged), 0)

  if (process.platform === 'win32') {
    const atoms = ['x', '"', '""', '"""', '""""', '\\"', '\\\\"', '\\\\\\"', ' ', '  ', '\t']
    const cases: string[] = []
    for (const a of atoms) {
      for (const b of atoms) {
        for (const c of ['', 'x', '"', '\\"']) {
          cases.push(`--foo=${a}${b}${c} --remote-debugging-port=9222`)
        }
      }
    }
    const patchCases = [
      '--name="value  ',
      '--name="value\t\t',
      '  --remote-debugging-port=9222 --name="value  ',
      '--remote-debugging-port=bad --name="value  ',
      '--name="value \\\\  ',
      '--name="value  \\\\',
      '   "   ',
      '--foo=""',
      '--user-data-dir="C:\\My  Data" --remote-debugging-port=9222abc'
    ]
    const patchedList = patchCases.map((raw) => mergeDebugPortArgument(raw))
    for (const patched of patchedList) {
      const port = extractDebugPortFromArgs(patched)
      assert.equal(typeof port === 'number' && port >= 0 && port <= 65535, true, `Missing port after patch: ${patched}`)
    }

    const ps = [
      'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public static class WinCmdT{[DllImport("shell32.dll",SetLastError=true,CharSet=CharSet.Unicode)]static extern IntPtr CommandLineToArgvW(string c,out int n);[DllImport("kernel32.dll")]static extern IntPtr LocalFree(IntPtr h);public static string[] Parse(string c){int n;var p=CommandLineToArgvW(c,out n);var r=new string[n];for(int i=0;i<n;i++)r[i]=Marshal.PtrToStringUni(Marshal.ReadIntPtr(p,i*IntPtr.Size));LocalFree(p);return r;}}\';',
      '$in = [Console]::In.ReadToEnd() | ConvertFrom-Json;',
      '$list = [System.Collections.Generic.List[string[]]]::new();',
      'foreach ($t in $in) { $list.Add([WinCmdT]::Parse("orca.exe " + $t)) };',
      'ConvertTo-Json -InputObject $list -Compress -Depth 5'
    ].join('\n')
    const rawJson = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      input: JSON.stringify([...cases, ...patchCases, ...patchedList]),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    })
    const expectedAll = JSON.parse(rawJson) as string[][]
    assert.equal(expectedAll.length, cases.length + patchCases.length * 2)
    for (let i = 0; i < cases.length; i += 1) {
      const winTail = expectedAll[i].slice(1)
      const jsTail = scanWindowsCommandLine(cases[i]).spans.map((s) => s.unquoted)
      assert.deepEqual(jsTail, winTail, `Mismatch on Windows commandline case: ${cases[i]}`)
    }
    const stripPortArgs = (argv: string[]): string[] => {
      const out: string[] = []
      for (let i = 0; i < argv.length; i += 1) {
        if (/^--remote-debugging-port=/.test(argv[i])) continue
        if (argv[i] === '--remote-debugging-port') {
          i += 1
          continue
        }
        out.push(argv[i])
      }
      return out
    }
    for (let i = 0; i < patchCases.length; i += 1) {
      const origNonPort = stripPortArgs(expectedAll[cases.length + i].slice(1))
      const patchedNonPort = stripPortArgs(expectedAll[cases.length + patchCases.length + i].slice(1))
      assert.deepEqual(patchedNonPort, origNonPort, `mergeDebugPortArgument corrupted args on: ${patchCases[i]}`)
    }
  }

  assert.throws(() => resolveUninstallTarget(''), /APPDATA/)
  assert.throws(() => resolveUninstallTarget('relative/appdata'), /APPDATA/)

  const appRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-install-'))
  try {
    const existingPlugin = path.join(appRoot, 'orca', 'plugins', 'local.powertools')
    mkdirSync(existingPlugin, { recursive: true })
    writeFileSync(path.join(existingPlugin, 'marker.txt'), 'keep', 'utf8')

    const dry = installPlugin({ apply: false, appData: appRoot, localAppData: '' })
    assert.equal(dry.ok, true)
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    assert.throws(
      () => installPlugin({ apply: true, appData: appRoot, orcaCliPath: path.join(appRoot, 'no-such-orca.exe') }),
      /未找到可用的 Orca CLI/
    )
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    const fakeCliPath = path.join(appRoot, 'fake-orca-cli.exe')
    writeFileSync(fakeCliPath, 'stub', 'utf8')

    // String ok: "false" on plugin list OR plugin uninstall MUST fail closed and preserve targetDir
    assert.throws(
      () =>
        uninstallPlugin({
          apply: true,
          appData: appRoot,
          orcaCliPath: fakeCliPath,
          runCli: () => JSON.stringify({ ok: 'false', result: { plugins: [] } })
        }),
      /未返回有效结构化列表/
    )
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    assert.throws(
      () =>
        uninstallPlugin({
          apply: true,
          appData: appRoot,
          orcaCliPath: fakeCliPath,
          runCli: (_bin, args) => {
            assert.equal(args.includes('--environment') && args.includes('local'), true)
            if (args[1] === 'list') return JSON.stringify({ ok: true, result: { plugins: [{ pluginKey: 'local.powertools' }] } })
            return JSON.stringify({ ok: 'false', result: { pluginKey: 'local.powertools' } })
          }
        }),
      /保留原目录/
    )
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    assert.throws(
      () =>
        uninstallPlugin({
          apply: true,
          appData: appRoot,
          orcaCliPath: fakeCliPath,
          runCli: (_bin, args) => {
            if (args[1] === 'list') return JSON.stringify({ ok: true, result: { plugins: [{ pluginKey: 'local.powertools' }] } })
            return JSON.stringify({ ok: false, error: { code: 'unknown_error', message: 'unknown failure' } })
          }
        }),
      /保留原目录/
    )
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    // Post-deploy inspect failure during install MUST roll back existing backup
    assert.throws(() =>
      installPlugin({
        apply: true,
        appData: appRoot,
        orcaCliPath: fakeCliPath,
        runCli: (_bin, args) => {
          if (args[1] === 'validate') return JSON.stringify({ ok: true, result: { valid: true } })
          return JSON.stringify({ ok: false, result: { valid: false } })
        }
      })
    )
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    // Uninstall pins both plugin list & uninstall to `--environment local`
    const cliArgsSeen: string[][] = []
    const cleanUn = uninstallPlugin({
      apply: true,
      appData: appRoot,
      orcaCliPath: fakeCliPath,
      runCli: (_bin, args) => {
        cliArgsSeen.push(args)
        return JSON.stringify({ ok: true, result: { plugins: [] } })
      }
    })
    assert.equal(cleanUn.removed, true)
    assert.equal(cliArgsSeen[0].includes('--environment') && cliArgsSeen[0].includes('local'), true)
    assert.equal(existsSync(existingPlugin), false)

    // First-time install on clean dir MUST delete deployed target if post-deploy inspect fails
    assert.throws(() =>
      installPlugin({
        apply: true,
        appData: appRoot,
        orcaCliPath: fakeCliPath,
        runCli: (_bin, args) => {
          if (args[1] === 'validate') return JSON.stringify({ ok: true, result: { valid: true } })
          return JSON.stringify({ ok: false, result: { valid: false } })
        }
      })
    )
    assert.equal(existsSync(existingPlugin), false)

    mkdirSync(existingPlugin, { recursive: true })
    writeFileSync(path.join(existingPlugin, 'marker.txt'), 'keep', 'utf8')
    assert.throws(
      () =>
        uninstallPlugin({
          apply: true,
          appData: appRoot,
          orcaCliPath: fakeCliPath,
          runCli: () => JSON.stringify({ ok: true, result: { plugins: [{}] } })
        }),
      /无效/
    )
    assert.equal(existsSync(path.join(existingPlugin, 'marker.txt')), true)

    // Successful install includes panel.html and strips unit test files & dev pack script
    const okApp = path.join(appRoot, 'ok-app')
    const okRes = installPlugin({
      apply: true,
      appData: okApp,
      orcaCliPath: fakeCliPath,
      runCli: () => JSON.stringify({ ok: true, result: { valid: true } })
    })
    assert.equal(okRes.ok, true)
    assert.equal(existsSync(path.join(okApp, 'orca', 'plugins', 'local.powertools', 'panel.html')), true)
    assert.equal(existsSync(path.join(okApp, 'orca', 'plugins', 'local.powertools', 'src', 'worker.test.ts')), false)
    assert.equal(existsSync(path.join(okApp, 'orca', 'plugins', 'local.powertools', 'scripts', 'pack.mjs')), false)

    // packPlugin creates a clean archive rooted at orca-powertools/ without tests or pack.mjs
    const outZip = path.join(appRoot, 'out', 'release.zip')
    const extDir = path.join(appRoot, 'extracted')
    const packRes = packPlugin({ outPath: outZip, skipValidate: true })
    assert.equal(packRes.ok, true)
    assert.equal(existsSync(outZip), true)
    extractZipArchive(outZip, extDir)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'orca-plugin.json')), true)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'panel.html')), true)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'src', 'worker.ts')), true)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'injected', 'chat-enhancer.js')), true)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'scripts', 'agent-helper.mjs')), true)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'test')), false)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'src', 'worker.test.ts')), false)
    assert.equal(existsSync(path.join(extDir, 'orca-powertools', 'scripts', 'pack.mjs')), false)
  } finally {
    rmSync(appRoot, { recursive: true, force: true })
  }
})
