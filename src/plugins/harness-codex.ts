import type { HarnessAdapter, YajiPlugin } from '../core/types.ts'
import { combinedPrompt, runCli } from './cli-harness.ts'

interface CodexEvent {
  type: string
  thread_id?: string
  item?: { type: string; text?: string; phase?: string; command?: string; tool?: string }
  delta?: string | { text?: string }
  text?: string
  error?: { message: string }
}

const codex: HarnessAdapter = {
  name: 'codex',
  sendTurn(req) {
    const { model, effort, permission = 'full', extra_args = [] } = req.config
    const args = ['exec']
    if (req.sessionId) args.push('resume', req.sessionId)
    args.push('--json', '--skip-git-repo-check')
    if (model) args.push('-m', model)
    if (effort) args.push('--effort', effort)
    if (permission === 'full') args.push('--dangerously-bypass-approvals-and-sandbox')
    for (const file of req.attachments) {
      if (file.mime.startsWith('image/')) args.push('-i', file.absolutePath)
    }
    args.push(...extra_args, '-')
    return runCli<CodexEvent>(req, 'codex', args, (event, reply) => {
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
    }, combinedPrompt(req))
  },
}

export const codexPlugin: YajiPlugin = {
  name: 'harness-codex',
  setup(host) { host.registerHarness(codex) },
}
