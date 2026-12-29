#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { activate, CLI_ERROR_EXIT_CODE, defaultHome, releaseTarget, RELOAD_EXIT_CODE } from './core/reload.ts'

const repo = resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
// Select the same channel as the CLI before resolving its snapshot.
const { values, positionals } = parseArgs({
  args, strict: false, allowPositionals: true, options: { dev: { type: 'boolean' }, cwd: { type: 'string' } },
})
if (values.dev === true) process.env.YAJI_CHANNEL = 'dev'
const home = resolve(defaultHome())
const crashWindow = Number(process.env.YAJI_CRASH_WINDOW_MS ?? 3000)
const rolledBack = new Set<string>()
let reloaded = false

async function run(dir: string) {
  const child = spawn(process.execPath, [join(dir, 'src/cli.ts'), ...args], {
    stdio: ['inherit', 'inherit', 'pipe'],
    env: { ...process.env, YAJI_SUPERVISED: '1', YAJI_RELEASE: dir, YAJI_REPO: repo,
      YAJI_RELOADED: reloaded ? '1' : undefined },
  })
  let tail = ''
  let interrupted = false
  function forward(signal: NodeJS.Signals) {
    interrupted = true
    child.kill(signal)
  }
  process.on('SIGINT', forward)
  process.on('SIGTERM', forward)
  child.stderr.setEncoding('utf8').on('data', chunk => {
    process.stderr.write(chunk)
    tail = (tail + chunk).slice(-4096)
  })
  try {
    const [code, signal] = await once(child, 'close')
    return { code: code ?? (signal === 'SIGINT' ? 130 : 1), interrupted: interrupted || signal === 'SIGINT', tail }
  } finally {
    process.off('SIGINT', forward)
    process.off('SIGTERM', forward)
  }
}

async function recordCrash(stable: string, text: string) {
  // Even the checkout's Store may be broken. Use the known-good release to append the notice.
  const { Store, spaceId } = await import(pathToFileURL(join(stable, 'src/core/store.ts')).href)
  const id = spaceId(positionals[0] === 'chat' ? join(home, 'lounge') : values.cwd ?? process.cwd())
  if (existsSync(join(home, 'spaces', id, 'space.toml'))) {
    new Store(home).appendMessage(id, { from: 'system', to: [], text })
  }
}

while (true) {
  const current = releaseTarget(home, 'current')
  const start = performance.now()
  const { code, interrupted, tail } = await run(current ?? repo)
  if (code === RELOAD_EXIT_CODE) {
    reloaded = true
    continue
  }
  if (code === CLI_ERROR_EXIT_CODE) {
    process.exitCode = 1
    break
  }
  const previous = releaseTarget(home, 'prev')
  const rejected = args.includes('self-reload') && tail.includes('yaji: preflight failed')
  if (code === 0 || interrupted || rejected || performance.now() - start >= crashWindow ||
      !current || !previous || previous === current || rolledBack.has(previous) ||
      releaseTarget(home, 'current') !== current) {
    process.exitCode = code
    break
  }
  rolledBack.add(previous)
  activate(home, previous)
  const notice = `Yaji startup crash (exit ${code}) · rollback ${basename(current)} → ${basename(previous)}`
  console.error(notice)
  await recordCrash(previous, `${notice}\n${tail.trim()}`).catch(error => console.error(error.message))
}
