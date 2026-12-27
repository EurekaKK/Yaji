import { buildTurnPlan } from './context.ts'
import type { Host } from './plugin.ts'
import type { Store } from './store.ts'
import type { ChatMessage, TurnResult } from './types.ts'

type Addressed = Pick<ChatMessage, 'to' | 'text'>

const address = /^@([^,，:：、\s]+)[,，:：、\s]*/

export function parseHumanAddress(text: string, roster: string[]): Addressed {
  const names = new Set<string>()
  let body = text
  while (true) {
    const match = body.match(address)
    if (!match || (match[1] !== 'all' && !roster.includes(match[1]))) break
    names.add(match[1])
    body = body.slice(match[0].length)
  }
  const to = roster.length === 1 ? [roster[0]] : names.has('all') ? [] : [...names]
  return { to, text: body || text.trim() }
}

function distance(a: string, b: string) {
  const letters = [...b]
  const row = Array.from({ length: letters.length + 1 }, (_, i) => i)
  for (const char of a) {
    let previous = row[0]++
    for (let i = 1; i < row.length; i++) {
      const cost = char === letters[i - 1] ? 0 : 1
      const next = Math.min(row[i] + 1, row[i - 1] + 1, previous + cost)
      previous = row[i]
      row[i] = next
    }
  }
  return row[letters.length]
}

const header = /^to:\s*(.+)$/i

export function parseBotEnvelope(raw: string, from: string, roster: string[]): Addressed | { noReply: true } {
  let text = raw.trim()
  const [first] = text.split('\n', 1)
  const match = first.trimEnd().match(header)
  let to: string[] = []
  if (match) {
    const names = match[1].split(/[,，、\s]+/).map(name =>
      name.replace(/^@/, '').replace(/^(you|user)$/i, 'human'))
    if (!names.includes('all')) {
      to = [...new Set(names.filter(name => name !== from && (name === 'human' || roster.includes(name))))]
    }
    text = text.slice(first.length).replace(/^(?:[ \t]*\r?\n)+/, '')
  }
  if (!text.trim()) return { noReply: true }
  if (roster.length === 1) return { to: ['human'], text }
  return text.trim() === 'NO_REPLY' ? { noReply: true } : { to, text }
}

// Hold only a possible first-line envelope or silence marker, even across split deltas.
function bodyStream(solo: boolean, emit: (chunk: string) => void) {
  let pending = ''
  let first = true
  let streaming = false
  return (chunk: string) => {
    if (streaming) return emit(chunk)
    pending += chunk
    if (first) {
      pending = pending.trimStart()
      const newline = pending.indexOf('\n')
      if (newline === -1 && ('to:'.startsWith(pending.toLowerCase()) || /^to:/i.test(pending))) return
      if (newline >= 0 && header.test(pending.slice(0, newline).trimEnd())) {
        pending = pending.slice(newline + 1)
      }
      first = false
    }
    pending = pending.replace(/^(?:[ \t]*\r?\n)+/, '')
    if (!pending.trim() || (!solo && 'NO_REPLY'.startsWith(pending.trim()))) return
    streaming = true
    emit(pending)
    pending = ''
  }
}

interface Chain { turns: number; max: number }
interface SendOptions { interrupt?: boolean; attachments?: string[] }

// Already reported to live surfaces via turn_error.
export class TurnError extends Error {}

export class Bus {
  private store: Store
  private host: Host
  private active = new Map<AbortController, string>()
  private pending = new Map<string, Promise<unknown>>()

  constructor(store: Store, host: Host) {
    this.store = store
    this.host = host
  }

  get busy() { return this.active.size > 0 }

  interrupt(botId?: string) {
    for (const [controller, bot] of this.active) {
      if (!botId || bot === botId) controller.abort()
    }
  }

  // A native session can only consume one prompt or compact at a time.
  private async inSession<T>(spaceId: string, bot: string, run: () => Promise<T>) {
    const key = `${spaceId}/${bot}`
    const previous = this.pending.get(key)
    const task = previous ? previous.then(run, run) : run()
    this.pending.set(key, task)
    try { return await task } finally {
      if (this.pending.get(key) === task) this.pending.delete(key)
    }
  }

  async compact(spaceId: string, botId?: string) {
    const { cwd } = this.store.getSpace(spaceId)
    const targets = botId ? [botId] : Object.keys(this.store.getSessions(spaceId).bots)
    const results = await Promise.all(targets.map(bot => this.inSession(spaceId, bot, async () => {
      const session = this.store.getSession(spaceId, bot)
      if (!session) return
      const adapter = this.host.harness(session.adapter)
      if (adapter.compact) {
        await adapter.compact({ cwd, sessionId: session.session_id, config: session })
        return `${bot} native-compact`
      }
      this.store.resetSession(spaceId, bot)
      return `${bot} handoff-reset`
    })))
    return results.filter(Boolean).join('\n') || 'No active sessions'
  }

