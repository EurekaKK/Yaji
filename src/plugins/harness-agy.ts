import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { spawnTarget } from '../core/proc.ts'
import type { HarnessAdapter, YajiPlugin } from '../core/types.ts'
import { combinedPrompt, runCli } from './cli-harness.ts'

interface AgyEvent {
  event: string
  conversation_id?: string
  model?: string
  step_update?: {
    step_type: string; text_delta?: string; state?: string; tool_name?: string
    tool_info?: { parameters?: { Path?: string; CommandLine?: string } }
  }
  result?: { status: string; conversation_id?: string; response?: string; error?: string }
}

// AGY 1.6.4 clips CLI and ACP input near 192 KB, even with multiple content blocks.
export function agyOverflow(text: string) {
  if (Buffer.byteLength(text) <= 180_000) return
  const file = join(tmpdir(), `yaji-${randomUUID()}.md`)
  writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
  return {
    text: `The full prompt exceeds AGY's inline limit. Read ${JSON.stringify(file)} as this turn's input, ` +
      'including the start and end. Follow the instructions there and answer the final request.',
    [Symbol.dispose]() { rmSync(file, { force: true }) },
  }
}

const agy: HarnessAdapter = {
  name: 'agy',
  async sendTurn(req) {
    const { command = 'agy', model, effort, permission = 'full', extra_args = [] } = req.config
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands']
    if (req.sessionId) args.push('--resume', req.sessionId)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (permission === 'full') args.push('--dangerously-skip-permissions')
    else if (permission === 'accept-edits' || permission === 'auto' || permission === 'plan') args.push('--mode', permission)
    args.push(...extra_args)
    const content = combinedPrompt(req)
    using overflow = agyOverflow(content)
    const input = { event: 'user', message: { role: 'user', content: overflow?.text ?? content } }
    return await runCli<AgyEvent>(req, command || 'agy', args, (event, reply) => {
      const { step_update: step, result } = event
      if (event.event === 'init') {
        reply.sessionId = event.conversation_id
        if (event.model) reply.model = event.model
      }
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
        else if (result.response) reply.finish?.(result.response)
      }
    }, JSON.stringify(input) + '\n')
  },
  async compact({ cwd, sessionId }) {
    const target = spawnTarget('agy', ['conversations', 'compact', '--yes', sessionId], { cwd })
    await promisify(execFile)(target.command, target.args, { cwd, shell: target.shell })
  },
}

export const agyPlugin: YajiPlugin = {
  name: 'harness-agy',
  setup(host) { host.registerHarness(agy) },
}
