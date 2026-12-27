import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { TurnRequest, TurnResult, YajiPlugin } from '../core/types.ts'
import { harnessEnv } from './cli-harness.ts'

const worker = fileURLToPath(new URL('./scripted-worker.ts', import.meta.url))

async function sendTurn(home: string, req: TurnRequest): Promise<TurnResult> {
  const { signal, onDelta, onActivity, onHistory, ...input } = req
  signal.throwIfAborted()
  const child = spawn(process.execPath, [worker, ...req.config.extra_args ?? []], {
    cwd: req.cwd, env: harnessEnv(home),
  })
  const stop = () => { child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  let stderr = ''
  let result: TurnResult | undefined
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdin.on('error', error => { stderr += error.message })
  const output = createInterface({ input: child.stdout })
  output.on('line', line => {
    if (signal.aborted) return
    const event = JSON.parse(line)
    if (event.type === 'delta') onDelta?.(event.chunk)
    if (event.type === 'activity') onActivity?.(event.text)
    if (event.type === 'history') onHistory?.(event.from, event.to)
    if (event.type === 'result') result = event.result
  })
  try {
    const closed = once(child, 'close')
    child.stdin.end(JSON.stringify(input) + '\n')
    const [code] = await closed
    signal.throwIfAborted()
    if (code !== 0 || !result) throw new Error(stderr || `Scripted worker exited with code ${code}`)
    return result
  } finally {
    signal.removeEventListener('abort', stop)
    output.close()
  }
}

export function scripted(home: string): YajiPlugin {
  return {
    name: 'harness-scripted',
    setup(host) {
      host.registerHarness({ name: 'scripted', sendTurn: req => sendTurn(home, req) })
    },
  }
}
