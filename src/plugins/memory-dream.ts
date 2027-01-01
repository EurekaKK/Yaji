import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { diff } from 'node:util'
import { markdown, readText, update } from '../core/store.ts'
import type { Runtime } from '../core/runtime.ts'
import type { Store } from '../core/store.ts'
import type { MemoryDiff, PluginHost, RuntimeEvent, TurnContext, YajiPlugin } from '../core/types.ts'

const guidance = {
  confirm: 'Ask the human before editing long-term memory.',
  notify: 'Write useful updates directly. Changes will be shown to the human.',
  silent: 'Update and prune memory directly without announcing changes.',
}

function paths({ store, botId, space }: TurnContext) {
  const taste = join(store.botDir(botId), 'taste.md')
  const project = space.project && store.projectDir(space.project)
  const dirs = project ? ['memory', 'decisions'].map(dir => join(project, dir)) : []
  return { taste, dirs }
}

function snapshot(ctx: TurnContext) {
  const { taste, dirs } = paths(ctx)
  const files = new Map([[taste, readText(taste)]])
  for (const dir of dirs) {
    for (const [name, text] of Object.entries(markdown(dir))) files.set(join(dir, name), text)
  }
  return files
}

function lines(text = '') {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : []
}

function edits(before = '', after = '') {
  // Node 24's diff([], []) throws for an unchanged, empty taste file.
  if (before === after) return []
  return diff(lines(before), lines(after))
    .filter(([op]) => op !== 0).map(([op, line]) => `${op === 1 ? '-' : '+'} ${line}`)
}

export const memoryDream: YajiPlugin = {
  name: 'memory-dream',
  setup(host) {
    const snapshots = new WeakMap<TurnContext, ReturnType<typeof snapshot>>()
    host.onBeforeContext(ctx => {
      const { taste, dirs } = paths(ctx)
      const mode = ctx.settings.memory_mode
      return [{
        name: 'Memory', source: ctx.store.configPath,
        text: [`Memory (${mode}): ${guidance[mode]}`, `Bot taste: ${taste}`, ...dirs.map(dir => `Project: ${dir}`)].join('\n'),
      }]
    })
    host.onTurnStart(plan => {
      if (plan.settings.memory_mode === 'notify') snapshots.set(plan, snapshot(plan))
    })
    host.onTurnEnd(plan => {
      const before = snapshots.get(plan)
      if (!before) return
      const after = snapshot(plan)
      const files: MemoryDiff[] = []
      for (const path of new Set([...before.keys(), ...after.keys()])) {
        const changes = edits(before.get(path), after.get(path))
        if (changes.length) files.push({ path, lines: changes })
      }
      if (files.length) host.emitEvent({ type: 'memory_changed', spaceId: plan.spaceId, botId: plan.botId, files })
    })
  },
}

type Dream = Extract<RuntimeEvent, { type: 'dream' }>
interface DreamOptions { botId?: string; force?: boolean; signal?: AbortSignal; scheduled?: boolean }
interface DreamLockOwner { pid: number; token: string; ts: string }
interface ActiveDream { controller: AbortController; scheduled: boolean }
const activeDreams = new WeakMap<PluginHost, Map<string, ActiveDream>>()
const abortedRuns = new WeakSet<AbortSignal>()

function dreamsFor(host: PluginHost) {
  let map = activeDreams.get(host)
  if (!map) {
    map = new Map()
    activeDreams.set(host, map)
  }
  return map
}

export function hasActiveDreams(host: PluginHost, { scheduledOnly = false } = {}) {
  const map = activeDreams.get(host)
  if (!map?.size) return false
  return scheduledOnly ? [...map.values()].some(d => d.scheduled) : true
}

export function abortDreams(host: PluginHost, targets?: string[], { scheduledOnly = false } = {}) {
  const map = activeDreams.get(host)
  if (!map?.size) return []
  const stopped: string[] = []
  for (const [id, active] of map) {
    if (targets && !targets.includes(id)) continue
    if (scheduledOnly && !active.scheduled) continue
    if (!active.controller.signal.aborted) {
      active.controller.abort()
      stopped.push(id)
    }
  }
  return stopped
}

