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

export function parseHumanAddress(text: string, roster: string[], hasFiles = false) {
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
  return { to, text: body, explicitAll: names.has('all') }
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

function parseTagRecipients(raw: string, roster: string[], from: string): string[] | undefined {
  const tokens = raw.trim().split(/[,，、\s]+/).filter(Boolean)
  if (!tokens.length) return
  const names = tokens.map(token => token.replace(/^@/, '').replace(/^(you|user)$/i, 'human'))
  const valid = (name: string) => name === 'human' || roster.includes(name)
  if (!names.every(name => name.toLowerCase() === 'all' || valid(name))) return
  if (names.some(name => name.toLowerCase() === 'all')) return []
  const targets = [...new Set(names.filter(name => name !== from && valid(name)))]
  return targets.length ? targets : ['human']
}

function maybeTagPrefix(text: string) {
  if (text.length > 256 || /[\r\n]/.test(text)) return false
  if (text === '[') return true
  if (!text.startsWith('[[')) return false
  const inner = text.slice(2).trimStart()
  if (!inner) return true
  return 'to'.startsWith(inner.toLowerCase()) || /^to\s*(?::|$)/i.test(inner)
}

// Share the exact same tag, fence and inline-code rules for live deltas and final replies.
// Only hold short ambiguous boundaries (potential [[to: ...]] tags, fence markers, backtick runs,
// leading NO_REPLY, or trailing whitespace), never ordinary prose.
export function envelopeReader(roster: string[], from: string, emit: (chunk: string) => void) {
  let to: string[] = []
  let fenceChar = ''
  let fenceLen = 0
  let inlineTicks = 0
  let atLineStart = true
  let started = false
  let noReplyHeld = ''
  let gap = ''
  let pending = ''
  let consumeTagLineEnd = false
  let capBlankLines = false
  let trimInlineSpace = false

  return (chunk: string, final = false) => {
    const input = pending + chunk
    pending = ''
    let out = ''

    function flushBody(text: string) {
      if (!text) return
      consumeTagLineEnd = false
      capBlankLines = false
      trimInlineSpace = false
      if (noReplyHeld) {
        out += noReplyHeld + gap + text
        noReplyHeld = ''
        gap = ''
        started = true
        return
      }
      if (started && gap) out += gap
      gap = ''
      started = true
      out += text
    }

    function addGap(ch: string) {
      if (consumeTagLineEnd) {
        if (ch === ' ' || ch === '\t' || ch === '\r') return
        if (ch === '\n') {
          consumeTagLineEnd = false
          capBlankLines = true
          atLineStart = true
          return
        }
        consumeTagLineEnd = false
      }
      if (trimInlineSpace) {
        if (ch === ' ' || ch === '\t') {
          if (!started || !gap || /[ \t\n]$/.test(gap)) return
        } else {
          if (ch === '\r' || ch === '\n') gap = gap.replace(/[ \t]+$/, '')
          trimInlineSpace = false
        }
      }
      if (ch === '\n') {
        atLineStart = true
        if (!fenceChar && /(?:^|\n)[ \t]*\r?$/.test(gap)) inlineTicks = 0
      }
      if (!started && !noReplyHeld) return
      if (capBlankLines) {
        if (ch === '\r') return
        if (ch === '\n') {
          if (/\n[ \t]*\r?\n[ \t]*$/.test(gap)) return
        } else if (ch !== ' ' && ch !== '\t') {
          capBlankLines = false
        }
      }
      gap += ch
    }

    let i = 0
    while (i < input.length) {
      const ch = input[i]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        addGap(ch)
        i++
        continue
      }

      // Fenced code blocks: open/close only at line start outside inline code.
      if (atLineStart && inlineTicks === 0 && (ch === '`' || ch === '~')) {
        if (fenceChar) {
          if (ch === fenceChar) {
            const nl = input.indexOf('\n', i)
            if (nl === -1 && !final && new RegExp(`^${fenceChar}+[ \\t]*\\r?$`).test(input.slice(i))) {
              pending = input.slice(i)
              break
            }
            const end = nl === -1 ? input.length : nl
            const rest = input.slice(i, end)
            if (new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*\\r?$`).test(rest)) {
              fenceChar = ''
              fenceLen = 0
              atLineStart = false
              flushBody(rest)
              i = end
              continue
            }
          }
        } else {
          let run = i
          while (run < input.length && input[run] === ch) run++
          if (run === input.length && !final) {
            pending = input.slice(i)
            break
          }
          const len = run - i
          if (len >= 3) {
            const nl = input.indexOf('\n', run)
            if (nl === -1 && !final) {
              pending = input.slice(i)
              break
            }
            const end = nl === -1 ? input.length : nl
            const info = input.slice(run, end)
            if (ch === '~' || !info.includes('`')) {
              fenceChar = ch
              fenceLen = len
              atLineStart = false
              flushBody(input.slice(i, end))
              i = end
              continue
            }
          }
        }
      }

      // Inside a fenced code block: emit verbatim until newline.
      if (fenceChar) {
        atLineStart = false
        const nl = input.indexOf('\n', i)
        const end = nl === -1 ? input.length : nl
        flushBody(input.slice(i, end))
        i = end
        continue
      }

      // Inline backtick code spans: hold trailing backticks across chunks so exact run length is known.
      if (ch === '`') {
        let run = i
        while (run < input.length && input[run] === '`') run++
        if (run === input.length && !final) {
          pending = input.slice(i)
          break
        }
        const len = run - i
        if (inlineTicks === 0) inlineTicks = len
        else if (inlineTicks === len) inlineTicks = 0
        atLineStart = false
        flushBody(input.slice(i, run))
        i = run
        continue
      }

      // Strong-delimited recipient tag [[to: ...]] outside code blocks and inline code.
      if (inlineTicks === 0 && ch === '[') {
        const rest = input.slice(i)
        const nl = rest.search(/[\r\n]/)
        const line = nl === -1 ? rest : rest.slice(0, nl)
        const close = line.indexOf(']]', 2)
        if (close === -1) {
          if (nl === -1 && !final && maybeTagPrefix(line)) {
            pending = rest
            break
          }
        } else {
          const candidate = line.slice(0, close + 2)
          const match = candidate.match(/^\[\[\s*to\s*:\s*([^\]\r\n]+?)\s*\]\]$/i)
          const recipients = match && parseTagRecipients(match[1], roster, from)
          if (recipients) {
            to = recipients
            if (atLineStart) {
              gap = gap.replace(/[ \t]+$/, '')
              consumeTagLineEnd = true
            } else {
              trimInlineSpace = true
            }
            i += close + 2
            continue
          }
        }
      }

      // Leading standalone NO_REPLY in group chat: stay silent unless real body follows.
      if (!started && !noReplyHeld && inlineTicks === 0 && roster.length > 1 && ch === 'N') {
        const rest = input.slice(i)
        if (!final && 'NO_REPLY'.startsWith(rest)) {
          pending = rest
          break
        }
        if (rest.startsWith('NO_REPLY')) {
          const next = rest[8]
          if (next === undefined) {
            if (!final) {
              pending = rest
              break
            }
            noReplyHeld = 'NO_REPLY'
            atLineStart = false
            i += 8
            continue
          }
          if (next === ' ' || next === '\t' || next === '\r' || next === '\n' || next === '[') {
            noReplyHeld = 'NO_REPLY'
            atLineStart = false
            i += 8
            continue
          }
        }
      }

      // Consume a run of ordinary non-whitespace characters up to the next delimiter.
      atLineStart = false
      let end = i + 1
      while (end < input.length) {
        const c = input[end]
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '`' || (inlineTicks === 0 && c === '[')) break
        end++
      }
      flushBody(input.slice(i, end))
      i = end
    }

    if (out) emit(out)
    return to
  }
}

