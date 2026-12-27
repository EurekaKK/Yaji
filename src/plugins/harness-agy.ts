import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { HarnessAdapter, YajiPlugin } from '../core/types.ts'
import { combinedPrompt, runCli } from './cli-harness.ts'

interface AgyEvent {
  event: string
  conversation_id?: string
  step_update?: {
    step_type: string; text_delta?: string; state?: string; tool_name?: string
    tool_info?: { parameters?: { Path?: string; CommandLine?: string } }
  }
  result?: { status: string; conversation_id?: string; response?: string; error?: string }
}

const agy: HarnessAdapter = {
  name: 'agy',
  sendTurn(req) {
    const { model, effort, permission = 'full', extra_args = [] } = req.config
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json']
    if (req.sessionId) args.push('--resume', req.sessionId)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (permission === 'full') args.push('--dangerously-skip-permissions')
    args.push(...extra_args)
    let content = combinedPrompt(req)
    // AGY 1.6.4 silently clips even multipart stdin near 192 KB.
    const file = Buffer.byteLength(content) > 180_000 ? join(tmpdir(), `yaji-${randomUUID()}.md`) : undefined
    if (file) {
      writeFileSync(file, content, { flag: 'wx', mode: 0o600 })
      content = `The full prompt exceeds AGY's inline limit. Read ${JSON.stringify(file)} as this turn's input, ` +
        'including the start and end. Follow the instructions there and answer the final request.'
    }
    const input = { event: 'user', message: { role: 'user', content } }
    return runCli<AgyEvent>(req, 'agy', args, (event, reply) => {
      const { step_update: step, result } = event
      if (event.event === 'init') reply.sessionId = event.conversation_id
      if (step?.step_type === 'tool' && step.state === 'ACTIVE' && step.tool_name) {
        const { CommandLine, Path } = step.tool_info?.parameters ?? {}
        if (CommandLine) reply.activity(`running ${CommandLine}`)
        else if (step.tool_name === 'read_file' && Path) reply.activity(`reading ${Path}`)
        else reply.activity([step.tool_name, Path].filter(Boolean).join(' '))
      }
      if (event.event === 'step_update' && step?.step_type === 'agent_response' && step.text_delta) {
        reply.delta(step.text_delta)
      }
      if (event.event === 'result' && result) {
        reply.sessionId = result.conversation_id ?? reply.sessionId
        if (result.status !== 'SUCCESS') reply.error = `${result.status}: ${result.error ?? result.response ?? 'turn failed'}`
        else if (result.response) reply.complete(result.response)
      }
    }, JSON.stringify(input) + '\n').finally(() => {
      if (file) rmSync(file, { force: true })
    })
  },
  async compact({ cwd, sessionId }) {
    await promisify(execFile)('agy', ['conversations', 'compact', '--yes', sessionId], { cwd })
  },
}

export const agyPlugin: YajiPlugin = {
  name: 'harness-agy',
  setup(host) { host.registerHarness(agy) },
}