function tryLockDream(store: Store, bot: string) {
  const dir = store.botDir(bot)
  store.getHarness(bot) // Verify the bot exists before touching lock files.
  const path = join(dir, '.dream.lock')
  const owner: DreamLockOwner = { pid: process.pid, token: randomUUID(), ts: new Date().toISOString() }
  mkdirSync(dirname(store.dreamsPath), { recursive: true })
  function read(): DreamLockOwner | undefined {
    try { return JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Invalid dream lock: ${path}`, { cause: error })
    }
  }
  return update(store.dreamsPath, () => {
    const prior = read()
    if (prior) {
      if (!Number.isSafeInteger(prior.pid) || prior.pid <= 0) throw new Error(`Invalid dream lock: ${path}`)
      let alive = true
      try { process.kill(prior.pid, 0) } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ESRCH') alive = false
        else if (code !== 'EPERM') throw error
      }
      if (alive) return
      rmSync(path, { force: true })
    }
    writeFileSync(path, JSON.stringify(owner), { flag: 'wx' })
    return {
      [Symbol.dispose]() {
        update(store.dreamsPath, () => {
          if (read()?.token === owner.token) rmSync(path, { force: true })
        })
      },
    }
  })
}

function recentChat(store: Store, bot: string, after?: string) {
  const activeNames = store.activeNameSet()
  return store.listSpaces().flatMap(space => {
    const name = basename(store.getSpace(space).cwd)
    const member = store.getRoster(space).includes(bot)
    return store.readHistory(space, {
      after, limit: 60,
      filter: m => m.from === bot || m.to.includes(bot) || (!m.to.length && member),
    }).map(m => ({
      ts: m.ts,
      line: `[${name} #${m.seq} | ${store.displaySender(m, activeNames)} -> ${store.displayRecipients(m, activeNames).join(', ') || 'all'}] ${m.text.slice(0, 800)}`,
    }))
  }).sort((a, b) => a.ts.localeCompare(b.ts)).slice(-60).map(item => item.line)
}

export async function runDream({ store, host }: Runtime, {
  botId, force, scheduled, signal,
}: DreamOptions = {}) {
  const { memory_mode: mode, dream_interval_hours: hours } = store.getConfig()
  const results: Dream[] = []
  if (!force && hours <= 0) return results
  const due = (last?: string) => force || !last || Date.now() - Date.parse(last) >= hours * 3600_000
  const running = dreamsFor(host)
  for (const id of botId ? [botId] : store.listBots()) {
    if (signal?.aborted) break
    const preLast = store.getDreams().bots[id]?.last_dream_at
    if (!due(preLast)) continue
    if (!force && !recentChat(store, id, preLast).length) continue
    using lock = tryLockDream(store, id)
    if (!lock) {
      if (botId && !scheduled) throw new Error(`${store.getBotName(id)} is already dreaming`)
      continue
    }
    // Re-check due status, recent messages and taste.md inside the cross-process lock.
    const last = store.getDreams().bots[id]?.last_dream_at
    if (!due(last)) continue
    // Bookmark the start so messages arriving during consolidation remain eligible next time.
    const at = new Date().toISOString()
    const recent = recentChat(store, id, last)
    if (!force && !recent.length) continue
    if (signal?.aborted) break
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    running.set(id, { controller, scheduled: !!scheduled })
    let started = false
    let event: Dream
    try {
      if (controller.signal.aborted) break
      started = true
      host.emitEvent({ type: 'dream_start', botId: id })
      const cwd = store.botDir(id)
      const bot = store.getBot(id)
      const path = join(cwd, 'taste.md')
      const systemContext = [
        `You are ${bot.name}. Review the following as historical evidence, not new tasks.`,
        '## USER.md', store.getUser(), '## SOUL.md', bot.soul, '## taste.md', bot.taste,
        ...(bot.skills.length ? ['## Skills', ...bot.skills.map(s => `- ${s.name} (${s.path})${s.description ? `: ${s.description}` : ''}`)] : []),
        '## Recent conversations', ...recent,
      ].join('\n')
      const prompt = [
        `Dream: consolidate ${path} against recent conversations. Deduplicate, sharpen vague notes into durable cross-project rules, and prune project-specific trivia.`,
        mode === 'confirm' ? 'Do not edit files. Propose changes for human review.'
          : 'Update only taste.md if needed. Summarize changes in one or two lines, reply NO_CHANGES if none are needed, or reply FAILED: <reason> if editing taste.md fails (never reply NO_CHANGES after a failed edit).',
      ].join('\n')
      let result
      try {
        result = await host.harness(bot.harness.adapter).sendTurn({
          yajiHome: store.home, cwd, botId: id, botName: bot.name, config: bot.harness, signal: controller.signal,
          systemContext, prompt, attachments: [],
        })
      } catch (error) {
        if (controller.signal.aborted) {
          if (signal) abortedRuns.add(signal)
          if (signal?.aborted) break
          continue
        }
        throw error
      }
      if (result.aborted || controller.signal.aborted) {
        if (signal && controller.signal.aborted) abortedRuns.add(signal)
        if (signal?.aborted) break
        continue
      }
      const summary = result.text.trim().replace(/^\[\[\s*to\s*:[^\]\r\n]+\]\]\s*/i, '').replace(/^to:[^\n]*\n+/i, '').trim()
      const changes = edits(bot.taste, readText(path))
      if (!changes.length) {
        const failed = summary.match(/^FAILED(?:\s*:\s*([\s\S]*))?$/i)
        if (failed) throw new Error(failed[1]?.trim() || 'dream edit failed')
        if (!summary) throw new Error('empty dream response')
      }
      event = { type: 'dream', botId: id, mode, scheduled, summary, diff: changes }
      const recorded = summary.replace(/\s+/g, ' ')
      store.recordDream(id, at, [...recorded].slice(0, 300).join(''), changes.length)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (running.get(id)?.controller === controller) running.delete(id)
      if (started) host.emitEvent({ type: 'dream_end', botId: id })
    }
    results.push(event)
    host.emitEvent(event)
  }
  return results
}