  private humanAddress(roster: string[], text: string) {
    const token = text.match(address)?.[1]
    if (token && !token.includes('/') && token !== 'all' && !roster.includes(token)) {
      if (this.store.listBots().includes(token)) {
        throw new Error(`@${token} is not in this room's roster (use /roster add ${token})`)
      }
      let best = 3
      let closest
      for (const name of roster) {
        const score = distance(token, name)
        if (score < best) {
          best = score
          closest = name
        }
      }
      if (closest) throw new Error(`Unknown @${token} — did you mean @${closest}? (start without @ or use @all to broadcast)`)
    }
    return parseHumanAddress(text, roster)
  }

  preview(spaceId: string, botId: string, text: string) {
    return buildTurnPlan(this.store, this.host, spaceId, botId, {
      from: 'human', ...this.humanAddress(this.store.getRoster(spaceId), text),
      seq: this.store.nextSeq(spaceId), ts: new Date().toISOString(),
    })
  }

  private post(spaceId: string, from: string, { to, text }: Addressed, files?: string[]) {
    const message = this.store.appendMessage(spaceId, { from, text, to }, files)
    this.host.emitEvent({ type: 'message', spaceId, message })
    return message
  }

  async sendHumanMessage(spaceId: string, text: string, options: SendOptions = {}) {
    const roster = this.store.getRoster(spaceId)
    if (!roster.length) throw new Error('No bots in this room (use /roster add <bot>)')
    const envelope = this.humanAddress(roster, text)
    if (options.interrupt) this.interrupt()
    const msg = this.post(spaceId, 'human', envelope, options.attachments)
    await this.route(spaceId, msg, { turns: 0, max: this.store.getConfig().max_auto_turns })
    return msg
  }

  private async route(spaceId: string, msg: ChatMessage, chain: Chain): Promise<void> {
    const roster = this.store.getRoster(spaceId)
    const targets = msg.to.length
      ? msg.to.filter(id => id !== 'human' && id !== msg.from && roster.includes(id))
      : roster.filter(id => id !== msg.from)
    if (!targets.length) return
    if (chain.max && chain.turns >= chain.max) {
      this.host.emitEvent({ type: 'limit', max: chain.max })
      return
    }
    this.host.emitEvent({ type: 'route', spaceId, seq: msg.seq, targets })
    const results = await Promise.allSettled(targets.map(async botId => {
      const controller = new AbortController()
      this.active.set(controller, botId)
      let reply
      try {
        reply = await this.inSession(spaceId, botId, async () => {
          const { signal } = controller
          if (signal.aborted || (chain.max && chain.turns >= chain.max)) return
          try {
            return await this.turn(spaceId, botId, msg, signal, chain)
          } catch (cause) {
            if (signal.aborted) {
              this.host.emitEvent({ type: 'interrupted', botId })
              return
            }
            const error = cause instanceof Error ? cause.message : String(cause)
            this.host.emitEvent({ type: 'turn_error', botId, error })
            throw new TurnError(`${botId}: ${error}`, { cause })
          }
        })
      } finally {
        this.active.delete(controller)
      }
      if (reply && !controller.signal.aborted) await this.route(spaceId, reply, chain)
    }))
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, errors.map(e => e instanceof Error ? e.message : String(e)).join('\n'))
  }

  private async turn(spaceId: string, botId: string, msg: ChatMessage, signal: AbortSignal, chain: Chain) {
    const plan = buildTurnPlan(this.store, this.host, spaceId, botId, msg)
    const { adapter, model, effort, permission } = plan.request.config
    const harness = this.host.harness(adapter)
    this.host.emitEvent({ type: 'turn', plan })
    let result: TurnResult | undefined
    try {
      for (const hook of this.host.start) await hook(plan)
      signal.throwIfAborted()
      result = await harness.sendTurn({
        ...plan.request, signal,
        onDelta: bodyStream(plan.roster.length === 1, chunk => this.host.emitEvent({ type: 'delta', botId, chunk })),
        onActivity: text => this.host.emitEvent({ type: 'activity', botId, text }),
        onHistory: (from, to) => this.host.emitEvent({ type: 'history', botId, from, to }),
      })
    } finally {
      for (const hook of this.host.end) await hook(plan)
    }
    if (!result || signal.aborted || result.aborted) {
      this.host.emitEvent({ type: 'interrupted', botId })
      return
    }

    // A roster edit during generation belongs to the next turn, not this reply.
    const envelope = parseBotEnvelope(result.text, botId, plan.roster)
    let reply
    if ('noReply' in envelope) {
      this.host.emitEvent({ type: 'no_reply', botId })
    } else if (!chain.max || chain.turns < chain.max) {
      chain.turns++
      reply = this.post(spaceId, botId, envelope)
    }
    // Don't skip another bot's concurrent message when moving the history cursor.
    this.store.setSession(spaceId, botId, {
      adapter, model, effort, permission, session_id: result.sessionId,
      participants: plan.participants,
      last_seq: reply?.seq === msg.seq + 1 ? reply.seq : msg.seq,
      updated_at: new Date().toISOString(),
    })
    return reply
  }
}
