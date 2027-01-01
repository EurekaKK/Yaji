import { randomUUID } from 'node:crypto'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse, stringify } from 'smol-toml'
import type { TurnRequest, YajiPlugin } from '../core/types.ts'
import { combinedPrompt, runCli } from './cli-harness.ts'

interface CodexEvent {
  type: string
  thread_id?: string
  item?: { type: string; text?: string; phase?: string; command?: string; tool?: string }
  delta?: string | { text?: string }
  text?: string
  error?: { message: string }
}

function collectSkillFiles(dir: string, out: Set<string>, depth = 0, visited = new Set<string>()) {
  if (depth > 4 || !existsSync(dir)) return
  let real: string
  try { real = realpathSync(dir) } catch { return }
  if (visited.has(real)) return
  visited.add(real)
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.name === 'SKILL.md') {
      out.add(full)
      try { out.add(realpathSync(full)) } catch {}
    } else if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory())) {
      collectSkillFiles(full, out, depth + 1, visited)
    }
  }
}

export function prepareCodexHome(home: string, cwd: string) {
  const codexHome = join(home, 'runtime', 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  const sourceHome = process.env.CODEX_HOME || join(homedir(), '.codex')
  if (sourceHome !== codexHome) {
    const sourceAuth = join(sourceHome, 'auth.json')
    const targetAuth = join(codexHome, 'auth.json')
    if (existsSync(sourceAuth) && !lstatSync(targetAuth, { throwIfNoEntry: false })) {
      try { symlinkSync(sourceAuth, targetAuth) } catch {
        try { copyFileSync(sourceAuth, targetAuth) } catch {}
      }
    }
  }

  const disabled = new Set<string>()
  collectSkillFiles(join(homedir(), '.agents', 'skills'), disabled)
  collectSkillFiles(join(codexHome, 'skills'), disabled)
  let dir = resolve(cwd)
  for (;;) {
    collectSkillFiles(join(dir, '.agents', 'skills'), disabled)
    collectSkillFiles(join(dir, '.codex', 'skills'), disabled)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  // Pre-seed bundled .system skill paths before Codex extracts them on first run.
  const sourceSystem = join(sourceHome, 'skills', '.system')
  if (existsSync(sourceSystem)) {
    const roots = new Set([codexHome])
    try { roots.add(realpathSync(codexHome)) } catch {}
    try {
      for (const entry of readdirSync(sourceSystem, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        for (const root of roots) disabled.add(join(root, 'skills', '.system', entry.name, 'SKILL.md'))
      }
    } catch {}
  }

  const configPath = join(codexHome, 'config.toml')
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  if (existing) {
    try {
      const prev = parse(existing) as { skills?: { config?: { path?: string; enabled?: boolean }[] } }
      for (const item of prev.skills?.config ?? []) {
        if (item.path && item.enabled === false && (existsSync(item.path) || /[\\/]skills[\\/]\.system[\\/]/.test(item.path))) {
          disabled.add(item.path)
        }
      }
    } catch {}
  }

  // Preserve host provider/MCP settings while stripping host skills, plugins and hooks.
  const base: Record<string, unknown> = {}
  const sourceConfig = join(sourceHome, 'config.toml')
  if (sourceHome !== codexHome && existsSync(sourceConfig)) {
    try {
      Object.assign(base, parse(readFileSync(sourceConfig, 'utf8')))
      delete base.skills
      delete base.plugins
      delete base.hooks
    } catch {}
  }
  if (disabled.size) {
    base.skills = { config: [...disabled].sort().map(path => ({ path, enabled: false })) }
  }
  const next = Object.keys(base).length ? stringify(base) + '\n' : ''
  if (next !== existing) {
    const temp = join(codexHome, `.config.${process.pid}.${randomUUID().slice(0, 8)}.toml`)
    writeFileSync(temp, next, { mode: 0o600 })
    renameSync(temp, configPath)
  }
  return codexHome
}

function sendTurn(home: string, req: TurnRequest) {
  const { command = 'codex', model, effort, permission = 'full', extra_args = [] } = req.config
  const codexHome = prepareCodexHome(req.yajiHome ?? home, req.cwd)
  const args = ['exec']
  if (req.sessionId) args.push('resume', req.sessionId)
  args.push('--json', '--skip-git-repo-check')
  if (model) args.push('-m', model)
  if (effort) args.push('--effort', effort)
  if (permission === 'full') args.push('--dangerously-bypass-approvals-and-sandbox')
  else if (permission === 'workspace-write' || permission === 'read-only') args.push('--sandbox', permission)
  for (const file of req.attachments) {
    if (file.mime.startsWith('image/')) args.push('-i', file.absolutePath)
  }
  args.push(...extra_args, '-')
  return runCli<CodexEvent>(req, command || 'codex', args, (event, reply) => {
    const { type, item, delta } = event
    if (type === 'thread.started') reply.sessionId = event.thread_id
    if (type === 'turn.failed') reply.error = event.error?.message || 'turn failed'
    if (type === 'item.started' && item) {
      if (item.type === 'command_execution' && item.command) {
        const command = item.command.replace(/^\S*sh -l?c '([\s\S]*)'$/, '$1')
        reply.activity(`running ${command}`)
      } else if (item.type === 'tool_call' && item.tool) reply.activity(`using ${item.tool}`)
      else if (item.type === 'reasoning') reply.activity('thinking…')
    }
    if (type === 'item.completed' && item?.phase === 'commentary' && item.text) reply.activity(item.text)
    if (type === 'agent_message_delta' || (type === 'item.delta' && (!item || item.type === 'agent_message'))) {
      const text = typeof delta === 'string' ? delta : delta?.text ?? event.text
      if (text) reply.delta(text)
    }
    if (type === 'item.completed' && item?.type === 'agent_message' && item.text && item.phase !== 'commentary') {
      reply.complete(item.text)
    }
  }, combinedPrompt(req), { CODEX_HOME: codexHome })
}

export function codexPlugin(home: string): YajiPlugin {
  return {
    name: 'harness-codex',
    setup(host) { host.registerHarness({ name: 'codex', sendTurn: req => sendTurn(home, req) }) },
  }
}
