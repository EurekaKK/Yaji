import { once } from 'node:events'
import { unwatchFile, watchFile } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { clearScreenDown, createInterface, cursorTo, moveCursor } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { formatExplain } from '../core/context.ts'
import { RELOAD_EXIT_CODE, releaseTarget } from '../core/reload.ts'
import { formatDream, runDream, scheduleDreams } from './memory-dream.ts'
import type { Runtime } from '../core/runtime.ts'
import type { ChatMessage, YajiPlugin } from '../core/types.ts'

const help = `/bots  ·  /roster [list | add <bot> | rm <bot> | remove <bot> | set <bots...>]
/attach <file> [message...]  ·  /history [from] [to]
/explain <bot> [message...]  ·  /debug  ·  /reset [bot]  ·  /compact [bot]  ·  /dream [bot]
Ctrl+C interrupts a reply or exits when idle.  /exit  ·  /quit`

function color(code: number | string, text: string) {
  return stdout.isTTY && process.env.NO_COLOR === undefined ? `\x1b[${code}m${text}\x1b[0m` : text
}

function message(m: ChatMessage, solo: boolean) {
  const who = m.from === 'human' ? color(36, 'you') : color('1;35', m.from)
  const to = m.to.map(id => id === 'human' ? 'you' : id).join(', ') || 'all'
  const direct = m.to.length === 1 && (m.from === 'human' || m.to[0] === 'human')
  const address = solo && direct ? '' : ` → ${to}`
  const files = m.attachments?.map(f => `\n  ↳ ${f.name} · ${f.path}`).join('') ?? ''
  return `\n${who}${address}  ${color(2, '#' + m.seq)}\n  ${m.text.replaceAll('\n', '\n  ')}${files}`
}

