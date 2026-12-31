import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import type { ChatMessage, TurnRequest } from '../core/types.ts'

// extra_args = ["--script", "/path/to/rules.json"]. First matching rule wins.
export interface Rule {
  match: string
  requires?: string[]
  reply?: string
  activities?: string[]
  fail?: string
  chunks?: string[]
  delayMs?: number
  append?: Record<string, string>
  write?: Record<string, string>
}

function emit(event: object) {
  process.stdout.write(JSON.stringify(event) + '\n')
}

const { values } = parseArgs({ options: { script: { type: 'string' } } })
const script = values.script ?? process.env.YAJI_SCRIPT
const rules: Rule[] = script ? JSON.parse(readFileSync(script, 'utf8')) : []

for await (const line of createInterface({ input: process.stdin })) {
  const req: Omit<TurnRequest, 'signal' | 'onDelta' | 'onActivity' | 'onHistory'> = JSON.parse(line)
  const sessionId = req.sessionId ?? randomUUID()
  const file = join(tmpdir(), `yaji-scripted-${sessionId}.json`)
  const state: { turns: number; context: string } = req.sessionId
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { turns: 0, context: req.systemContext ?? '' }
  const rule = rules.find(rule => req.prompt.includes(rule.match) &&
    (rule.requires ?? []).every(text => state.context.includes(text)))
  const gap = req.prompt.match(/^Gap: #(\d+)\.\.#(\d+)/m)
  let history = ''
  if (gap) {
    const [, from, to] = gap
    const data = execFileSync('yaji', ['history', '--from', from, '--to', to, '--json'], { encoding: 'utf8' })
    const messages: ChatMessage[] = JSON.parse(data)
    history = messages.map(m => `#${m.seq} “${m.text}”`).join(' · ')
    emit({ type: 'history', from: Number(from), to: Number(to) })
  }
  for (const text of rule?.activities ?? []) {
    emit({ type: 'activity', text })
    if (rule?.delayMs) await delay(rule.delayMs)
  }
  if (rule?.fail) {
    process.stderr.write(rule.fail)
    process.exitCode = 1
    break
  }
  const fallback = req.prompt.includes('\nUnmentioned:') ? 'NO_REPLY' : `[[to: human]]\nReceived by ${req.botId}.`
  const text = (rule?.reply ?? fallback)
    .replaceAll('{history}', () => history)
    .replaceAll('{turn}', String(state.turns + 1))
    .replaceAll('{context}', () => state.context)
    .replaceAll('{attachments}', () => req.attachments.map(a => a.absolutePath).join(', '))
  const chunks = rule?.chunks ?? (text.trim() === 'NO_REPLY' ? [] : [text])
  for (const chunk of chunks) {
    emit({ type: 'delta', chunk: chunk.replaceAll('{pid}', String(process.pid)) })
    if (rule?.delayMs) await delay(rule.delayMs)
  }
  for (const [path, content] of Object.entries(rule?.write ?? {})) writeFileSync(path, content + '\n')
  for (const [path, content] of Object.entries(rule?.append ?? {})) appendFileSync(path, content + '\n')
  state.turns++
  const temp = file + '.' + process.pid
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 })
  renameSync(temp, file)
  emit({ type: 'result', result: { sessionId, text } })
}