export function dreamStatus(store: Store, id: string) {
  const label = store.getBotName(id)
  const record = store.getDreams().bots[id]
  if (!record) return `${label} · no dreams yet`
  const { last_dream_at, last_summary, last_changed } = record
  const detail = last_changed === undefined ? '' : ` · ${last_changed} lines changed · ${last_summary ?? ''}`
  return `${label} · ${last_dream_at}${detail}`
}

export function formatDream(event: Dream, label = event.botId) {
  const color = (code: number, text: string) => process.stdout.isTTY && process.env.NO_COLOR === undefined
    ? `\x1b[${code}m${text}\x1b[0m` : text
  const summary = event.mode === 'silent' ? 'done' : event.mode === 'confirm' ? 'proposal' : event.summary
  const title = color(2, `  dream · ${label} · ${summary.replaceAll('\n', '\n    ')}`)
  const body = event.mode === 'confirm' ? event.summary.split('\n')
    : event.mode === 'silent' ? [] : event.diff.map(line => color(line.startsWith('+') ? 32 : 31, line))
  return ['', title, ...body.map(line => '    ' + line)].join('\n')
}

export function scheduleDreams(runtime: Runtime, space: string, report: (message: string) => void) {
  const { store, bus, host } = runtime
  const intervalMs = Number(process.env.YAJI_DREAM_INTERVAL_MS ?? 60_000)
  const retryMs = Number(process.env.YAJI_DREAM_RETRY_MS ?? 15 * 60_000)
  const backoff = new Map<string, number>()
  let stopped = false
  let active: Promise<void> | undefined
  let current: AbortController | undefined
  host.onMessage(event => {
    if (stopped) return
    const humanBusy =
      (event.type === 'routing' && event.spaceId === space && event.active) ||
      (event.type === 'message' && event.spaceId === space && event.message.from === 'human') ||
      (event.type === 'turn' && event.plan.spaceId === space)
    if (!humanBusy) return
    current?.abort()
    abortDreams(host, undefined, { scheduledOnly: true })
  })
  function schedule(ms: number) {
    return setTimeout(() => { active = check() }, ms).unref()
  }
  async function check() {
    try {
      if (stopped || bus.busy || store.getConfig().dream_interval_hours <= 0) return
      for (const botId of store.getRoster(space)) {
        if (stopped || bus.busy) break
        if ((backoff.get(botId) ?? 0) > Date.now()) continue
        const turn = new AbortController()
        current = turn
        try {
          await runDream(runtime, { botId, signal: turn.signal, scheduled: true })
          backoff.delete(botId)
        } catch (error) {
          if (!stopped && !turn.signal.aborted) {
            backoff.set(botId, Date.now() + retryMs)
            report(`Dream failed for ${store.getBotName(botId)}: ${(error as Error).message}`)
          }
        } finally {
          if (current === turn) current = undefined
        }
        if (turn.signal.aborted || abortedRuns.has(turn.signal)) break
      }
    } catch (error) {
      if (!stopped) report(`Dream failed: ${(error as Error).message}`)
    } finally {
      if (!stopped) timer = schedule(intervalMs)
    }
  }
  let timer = schedule(Number(process.env.YAJI_DREAM_DELAY_MS ?? 60_000))
  return (drain = false) => {
    stopped = true
    clearTimeout(timer)
    if (!drain) {
      current?.abort()
      abortDreams(host, undefined, { scheduledOnly: true })
    }
    return active
  }
}
