import { execFile } from 'node:child_process'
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
    const args = ['--output-format', 'stream-json']
    if (req.sessionId) args.push('--resume', req.sessionId)
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (permission === 'full') args.push('--dangerously-skip-permissions')
    args.push(...extra_args, `--print=${combinedPrompt(req)}`)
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
