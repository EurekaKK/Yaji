import { buildTurnPlan } from './context.ts'
import { lockTurn } from './turn-lock.ts'
import type { Host } from './plugin.ts'
import type { Store } from './store.ts'
import type { ChatMessage, TurnResult } from './types.ts'

type Addressed = Pick<ChatMessage, 'to' | 'text'>

function leadingName(text: string, names: string[]) {
  return names.find(name => {
    if (!text.startsWith('@' + name)) return false
    const next = text[name.length + 1] ?? ''
    return next !== '/' && !(/[A-Za-z0-9_-]$/.test(name) && /[A-Za-z0-9_.-]/.test(next))
  })
}

export function parseHumanAddress(text: string, roster: string[], hasFiles = false): Addressed {
  const candidates = [...roster, 'all'].sort((a, b) => b.length - a.length)
  const names = new Set<string>()
  let body = text
  while (body.startsWith('@')) {
    const name = leadingName(body, candidates)
    if (!name) break
    names.add(name)
    body = body.slice(name.length + 1).replace(/^[,，:：、\s]+/, '')
  }
  if (names.size && !body.trim() && !hasFiles) throw new Error('Missing message after @mention')
  const to = roster.length === 1 ? [roster[0]] : names.has('all') ? [] : [...names]
  return { to, text: body }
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

interface Chain { turns: number; max: number; interrupt?: boolean }
interface SendOptions { interrupt?: boolean; attachments?: string[] }
interface Lane {
  botId: string
  spaceId: string
  epoch: number
  pending?: Promise<void>
  active?: { seq?: number; controller: AbortController }
  interrupted?: number
  queued?: { messages: ChatMessage[]; chain: Chain; done: Promise<void> }
}

// Already reported to live surfaces via turn_error.
export class TurnError extends Error {}

async function finishAll<T>(tasks: Promise<T>[]) {
  const results = await Promise.allSettled(tasks)
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, errors.map(e => e instanceof Error ? e.message : String(e)).join('\n'))
  return results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
}

export class Bus {
  private store: Store
  private host: Host
  private lanes = new Map<string, Lane>()

  constructor(store: Store, host: Host) {
    this.store = store
    this.host = host
  }

  get busy() { return [...this.lanes.values()].some(lane => lane.active || lane.queued) }

  interrupt(targets?: string[], { spaceId, keepQueue = false, resume = false }: {
    spaceId?: string; keepQueue?: boolean; resume?: boolean
  } = {}) {
    for (const lane of this.lanes.values()) {
      if ((spaceId && lane.spaceId !== spaceId) || (targets && !targets.includes(lane.botId))) continue
      if (!resume) lane.interrupted = undefined
      if (lane.active) {
        if (resume) lane.interrupted = lane.active.seq
        lane.active.controller.abort()
      }
      if (lane.queued && !keepQueue) {
        lane.queued.messages.length = 0
        lane.queued = undefined
        this.host.emitEvent({ type: 'queue', botId: lane.botId, count: 0 })
      }
    }
  }

  private lane(spaceId: string, botId: string): Lane {
    const key = `${spaceId}/${botId}`
    if (!this.lanes.has(key)) this.lanes.set(key, { spaceId, botId, epoch: 0 })
    return this.lanes.get(key)!
  }

  // Reserve before emitting turn events. Release before routing a reply back into the room.
  private async inSession<T>(lane: Lane, run: () => Promise<T>) {
    const previous = lane.pending
    const { promise, resolve } = Promise.withResolvers<void>()
    lane.pending = promise
    try {
      if (previous) await previous
      return await run()
    } finally {
      if (lane.pending === promise) lane.pending = undefined
      resolve()
    }
  }

  async compact(spaceId: string, botId?: string) {
    const { cwd } = this.store.getSpace(spaceId)
    const targets = botId ? [botId] : Object.keys(this.store.getSessions(spaceId).bots)
    const results = await finishAll(targets.map(bot => {
      const lane = this.lane(spaceId, bot)
      return this.inSession(lane, async () => {
        const controller = new AbortController()
        lane.active = { controller }
        try {
          using lock = await lockTurn(this.store, spaceId, bot, { controller })
          if (controller.signal.aborted) return `${bot} interrupted`
          const session = this.store.getSession(spaceId, bot)
          if (!session) return
          const adapter = this.host.harness(session.adapter)
          if (adapter.compact) {
            await adapter.compact({ cwd, sessionId: session.session_id, config: session })
            return `${bot} native-compact`
          }
          this.store.resetSession(spaceId, bot)
          return `${bot} handoff-reset`
        } catch (error) {
          if (controller.signal.aborted && (error as Error).name === 'AbortError') return `${bot} interrupted`
          throw error
        } finally { lane.active = undefined }
      })
    }))
    return results.filter(Boolean).join('\n') || 'No active sessions'
  }