export function replPlugin(runtime: Runtime, spaceId: string): YajiPlugin {
  const { store, bus } = runtime
  const { cwd, project } = store.getSpace(spaceId)
  function bots(ids: string[]) {
    const width = Math.max(0, ...ids.map(id => id.length))
    return ids.map(id => {
      const h = store.getHarness(id)
      return `  ${id.padEnd(width)}   ${[h.adapter, h.model, h.effort].filter(Boolean).join('/')}`
    }).join('\n') || 'No bots. Try /bots or /roster add <bot>.'
  }

  return {
    name: 'surface-repl',
    async setup(host) {
      const roster = store.getRoster(spaceId)
      const label = roster.length === 1 ? `${roster[0]} · 1-on-1` : roster.join(' · ') || 'empty'
      const tag = process.env.YAJI_CHANNEL === 'dev' ? ' ' + color(33, '[dev]') : ''
      console.log(color(36, '雅集') + tag + ` · ${cwd}${project ? ' · ' + project : ''}   [${label}]   ${color(2, '(/help)')}`)
      if (process.env.YAJI_RELOADED !== '1') {
        for (const row of store.readHistory(spaceId, { limit: 10 })) console.log(message(row, roster.length <= 1))
      }

      const prompt = 'you > '
      const rl = createInterface({ input: stdin, output: stdout, prompt, terminal: !!(stdin.isTTY && stdout.isTTY) })
      const closed = once(rl, 'close')
      let ended = false
      let draining = false
      rl.once('close', () => { ended = true })
      const jobs = new Set<Promise<void>>()
      const dreams = new Set<AbortController>()
      const dreaming = new Set<string>()
      let debug = false
      const thinking = new Set<string>()
      const previews = new Map<string, string>()
      let paint: NodeJS.Timeout | undefined
      const memory = new Map<string, string>()
      const dumb = process.env.TERM === 'dumb'

      function erase(rows: number) {
        cursorTo(stdout, 0)
        if (rows) moveCursor(stdout, 0, -rows)
        clearScreenDown(stdout)
      }

      function clearPrompt() {
        if (!rl.terminal) return
        // Pasted CJK may wrap without refreshing readline's row cache. Erase the
        // measured rows, then reset the cache without disturbing the draft or cursor.
        erase(rl.getCursorPos().rows)
        Object.assign(rl, { prevRows: 0 })
      }

      function preview(id: string) {
        const text = previews.get(id)
        if (!text) return `· ${id} thinking…`
        const prefix = `· ${id}: `
        const chars = [...text]
        // Use readline's own display-width calculation for wide characters and emoji.
        let start = 0
        let end = chars.length
        while (start < end) {
          const mid = (start + end) >> 1
          rl.setPrompt(prefix + chars.slice(mid).join(''))
          if (rl.getCursorPos().rows) start = mid + 1
          else end = mid
        }
        return prefix + chars.slice(start).join('')
      }

      function draw(line?: string) {
        if (!rl.terminal || ended || draining) {
          if (line) console.log(line)
          return
        }
        clearPrompt()
        if (line) console.log(line)
        const { cursor } = rl
        Object.assign(rl, { cursor: 0 })
        const status = [...thinking].map(preview).concat([...dreaming].map(id => `· ${id} dreaming…`))
        Object.assign(rl, { cursor })
        rl.setPrompt(status.map(text => color(2, text) + '\n').join('') + prompt)
        if (dumb) stdout.write(rl.getPrompt() + rl.line)
        else rl.prompt(true)
      }

      function finish(id: string, line = '') {
        thinking.delete(id)
        previews.delete(id)
        if (!thinking.size) {
          clearTimeout(paint)
          paint = undefined
        }
        const notes = memory.get(id)
        memory.delete(id)
        draw([line, notes].filter(Boolean).join('\n'))
      }
      host.onMessage(event => {
        switch (event.type) {
          case 'dream':
            if (event.scheduled && (event.mode === 'silent' || (!event.diff.length && event.mode !== 'confirm'))) break
            draw(formatDream(event))
            break
          case 'message':
            return finish(event.message.from, message(event.message, store.getRoster(spaceId).length <= 1))
          case 'turn':
            thinking.add(event.plan.botId)
            return draw(debug ? color(2, `· ${event.plan.botId}  ${event.plan.mode}`) : undefined)
          case 'delta': {
            if (!rl.terminal || !thinking.has(event.botId)) break
            const text = (previews.get(event.botId) ?? '') + stripVTControlCharacters(event.chunk)
            previews.set(event.botId, [...text.replace(/\s+/g, ' ')].slice(-stdout.columns).join(''))
            paint ??= setTimeout(() => {
              paint = undefined
              draw()
            }, 50)
            break
          }
          case 'no_reply': return finish(event.botId, debug ? color(2, `· ${event.botId} (NO_REPLY)`) : '')
          case 'interrupted': return finish(event.botId, color(2, `· ${event.botId} interrupted`))
          case 'memory_changed':
            // Snapshots finish before the reply is posted. Display them with its message block.
            memory.set(event.botId, event.files.map(file => {
              const lines = file.lines.map(line => '    ' + color(line.startsWith('+') ? 32 : 31, line))
              return [color(2, `  memory · ${relative(store.home, file.path)}`), ...lines].join('\n')
            }).join('\n'))
            break
          case 'limit': if (debug) draw(`Reached max_auto_turns (${event.max})`)
        }
      })

      async function handle(line: string) {
        const [cmd, ...args] = line.split(/\s+/)
        const bot = args[0]?.replace(/^@/, '')
        switch (cmd) {
          case '/help': return draw('\n' + help)
          case '/debug':
            debug = !debug
            return draw(`\nDebug ${debug ? 'on' : 'off'}`)
          case '/bots': return draw('\n' + bots(store.listBots()))
          case '/roster': {
            const before = store.getRoster(spaceId).length
            const [action, ...rawIds] = args
            const ids = rawIds.map(id => id.replace(/^@/, ''))
            if (action === 'set') store.setRoster(spaceId, ids)
            else if (action === 'add' && ids.length === 1) store.addToRoster(spaceId, ids[0])
            else if ((action === 'rm' || action === 'remove') && ids.length === 1) store.removeFromRoster(spaceId, ids[0])
            else if (action && action !== 'list') throw new Error('/roster [list | add <bot> | rm <bot> | remove <bot> | set <bots...>]')
            const after = store.getRoster(spaceId)
            let note = ''
            if (before === 1 && after.length > 1) note = `\nSwitched to group chat (${after.length} bots)`
            if (before > 1 && after.length === 1) note = `\nSwitched to 1-on-1 with ${after[0]}`
            return draw('\n' + bots(after) + note)
          }
          case '/history': {
            if (args.length > 2 || args.some(s => !/^\d+$/.test(s))) throw new Error('/history [from] [to]')
            const [from, to] = args.map(Number)
            const limit = args.length ? undefined : 20
            const solo = store.getRoster(spaceId).length <= 1
            return draw(store.readHistory(spaceId, { from, to, limit }).map(m => message(m, solo)).join('\n') || '\nNo messages')
          }
          case '/explain':
            if (!bot) throw new Error('/explain <bot> [message...]')
            return draw('\n' + formatExplain(bus.preview(spaceId, bot, args.slice(1).join(' ') || `@${bot} …`)))
          case '/reset':
            bus.interrupt(bot)
            store.resetSession(spaceId, bot)
            return draw(`\nReset ${bot || 'all sessions'}`)
          case '/compact': return draw('\n' + await bus.compact(spaceId, bot))
          case '/dream': {
            const controller = new AbortController()
            dreams.add(controller)
            try {
              const targets = bot ? [bot] : store.listBots()
              if (!targets.length) draw('\nNo available bots to dream')
              for (const id of targets) {
                if (dreaming.has(id)) {
                  draw(`\n${id} is already dreaming`)
                  continue
                }
                dreaming.add(id)
                draw()
                try {
                  await runDream(runtime, { botId: id, force: true, signal: controller.signal })
                } finally {
                  dreaming.delete(id)
                  draw()
                }
              }
            } finally { dreams.delete(controller) }
            break
          }
          case '/exit':
          case '/quit':
            bus.interrupt()
            for (const controller of dreams) controller.abort()
            return rl.close()
          case '/attach': {
            const match = line.match(/^\/attach\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+(.*))?$/)
            if (!match) throw new Error('/attach <file> [message...]')
            const file = resolve(cwd, match[1] ?? match[2] ?? match[3])
            await bus.sendHumanMessage(spaceId, match[4] ?? '', { attachments: [file] })
            break
          }
          default:
            if (cmd.startsWith('/')) throw new Error('Unknown command. Try /help.')
            await bus.sendHumanMessage(spaceId, line)
        }
      }

      function interrupt() {
        if (!bus.busy && !dreams.size) return rl.close()
        for (const controller of dreams) controller.abort()
        bus.interrupt()
        draw(color(90, 'Interrupting…'))
      }
      rl.on('SIGINT', interrupt)
      process.on('SIGINT', interrupt)
      rl.on('line', input => {
        if (rl.terminal) {
          // Enter moves below the echo and clears rl.line. Measure its wrapped rows before replacing it.
          rl.setPrompt(rl.getPrompt() + input)
          erase(rl.getCursorPos().rows + 1)
          rl.setPrompt(prompt)
        }
        const line = input.trim()
        if (line) {
          const job = handle(line).catch(error => {
            if (!bus.busy) {
              thinking.clear()
              previews.clear()
            }
            draw('\n' + color(31, error.message))
          })
          jobs.add(job)
          job.finally(() => jobs.delete(job))
        }
        draw()
      })
      draw()
      const stopDreams = scheduleDreams(runtime, spaceId, draw)
      const marker = join(store.home, 'runtime/.reload')
      async function reload() {
        if (ended || draining) return
        clearPrompt()
        draining = true
        rl.pause()
        await Promise.all([...jobs, stopDreams(true)])
        while (bus.busy && !ended) await delay(25)
        if (ended) return
        console.log(color(2, '· Reloading into new Yaji release…'))
        process.exitCode = RELOAD_EXIT_CODE
        rl.close()
      }
      if (process.env.YAJI_SUPERVISED === '1') {
        watchFile(marker, { interval: 100, persistent: false }, stat => {
          if (stat.nlink) void reload()
        })
        const current = releaseTarget(store.home, 'current')
        if (current && process.env.YAJI_RELEASE && current !== process.env.YAJI_RELEASE) void reload()
      }
      await closed
      clearTimeout(paint)
      if (process.env.YAJI_SUPERVISED === '1') unwatchFile(marker)
      stopDreams()
      await Promise.all(jobs)
      process.off('SIGINT', interrupt)
    },
  }
}
