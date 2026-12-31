import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const loadOnly = process.argv.includes('--load')
const audit = join(process.env.YAJI_HOME!, 'acp.jsonl')
const prompts = new Map<string, number>()
const write = (frame: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const update = (sessionId: string, data: object) => write({ method: 'session/update', params: { sessionId, update: data } })
const chunk = (sid: string, text: string) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const settings = loadOnly ? { models: { currentModelId: 'old' } } : { configOptions: [
  { id: 'engine', category: 'model', currentValue: 'old' },
  { id: 'thought_level', currentValue: 'medium' },
] }
let seq = 0
setTimeout(() => process.exit(2), 10_000).unref()
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, result } = JSON.parse(line)
  const { sessionId: sid, prompt } = params ?? {}
  const reply = (result: object) => write({ id, result })
  appendFileSync(audit, JSON.stringify({ pid: process.pid, method, id, params, result }) + '\n')
  switch (method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: loadOnly ? {} : { resume: {} }, loadSession: true,
        promptCapabilities: { image: true, audio: true },
      } })
      break
    case 'session/new': reply({ ...settings, sessionId: `sid-${++seq}` }); break
    case 'session/load':
    case 'session/resume':
      chunk(sid, 'HISTORY')
      reply(settings)
      break
    case 'session/set_model':
    case 'session/set_config_option': reply({}); break
    case 'session/prompt': {
      const text = prompt[0].text
      if (text.includes('CRASH')) process.exit(17)
      prompts.set(sid, id)
      if (text.includes('MULTIPART')) {
        chunk(sid, 'Checking file.')
        update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', args: { command: 'ls' } })
        chunk(sid, '[[to: human]]\nChecked ok.')
        write({ id, result: { stopReason: 'end_turn' } })
        break
      }
      update(sid, { sessionUpdate: 'agent_thought_chunk' })
      update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', args: { command: 'cat\nprobe.txt' } })
      if (text.includes('HOLD')) break
      write({ method: 'session/request_permission', id: sid, params: { sessionId: sid, options: [
        { optionId: 'no', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' },
      ] } })
      break
    }
    case 'session/cancel':
      write({ id: prompts.get(sid), result: { stopReason: 'cancelled' } })
      break
    default:
      if (!result) throw new Error(method)
      chunk(id, '[[to: hu')
      chunk(id, `man]]\n${id} · ${result.outcome.optionId ?? result.outcome.outcome}`)
      write({ id: prompts.get(id), result: { stopReason: 'end_turn' } })
  }
}