export function parseBotEnvelope(raw: string, from: string, roster: string[]): Addressed | { noReply: true } {
  let text = ''
  const read = envelopeReader(roster, from, chunk => { text += chunk })
  const to = read(raw, true)
  if (!text.trim() || (roster.length > 1 && text.trim() === 'NO_REPLY')) return { noReply: true }
  return { to: roster.length === 1 ? ['human'] : to, text }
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
  private routing = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private lanes = new Map<string, Lane>()

  constructor(store: Store, host: Host) {
    this.store = store
    this.host = host
  }

  get busy() { return this.routing.size > 0 || [...this.lanes.values()].some(lane => lane.active || lane.queued) }

  interrupt(targets?: string[], { spaceId, keepQueue = false, resume = false }: {
    spaceId?: string; keepQueue?: boolean; resume?: boolean
  } = {}) {
    if (!targets) {
      for (const [id, pending] of this.routing) {
        if (!spaceId || spaceId === id) pending.controller.abort()
      }
    }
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
        this.host.emitEvent({ type: 'queue', spaceId: lane.spaceId, botId: lane.botId, count: 0 })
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
      const prefix = roster.toSorted((a, b) => b.length - a.length).find(name => token.startsWith(name))
      if (prefix && /^[A-Za-z0-9]/.test(token.slice(prefix.length))) {
        if (roster.length === 1) {
          throw new Error(`Missing space after @${prefix} (use "@${prefix} ..." or omit @${prefix} in 1-on-1 chat)`)
        }
        throw new Error(`Missing space after @${prefix} (use "@${prefix} ..." to address ${prefix}, or "@all ..." to broadcast literally)`)
      }
      if (prefix || token.startsWith('all')) return parsed
      let best = 3
      let closest
      for (const name of roster) {
        const score = distance(token, name)
        if (score < best) {
          best = score
          closest = name
        }
      }
      if (closest) {
        if (roster.length === 1) {
          throw new Error(`Unknown @${token} — did you mean @${closest}? (or omit @ in 1-on-1 chat)`)
        }
        const smart = this.store.getConfig().router?.enabled === true
        const hint = smart
          ? 'start without @ to auto-route, or use @all to broadcast'
          : 'start without @ or use @all to broadcast'
        throw new Error(`Unknown @${token} — did you mean @${closest}? (${hint})`)
      }
    }
    return parsed
  }

  validateHumanMessage(spaceId: string, text: string, attachments: string[] = []) {
    const roster = this.store.getRoster(spaceId)
    if (!roster.length) throw new Error('No bots in this room (use /roster add <bot>)')
    if (!text.trim() && !attachments.length) throw new Error('Missing message')
    const envelope = this.humanAddress(roster, text, !!attachments.length)
    return { roster, envelope }
  }

  preview(spaceId: string, botId: string, text: string) {
    const { to, text: body } = this.humanAddress(this.store.getRoster(spaceId), text)
    return buildTurnPlan(this.store, this.host, spaceId, botId, {
      from: 'human', to, text: body,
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
    let msg: ChatMessage
    if (roster.length > 1 && !envelope.to.length && !envelope.explicitAll) {
      // Serialize only selection and append. Explicit addresses and Bot turns never wait here.
      const previous = this.routing.get(spaceId)
      const controller = previous && !previous.controller.signal.aborted ? previous.controller : new AbortController()
      const { signal } = controller
      const { promise, resolve } = Promise.withResolvers<void>()
      this.routing.set(spaceId, { controller, done: promise })
      let active = false
      try {
        if (previous) await previous.done
        if (signal.aborted) return
        const start = performance.now()
        let fallback: string | undefined
        try {
          for (const hook of this.host.routes) {
            const result = hook({ store: this.store, host: this.host, spaceId, roster,
              text: envelope.text, attachments: options.attachments ?? [], signal })
            if (!active && result instanceof Promise) {
              active = true
              this.host.emitEvent({ type: 'routing', spaceId, active })
            }
            const chosen = result instanceof Promise ? await result : result
            if (signal.aborted) return
            if (chosen === undefined) continue
            const current = this.store.getRoster(spaceId)
            envelope.to = [...new Set(chosen.filter(id => roster.includes(id) && current.includes(id)))]
            if (chosen.length && !envelope.to.length) fallback = 'Invalid recipients'
            break
          }
        } catch (error) {
          // Failed selectors broadcast. An explicit cancellation never reaches the log.
          envelope.to = []
          if (!signal.aborted) {
            fallback = error instanceof Error ? error.name : 'Error'
            if (error instanceof Error && error.name === 'Error' && error.message) fallback = error.message
          }
        } finally {
          if (active) this.host.emitEvent({
            type: 'routing', spaceId, active: false, ms: Math.round(performance.now() - start),
            targets: signal.aborted || fallback ? undefined : envelope.to, fallback,
          })
        }
        if (signal.aborted) return
        msg = this.post(spaceId, 'human', envelope, options.attachments)
      } finally {
        if (this.routing.get(spaceId)?.done === promise) this.routing.delete(spaceId)
        resolve()
      }
    } else msg = this.post(spaceId, 'human', envelope, options.attachments)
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
      this.host.emitEvent({ type: 'limit', spaceId, max: chain.max })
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
      this.host.emitEvent({ type: 'queue', spaceId, botId, count: lane.queued.messages.length })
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
        this.host.emitEvent({ type: 'queue', spaceId, botId, count: 0 })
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
          this.host.emitEvent({ type: 'interrupted', spaceId, botId })
          return
        }
        const error = cause instanceof Error ? cause.message : String(cause)
        this.host.emitEvent({ type: 'turn_error', spaceId, botId, error })
        throw new TurnError(`${botId}: ${error}`, { cause })
      } finally {
        lane.active = undefined
      }
    }).then(reply => {
      if (reply && epoch === lane.epoch) return this.route(spaceId, reply, chain)
    })
    if (waiting) {
      lane.queued = { messages, chain, done }
      this.host.emitEvent({ type: 'queue', spaceId, botId, count: 1 })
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
      const stream = envelopeReader(plan.roster, botId, chunk => this.host.emitEvent({ type: 'delta', spaceId, botId, chunk }))
      result = await harness.sendTurn({
        ...plan.request, signal,
        onDelta: chunk => stream(chunk),
        onActivity: text => this.host.emitEvent({ type: 'activity', spaceId, botId, text }),
        onHistory: (from, to) => this.host.emitEvent({ type: 'history', spaceId, botId, from, to }),
      })
      if (!signal.aborted && !result.aborted) stream('', true)
    } finally {
      for (const hook of this.host.end) await hook(plan)
    }
    // Another terminal can start a new topic while the harness is running.
    if (!result || signal.aborted || result.aborted || (this.store.getSessions(spaceId).fresh?.[botId] ?? 0) >= msg.seq) {
      this.host.emitEvent({ type: 'interrupted', spaceId, botId })
      return
    }

    // A roster edit during generation belongs to the next turn, not this reply.
    const envelope = parseBotEnvelope(result.text, botId, plan.roster)
    let reply
    if ('noReply' in envelope) {
      this.host.emitEvent({ type: 'no_reply', spaceId, botId })
    } else if (!chain.max || chain.turns < chain.max) {
      chain.turns++
      reply = this.post(spaceId, botId, envelope)
    }
    // Don't skip another bot's concurrent message when moving the history cursor.
    this.store.setSession(spaceId, botId, {
      adapter, command, model, effort, permission, session_id: result.sessionId,
      ...(result.resolvedModel ? { resolved_model: result.resolvedModel } : {}),
      participants: plan.participants,
      project: plan.space.project ?? '', skill_paths: plan.skillPaths,
      last_seq: reply?.seq === msg.seq + 1 ? reply.seq : msg.seq,
      updated_at: new Date().toISOString(),
    })
    return reply
  }
}
