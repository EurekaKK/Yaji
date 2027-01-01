import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { spawnTarget } from '../core/proc.ts'
import type { TurnRequest, TurnResult, YajiPlugin } from '../core/types.ts'
import { activity, combinedPrompt, harnessEnv } from './cli-harness.ts'
import { agyOverflow } from './harness-agy.ts'

interface Result {
  agentInfo?: { name: string }
  agentCapabilities?: {
    loadSession?: boolean
    sessionCapabilities?: { resume?: object; load?: object }
    promptCapabilities?: { image?: boolean; audio?: boolean }
  }
  sessionId?: string
  configOptions?: { id: string; category?: string; currentValue?: unknown; options?: { value: string; name?: string }[] }[]
  models?: { currentModelId: string }
  stopReason?: string
}

interface Update {
  sessionUpdate: string
  content?: { type: string; text?: string }
  status?: string
  title?: string
  name?: string
  args?: Record<string, string>
  rawInput?: Record<string, string>
}

interface Frame {
  id?: number | string
  method?: string
  result?: Result
  error?: { message: string }
  params?: {
    sessionId: string
    update?: Update
    options?: { kind: string; optionId: string }[]
  }
}

function connect(command: string, args: string[], cwd: string, home: string | undefined, remove: () => void) {
  const env = harnessEnv(home)
  const target = spawnTarget(command, args, { cwd, env })
  const child = spawn(target.command, target.args, { cwd, env, shell: target.shell })
  const pending = new Map<number, PromiseWithResolvers<Result>>()
  const sessions = new Set<string>()
  const sessionModels = new Map<string, string>()
  const active = new Map<string, { req: TurnRequest; text: string; needsBreak: boolean }>()
  let nextId = 0
  let failure: Error | undefined
  let stderr = ''
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))

  function fail(error: Error) {
    if (failure) return
    failure = error
    remove()
    for (const call of pending.values()) call.reject(error)
    pending.clear()
  }
  async function dispose() {
    fail(new Error(`${command} ACP disposed`))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    try { await closed } finally { clearTimeout(timer) }
  }
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-2048) })
  child.once('error', fail)
  child.once('exit', (code, signal) => fail(new Error(`${command} ACP exited (${signal ?? code}) ${stderr.trim()}`)))
  child.stdin.on('error', error => { fail(error); void dispose() })

  function write(frame: object) {
    if (!failure) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  function call(method: string, params: object) {
    if (failure) throw failure
    const id = ++nextId
    const request = Promise.withResolvers<Result>()
    pending.set(id, request)
    write({ id, method, params })
    return request.promise
  }
  function receive({ id, result, error, method, params }: Frame) {
    if (!method && typeof id === 'number') {
      const request = pending.get(id)
      pending.delete(id)
      if (error) request?.reject(new Error(`${command} ACP: ${error.message}`))
      else request?.resolve(result ?? {})
      return
    }
    const turn = params && active.get(params.sessionId)
    if (id !== undefined) {
      if (method !== 'session/request_permission') {
        write({ id, error: { code: -32601, message: 'Method not found' } })
        return
      }
      const allow = turn?.req.config.permission === 'full' && !turn.req.signal.aborted &&
        params?.options?.find(o => o.kind === 'allow_always' || o.kind === 'allow_once')
      const outcome = allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
      write({ id, result: { outcome } })
      return
    }
    const update = params?.update
    if (method !== 'session/update' || !turn || turn.req.signal.aborted || !update) return
    const { req } = turn
    const { sessionUpdate, content, status, name, title } = update
    if (sessionUpdate === 'agent_message_chunk' && content?.type === 'text' && content.text) {
      let text = content.text
      if (turn.needsBreak && turn.text) {
        const sep = turn.text.endsWith('\n\n') || text.startsWith('\n\n') ? ''
          : turn.text.endsWith('\n') || text.startsWith('\n') ? '\n' : '\n\n'
        if (sep) text = sep + text
      }
      turn.needsBreak = false
      turn.text += text
      req.onDelta?.(text)
    } else if (sessionUpdate === 'agent_thought_chunk') {
      if (turn.text) turn.needsBreak = true
      activity(req, 'thinking…')
    } else if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
      if (turn.text) turn.needsBreak = true
      if (status === 'in_progress') {
        const input = update.args ?? update.rawInput ?? {}
        const cmd = input.CommandLine ?? input.command
        const path = input.Path ?? input.path
        activity(req, cmd ? `running ${cmd}` : [name ?? title ?? 'tool', path].filter(Boolean).join(' '))
      }
    }
  }
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', line => {
    if (!line.trim() || failure) return
    try { receive(JSON.parse(line)) } catch (error) {
      fail(new Error(`${command} ACP: ${error}`))
      void dispose()
    }
  })

  const ready = call('initialize', {
    protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'yaji', version: '0.1.0' },
  })
  ready.catch(() => { if (!failure) void dispose() })

  async function open(req: TurnRequest, caps: Result['agentCapabilities']) {
    const { sessionId, config } = req
    if (sessionId && sessions.has(sessionId)) return sessionId
    const params = { cwd, mcpServers: [], sessionId }
    const method = !sessionId ? 'session/new' : caps?.sessionCapabilities?.resume ? 'session/resume'
      : caps?.loadSession || caps?.sessionCapabilities?.load ? 'session/load' : undefined
    if (!method) throw new Error(`${command} ACP cannot restore sessions. Use /reset ${req.botName ?? req.botId}.`)
    const info = await call(method, params)
    const id = sessionId ?? info.sessionId
    if (!id) throw new Error(`${command} ACP: missing sessionId`)
    let options = info.configOptions
    let resolvedModel = info.models?.currentModelId
      || (typeof options?.find(o => o.category === 'model' || o.id === 'model')?.currentValue === 'string'
        ? String(options.find(o => o.category === 'model' || o.id === 'model')!.currentValue)
        : undefined)
    const modeValue = config.permission && config.permission !== 'full' ? config.permission : undefined
    for (const [category, value] of [['model', config.model], ['thought_level', config.effort], ['mode', modeValue]]) {
      if (!value) continue
      req.signal.throwIfAborted()
      const option = options?.find(o => o.category === category || o.id === category)
      if (option) {
        if (option.currentValue === value) continue
        if (category === 'mode' && option.options?.length && !option.options.some(o => o.value === value)) continue
        const updated = await call('session/set_config_option', { sessionId: id, configId: option.id, value })
        options = updated.configOptions ?? options
        if (category === 'model') resolvedModel = value
      } else if (category === 'model' && info.models && info.models.currentModelId !== value) {
        await call('session/set_model', { sessionId: id, modelId: value })
        resolvedModel = value
      }
    }
    if (resolvedModel) sessionModels.set(id, resolvedModel)
    sessions.add(id)
    return id
  }

  async function sendTurn(req: TurnRequest): Promise<TurnResult> {
    const { signal } = req
    let sessionId: string | undefined
    let timer: NodeJS.Timeout | undefined
    const cancel = () => {
      if (sessionId) write({ method: 'session/cancel', params: { sessionId } })
      timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const { agentCapabilities: caps, agentInfo } = await ready
      signal.throwIfAborted()
      sessionId = await open(req, caps)
      signal.throwIfAborted()
      const text = combinedPrompt(req)
      using overflow = agentInfo?.name === 'Antigravity ACP Server' ? agyOverflow(text) : undefined
      const prompt: object[] = [{ type: 'text', text: overflow?.text ?? text }]
      for (const file of req.attachments) {
        const type = file.mime.split('/')[0]
        if ((type === 'image' || type === 'audio') && caps?.promptCapabilities?.[type]) {
          prompt.push({ type, mimeType: file.mime, data: readFileSync(file.absolutePath, 'base64') })
        }
      }
      // Replayed session/load history must never enter the next reply.
      const turn = { req, text: '', needsBreak: false }
      active.set(sessionId, turn)
      const { stopReason } = await call('session/prompt', { sessionId, prompt })
      const resolvedModel = sessionModels.get(sessionId)
      return {
        sessionId,
        text: turn.text,
        ...(resolvedModel ? { resolvedModel } : {}),
        aborted: signal.aborted || stopReason === 'cancelled',
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (sessionId) active.delete(sessionId)
    }
  }
  return { sendTurn, dispose }
}