  private humanAddress(roster: string[], text: string, hasFiles = false) {
    const parsed = parseHumanAddress(text, roster, hasFiles)
    const token = text.match(/^@([^@,，:：、\s]+)/)?.[1]
    if (parsed.text === text && token && !token.includes('/')) {
      const absent = leadingName(text, this.store.listBots().sort((a, b) => b.length - a.length))
      if (absent) {
        throw new Error(`@${absent} is not in this room's roster (use /roster add ${absent})`)
      }
      if ([...roster, 'all'].some(name => token.startsWith(name))) return parsed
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
    return parsed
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
    const envelope = this.humanAddress(roster, text, !!options.attachments?.length)
    const msg = this.post(spaceId, 'human', envelope, options.attachments)
    if (options.interrupt) this.interrupt(msg.to.length ? msg.to : roster, { spaceId, keepQueue: true, resume: true })
    await this.route(spaceId, msg, { turns: 0, max: this.store.getConfig().max_auto_turns, interrupt: options.interrupt })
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
    await finishAll(targets.map(botId => this.dispatch(spaceId, botId, msg, chain)))
  }

  private dispatch(spaceId: string, botId: string, msg: ChatMessage, chain: Chain): Promise<void> {
    const lane = this.lane(spaceId, botId)
    if (msg.from === 'human') lane.epoch++
    if (lane.queued) {
      if (msg.from === 'human') lane.queued.chain = chain
      lane.queued.messages.push(msg)
      this.host.emitEvent({ type: 'queue', botId, count: lane.queued.messages.length })
      return lane.queued.done
    }
    const waiting = !!lane.pending
    const messages = [msg]
    let epoch: number
    const done = this.inSession(lane, async () => {
      if (!messages.length) return
      if (waiting) {
        chain = lane.queued!.chain
        lane.queued = undefined
        this.host.emitEvent({ type: 'queue', botId, count: 0 })
      }
      if (chain.max && chain.turns >= chain.max) return
      const controller = new AbortController()
      lane.active = { controller, seq: messages.at(-1)!.seq }
      epoch = lane.epoch
      try {
        const reply = await this.turn(lane, messages, controller, chain)
        if (!controller.signal.aborted) return reply
      } catch (cause) {
        if (controller.signal.aborted) {
          this.host.emitEvent({ type: 'interrupted', botId })
          return
        }
        const error = cause instanceof Error ? cause.message : String(cause)
        this.host.emitEvent({ type: 'turn_error', botId, error })
        throw new TurnError(`${botId}: ${error}`, { cause })
      } finally {
        lane.active = undefined
      }
    }).then(reply => {
      if (reply && epoch === lane.epoch) return this.route(spaceId, reply, chain)
    })
    if (waiting) {
      lane.queued = { messages, chain, done }
      this.host.emitEvent({ type: 'queue', botId, count: 1 })
    }
    return done
  }

  private async turn(lane: Lane, messages: ChatMessage[], controller: AbortController, chain: Chain) {
    const { spaceId, botId } = lane
    const msg = messages.at(-1)!
    const { signal } = controller
    const pending = lockTurn(this.store, spaceId, botId, {
      seq: msg.seq, controller, interrupt: msg.from === 'human' && !!chain.interrupt,
    })
    using lock = pending instanceof Promise ? await pending : pending
    const plan = buildTurnPlan(this.store, this.host, spaceId, botId, messages, lock.interrupted ?? lane.interrupted)
    lane.interrupted = undefined
    const { adapter, command, model, effort, permission } = plan.request.config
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
      adapter, command, model, effort, permission, session_id: result.sessionId,
      participants: plan.participants,
      project: plan.space.project ?? '', skill_paths: plan.skillPaths,
      last_seq: reply?.seq === msg.seq + 1 ? reply.seq : msg.seq,
      updated_at: new Date().toISOString(),
    })
    return reply
  }
}
