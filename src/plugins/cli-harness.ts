import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import type { TurnRequest, TurnResult } from '../core/types.ts'

export function combinedPrompt(req: TurnRequest) {
  return req.sessionId ? req.prompt : [req.systemContext, req.prompt].filter(Boolean).join('\n\n')
}

export function harnessEnv(home = process.env.YAJI_HOME, extra?: Record<string, string>) {
  if (!home && !extra) return process.env
  const bin = home ? join(home, 'runtime/bin') : undefined
  return {
    ...process.env,
    ...(home ? { YAJI_HOME: home, PATH: bin + delimiter + (process.env.PATH ?? '') } : {}),
    ...extra,
  }
}

export function activity(req: TurnRequest, text: string) {
  const line = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim()
  const chars = [...line]
  if (line) req.onActivity?.(chars.length > 120 ? chars.slice(0, 119).join('') + '…' : line)
}

interface Reply {
  sessionId?: string
  error?: string
  delta(text: string): void
  activity(text: string): void
  complete(text: string): void
}

export async function runCli<T>(
  req: TurnRequest, command: string, args: string[],
  handle: (event: T, reply: Reply) => void, input?: string,
  extraEnv?: Record<string, string>,
): Promise<TurnResult> {
  const { signal } = req
  signal.throwIfAborted()
  const child = spawn(command, args, { cwd: req.cwd, env: harnessEnv(req.yajiHome, extraEnv) })
  const stop = () => { child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  let stderr = ''
  let streamed = ''
  let final: string | undefined
  const reply: Reply = {
    sessionId: req.sessionId,
    activity: text => activity(req, text),
    delta(text) {
      streamed += text
      req.onDelta?.(text)
    },
    complete(text) {
      if (text.startsWith(streamed) && text.length > streamed.length) req.onDelta?.(text.slice(streamed.length))
      final = text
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
    return { sessionId: reply.sessionId, text: streamed || final || '' }
  } finally {
    lines.close()
    signal.removeEventListener('abort', stop)
  }
}
