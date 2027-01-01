import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { spawnTarget } from '../core/proc.ts'
import type { TurnRequest, TurnResult } from '../core/types.ts'

export function combinedPrompt(req: TurnRequest) {
  return req.sessionId ? req.prompt : [req.systemContext, req.prompt].filter(Boolean).join('\n\n')
}

export function harnessEnv(home = process.env.YAJI_HOME, extra?: Record<string, string>) {
  if (!home && !extra) return process.env
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (home) {
    const bin = join(home, 'runtime/bin')
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
    env.YAJI_HOME = home
    env[pathKey] = bin + delimiter + (env[pathKey] ?? '')
  }
  return extra ? { ...env, ...extra } : env
}

export function activity(req: TurnRequest, text: string) {
  const line = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim()
  const chars = [...line]
  if (line) req.onActivity?.(chars.length > 120 ? chars.slice(0, 119).join('') + '…' : line)
}

interface Reply {
  sessionId?: string
  model?: string
  error?: string
  delta(text: string): void
  activity(text: string): void
  complete(text: string): void
  finish?(text: string): void
}

function breakFor(emitted: string, next: string) {
  if (!emitted || !next) return ''
  if (emitted.endsWith('\n\n') || next.startsWith('\n\n')) return ''
  if (emitted.endsWith('\n') || next.startsWith('\n')) return '\n'
  return '\n\n'
}

export async function runCli<T>(
  req: TurnRequest, command: string, args: string[],
  handle: (event: T, reply: Reply) => void, input?: string,
  extraEnv?: Record<string, string>,
): Promise<TurnResult> {
  const { signal } = req
  signal.throwIfAborted()
  const env = harnessEnv(req.yajiHome, extraEnv)
  const target = spawnTarget(command, args, { cwd: req.cwd, env })
  const child = spawn(target.command, target.args, { cwd: req.cwd, env, shell: target.shell })
  const stop = () => { child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  let stderr = ''
  let streamed = ''
  let emitted = ''
  let needsBreak = false
  function emitChunk(text: string) {
    if (!text) return
    const sep = needsBreak ? breakFor(emitted, text) : ''
    needsBreak = false
    const chunk = sep + text
    emitted += chunk
    req.onDelta?.(chunk)
  }
  const reply: Reply = {
    sessionId: req.sessionId,
    activity(text) {
      if (emitted) needsBreak = true
      activity(req, text)
    },
    delta(text) {
      if (!text) return
      streamed += text
      emitChunk(text)
    },
    complete(text) {
      if (text) {
        if (!streamed) {
          emitChunk(text)
        } else if (text.startsWith(streamed) && text.length > streamed.length) {
          emitChunk(text.slice(streamed.length))
        }
      }
      streamed = ''
      if (emitted) needsBreak = true
    },
    finish(text) {
      if (!text) return
      if (!emitted) emitChunk(text)
      else if (streamed && text.startsWith(streamed) && text.length > streamed.length) {
        emitChunk(text.slice(streamed.length))
      }
      streamed = ''
    },
  }
  const lines = createInterface({ input: child.stdout })
  let failure: unknown
  lines.on('line', line => {
    if (signal.aborted || failure) return
    let event: T
    try { event = JSON.parse(line) } catch { return }
    try {
      if (event && typeof event === 'object') handle(event, reply)
    } catch (error) {
      failure = error
      stop()
    }
  })
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-4096) })
  child.stdin.on('error', error => { stderr += error.message })
  try {
    const closed = once(child, 'close')
    child.stdin.end(input)
    const [code, killed] = await closed
    signal.throwIfAborted()
    if (failure) throw failure
    if (code !== 0 || reply.error || !reply.sessionId) {
      const reason = reply.error || stderr.trim() || (code !== 0 ? `exit ${killed ?? code}` : 'missing session ID')
      throw new Error(`${command}: ${reason}`)
    }
    return { sessionId: reply.sessionId, text: emitted, ...(reply.model ? { resolvedModel: reply.model } : {}) }
  } finally {
    lines.close()
    signal.removeEventListener('abort', stop)
  }
}