export function acpArgs(command: string, extraArgs: string[], home?: string, permission?: string) {
  let args = [...extraArgs]
  const name = basename(command.replaceAll('\\', '/')).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
  if (name !== 'agy' || args[0] !== 'acp') return args
  const hasFlag = (names: string[]) => args.some(arg => names.some(name => arg === name || arg.startsWith(name + '=')))
  if (permission === 'full') {
    if (!hasFlag(['--dangerously-skip-permissions'])) args.push('--dangerously-skip-permissions')
  } else if (permission) {
    args = args.filter(arg => arg !== '--dangerously-skip-permissions')
  }
  if (!hasFlag(['--include-default-customizations'])) args.push('--include-default-customizations=false')
  if (home && !hasFlag(['--gemini-dir', '--gemini_dir'])) {
    const empty = join(home, 'runtime', 'agy-empty-gemini')
    mkdirSync(empty, { recursive: true })
    args.push('--gemini-dir', empty)
  }
  return args
}

export const acpPlugin: YajiPlugin = {
  name: 'harness-acp',
  setup(host) {
    const pool = new Map<string, ReturnType<typeof connect>>()
    host.registerHarness({
      name: 'acp',
      async sendTurn(req) {
        req.signal.throwIfAborted()
        const { command, extra_args = [], permission } = req.config
        if (!command) throw new Error('ACP requires a command')
        const args = acpArgs(command, extra_args, req.yajiHome, permission)
        const key = JSON.stringify([command, args, req.cwd, req.yajiHome])
        let connection = pool.get(key)
        if (!connection) {
          connection = connect(command, args, req.cwd, req.yajiHome, () => pool.delete(key))
          pool.set(key, connection)
        }
        return connection.sendTurn(req)
      },
      async dispose() {
        await Promise.all([...pool.values()].map(connection => connection.dispose()))
      },
    })
  },
}
