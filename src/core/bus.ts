import { buildTurnPlan } from './context.ts'
import type { Host } from './plugin.ts'
import type { Store } from './store.ts'
import type { ChatMessage, TurnResult } from './types.ts'

export function mentions(text: string, roster: string[]) {
  const names = [...text.matchAll(/(?<![\p{L}\p{N}_@])@([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)/gu)]
    .map(match => match[1])
  return [...new Set(names.filter(name => roster.includes(name)))]
}

interface Chain { turns: number; max: number }
interface SendOptions { interrupt?: boolean; attachments?: string[] }

export class Bus {
  private store: Store
  private host: Host
  private active = new Set<AbortController>()
  private pending = new Map<string, Promise<ChatMessage | undefined>>()

  constructor(store: Store, host: Host) {
    this.store = store
    this.host = host
  }

  interrupt() {
    for (const controller of this.active) controller.abort()
  }

  preview(spaceId: string, botId: string, text: string) {
    return buildTurnPlan(this.store, this.host, spaceId, botId, {
      from: 'human', text, to: mentions(text, this.store.getRoster(spaceId)),
      seq: this.store.nextSeq(spaceId), ts: new Date().toISOString(),
    })
  }

  private post(spaceId: string, from: string, text: string, files?: string[]) {
    const to = mentions(text, this.store.getRoster(spaceId))
    const message = this.store.appendMessage(spaceId, { from, text, to }, files)
    this.host.emitEvent({ type: 'message', spaceId, message })
    return message
  }

  async sendHumanMessage(spaceId: string, text: string, options: SendOptions = {}) {
    if (options.interrupt) this.interrupt()
    const msg = this.post(spaceId, 'human', text, options.attachments)
    await this.route(spaceId, msg, { turns: 0, max: this.store.getConfig().max_auto_turns })
    return msg
  }

  private async route(spaceId: string, msg: ChatMessage, chain: Chain): Promise<void> {
    if (chain.max && chain.turns >= chain.max) {
      this.host.emitEvent({ type: 'limit', max: chain.max })
      return
    }
    const targets = msg.to.length ? msg.to : this.store.getRoster(spaceId).filter(bot => bot !== msg.from)
    this.host.emitEvent({ type: 'route', spaceId, seq: msg.seq, targets })
    const results = await Promise.allSettled(targets.map(async botId => {
      const controller = new AbortController()
      this.active.add(controller)
      // A native session can only consume one prompt at a time. Other bots run independently.
      const key = `${spaceId}/${botId}`
      const previous = this.pending.get(key)
      const run = async () => {
        if (!controller.signal.aborted && (!chain.max || chain.turns < chain.max)) {
          return this.turn(spaceId, botId, msg, controller.signal, chain)
        }
      }
      const task = previous ? previous.then(run, run) : run()
      this.pending.set(key, task)
      let reply
      try { reply = await task } finally {
        this.active.delete(controller)
        if (this.pending.get(key) === task) this.pending.delete(key)
      }
      if (reply && !controller.signal.aborted) await this.route(spaceId, reply, chain)
    }))
    const error = results.find(result => result.status === 'rejected')
    if (error) throw error.reason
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
        onDelta: chunk => this.host.emitEvent({ type: 'delta', botId, chunk }),
        onHistory: (from, to) => this.host.emitEvent({ type: 'history', botId, from, to }),
      })
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      for (const hook of this.host.end) await hook(plan)
    }
    if (!result || signal.aborted || result.aborted) {
      this.host.emitEvent({ type: 'interrupted', botId })
      return
    }

    const text = result.text.trim()
    let reply
    if (!text || text === 'NO_REPLY') {
      this.host.emitEvent({ type: 'no_reply', botId })
    } else if (!chain.max || chain.turns < chain.max) {
      chain.turns++
      reply = this.post(spaceId, botId, text)
    }
    // Don't skip another bot's concurrent message when moving the history cursor.
    this.store.setSession(spaceId, botId, {
      adapter, model, effort, permission, session_id: result.sessionId,
      last_seq: reply?.seq === msg.seq + 1 ? reply.seq : msg.seq,
      updated_at: new Date().toISOString(),
    })
    return reply
  }
}
