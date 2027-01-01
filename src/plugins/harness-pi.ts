import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TurnRequest, YajiPlugin } from '../core/types.ts'
import { runCli } from './cli-harness.ts'

interface PiEvent {
  type: string
  id?: string
  model?: string
  toolName?: string
  args?: { path?: string; command?: string }
  assistantMessageEvent?: { type: string; delta?: string }
  message?: {
    role: string
    model?: string
    content?: { type: string; text?: string }[]
    errorMessage?: string
  }
}

async function sendTurn(sessionDir: string, req: TurnRequest) {
  const { command = 'pi', model, effort, extra_args = [] } = req.config
  mkdirSync(sessionDir, { recursive: true })
  const args = ['--mode', 'json', '-p', '--no-skills', '--session-dir', sessionDir]
  if (req.sessionId) args.push('--session-id', req.sessionId)
  if (model) args.push('--model', model)
  if (effort) args.push('--thinking', effort)
  const context = req.systemContext && join(sessionDir, `${randomUUID()}.md`)
  try {
    if (context && req.systemContext) {
      writeFileSync(context, req.systemContext, { mode: 0o600 })
      args.push('--append-system-prompt', context)
    }
    args.push(...extra_args, '--')
    for (const file of req.attachments) {
      if (file.mime.startsWith('image/')) args.push('@' + file.absolutePath)
    }
    return await runCli<PiEvent>(req, command || 'pi', args, (event, reply) => {
      const { assistantMessageEvent: update, message } = event
      if (event.type === 'session') {
        reply.sessionId = event.id
        if (event.model) reply.model = event.model
      }
      if (event.type === 'tool_execution_start' && event.toolName) {
        const { command, path } = event.args ?? {}
        if (command) reply.activity(`running ${command}`)
        else if (event.toolName === 'read' && path) reply.activity(`reading ${path}`)
        else reply.activity([event.toolName, path].filter(Boolean).join(' '))
      }
      if (update?.type === 'thinking_start') reply.activity('thinking…')
      if (event.type === 'message_update' && update?.type === 'text_delta' && update.delta) reply.delta(update.delta)
      if (event.type === 'turn_end' && message?.role === 'assistant') {
        if (message.model) reply.model = message.model
        if (message.errorMessage) reply.error = message.errorMessage
        const text = message.content?.filter(part => part.type === 'text').map(part => part.text).join('\n')
        if (text) reply.complete(text)
      }
    }, req.prompt)
  } finally {
    if (context) rmSync(context, { force: true })
  }
}

export function piPlugin(home: string): YajiPlugin {
  const dir = join(home, 'runtime', 'pi-sessions')
  return {
    name: 'harness-pi',
    setup(host) { host.registerHarness({ name: 'pi', sendTurn: req => sendTurn(dir, req) }) },
  }
}
