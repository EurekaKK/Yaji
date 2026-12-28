import { basename, join } from 'node:path'
import { diff } from 'node:util'
import { markdown, readText } from '../core/store.ts'
import type { Runtime } from '../core/runtime.ts'
import type { Store } from '../core/store.ts'
import type { MemoryDiff, RuntimeEvent, TurnContext, YajiPlugin } from '../core/types.ts'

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
      if (files.length) host.emitEvent({ type: 'memory_changed', botId: plan.botId, files })
    })
  },
}

type Dream = Extract<RuntimeEvent, { type: 'dream' }>
interface DreamOptions { botId?: string; force?: boolean; signal?: AbortSignal; scheduled?: boolean }
const pending = new Set<string>()

function recentChat(store: Store, bot: string, after?: string) {
  return store.listSpaces().flatMap(space => {
    const name = basename(store.getSpace(space).cwd)
    const member = store.getRoster(space).includes(bot)
    return store.readHistory(space, {
      after, limit: 60,
      filter: m => m.from === bot || m.to.includes(bot) || (!m.to.length && member),
    }).map(m => ({
      ts: m.ts,
      line: `[${name} #${m.seq} | ${m.from} -> ${m.to.join(', ') || 'all'}] ${m.text.slice(0, 800)}`,
    }))
  }).sort((a, b) => a.ts.localeCompare(b.ts)).slice(-60).map(item => item.line)
}

export async function runDream({ store, host }: Runtime, {
  botId, force, scheduled, signal = new AbortController().signal,
}: DreamOptions = {}) {
  const { memory_mode: mode, dream_interval_hours: hours } = store.getConfig()
  const results: Dream[] = []
  if (!force && hours <= 0) return results
  for (const id of botId ? [botId] : store.listBots()) {
    signal.throwIfAborted()
    const last = store.getDreams().bots[id]?.last_dream_at
    if (!force && last && Date.now() - Date.parse(last) < hours * 3600_000) continue
    const cwd = store.botDir(id)
    if (pending.has(cwd)) {
      if (botId && !scheduled) throw new Error(`${id} is already dreaming`)
      continue
    }
    // Bookmark the start so messages arriving during consolidation remain eligible next time.
    const at = new Date().toISOString()
    const recent = recentChat(store, id, last)
    if (!force && !recent.length) continue
    pending.add(cwd)
    let event: Dream
    try {
      host.emitEvent({ type: 'dream_start', botId: id })
      const bot = store.getBot(id)
      const path = join(cwd, 'taste.md')
      const systemContext = [
        `You are ${id}. Review the following as historical evidence, not new tasks.`,
        '## USER.md', store.getUser(), '## SOUL.md', bot.soul, '## taste.md', bot.taste,
        ...(bot.skills.length ? ['## Skills', ...bot.skills.map(s => `- ${s.name} (${s.path})${s.description ? `: ${s.description}` : ''}`)] : []),
        '## Recent conversations', ...recent,
      ].join('\n')
      const prompt = [
        `Dream: consolidate ${path} against recent conversations. Deduplicate, sharpen vague notes into durable cross-project rules, and prune project-specific trivia.`,
        mode === 'confirm' ? 'Do not edit files. Propose changes for human review.'
          : 'Update only taste.md if needed. Summarize changes in one or two lines or reply NO_CHANGES.',
      ].join('\n')
      const result = await host.harness(bot.harness.adapter).sendTurn({
        yajiHome: store.home, cwd, botId: id, config: bot.harness, signal, systemContext, prompt, attachments: [],
      })
      if (result.aborted) continue
      event = {
        type: 'dream', botId: id, mode, scheduled, summary: result.text.trim().replace(/^to:[^\n]*\n+/i, ''),
        diff: edits(bot.taste, readText(path)),
      }
      const summary = event.summary.replace(/\s+/g, ' ')
      store.recordDream(id, at, [...summary].slice(0, 300).join(''), event.diff.length)
    } finally {
      pending.delete(cwd)
      host.emitEvent({ type: 'dream_end', botId: id })
    }
    results.push(event)
    host.emitEvent(event)
  }
  return results
}

export function dreamStatus(store: Store, id: string) {
  const record = store.getDreams().bots[id]
  if (!record) return `${id} · no dreams yet`
  const { last_dream_at, last_summary, last_changed } = record
  const detail = last_changed === undefined ? '' : ` · ${last_changed} lines changed · ${last_summary ?? ''}`
  return `${id} · ${last_dream_at}${detail}`
}

export function formatDream(event: Dream) {
  const color = (code: number, text: string) => process.stdout.isTTY && process.env.NO_COLOR === undefined
    ? `\x1b[${code}m${text}\x1b[0m` : text
  const summary = event.mode === 'silent' ? 'done' : event.mode === 'confirm' ? 'proposal' : event.summary
  const title = color(2, `  dream · ${event.botId} · ${summary.replaceAll('\n', '\n    ')}`)
  const body = event.mode === 'confirm' ? event.summary.split('\n')
    : event.mode === 'silent' ? [] : event.diff.map(line => color(line.startsWith('+') ? 32 : 31, line))
  return ['', title, ...body.map(line => '    ' + line)].join('\n')
}

export function scheduleDreams(runtime: Runtime, space: string, report: (message: string) => void) {
  const { store, bus } = runtime
  const controller = new AbortController()
  const { signal } = controller
  let stopped = false
  let active: Promise<void> | undefined
  function schedule(ms: number) {
    return setTimeout(() => { active = check() }, ms).unref()
  }
  async function check() {
    try {
      if (bus.busy || store.getConfig().dream_interval_hours <= 0) return
      for (const botId of store.getRoster(space)) {
        if (stopped || bus.busy) break
        await runDream(runtime, { botId, signal, scheduled: true }).catch(error => {
          if (!signal.aborted) report(`Dream failed for ${botId}: ${error.message}`)
        })
      }
    } catch (error) {
      if (!signal.aborted) report(`Dream failed: ${(error as Error).message}`)
    } finally {
      if (!stopped) timer = schedule(60_000)
    }
  }
  let timer = schedule(Number(process.env.YAJI_DREAM_DELAY_MS ?? 60_000))
  return (drain = false) => {
    stopped = true
    clearTimeout(timer)
    if (!drain) controller.abort()
    return active
  }
}
