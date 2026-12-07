import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SELF_NAME = path.basename(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCAN_DIRS = ['src', 'injected', 'scripts', 'test']
const SCAN_FILES = ['README.md', 'orca-plugin.json', 'panel.html']

const FORBIDDEN_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'personal-username', re: /\bauthw\b/i },
  { label: 'personal-claude-repo', re: /develop[\\/]claude/i },
  { label: 'personal-skills-dir', re: /\.agents[\\/]skills/i },
  { label: 'personal-skill-trace-first', re: /\btrace-first\b/i },
  { label: 'personal-skill-lane-acceptance', re: /\blane-acceptance\b/i },
  { label: 'personal-skill-verify-ledger', re: /\bverify-ledger\b/i },
  { label: 'personal-mcp-memory', re: /\bmagpie-memory\b/i }
]

function walkTextFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.orca') continue
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkTextFiles(full, out)
    else if (/\.(?:ts|mts|js|mjs|css|html|json|md)$/i.test(ent.name) && ent.name !== SELF_NAME) out.push(full)
  }
}

test('orca-powertools stays free of personal paths and personal workflow coupling', () => {
  const targets: string[] = []
  for (const d of SCAN_DIRS) walkTextFiles(path.join(PLUGIN_ROOT, d), targets)
  for (const f of SCAN_FILES) {
    const p = path.join(PLUGIN_ROOT, f)
    if (existsSync(p)) targets.push(p)
  }

  const hits: string[] = []
  for (const file of targets) {
    const content = readFileSync(file, 'utf8')
    const rel = path.relative(PLUGIN_ROOT, file).replace(/\\/g, '/')
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.re.test(content)) hits.push(`${rel} matched ${rule.label}`)
    }
  }
  assert.deepEqual(hits, [])
})
