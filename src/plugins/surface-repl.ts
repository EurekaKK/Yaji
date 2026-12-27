import { once } from 'node:events'
import { resolve } from 'node:path'
import { clearLine, createInterface, cursorTo } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { formatExplain } from '../core/context.ts'
import type { Runtime } from '../core/runtime.ts'
import type { ChatMessage, YajiPlugin } from '../core/types.ts'

const help = `/bots  ·  /roster [list | add <bot> | set <bots...>]
/attach <file> [message...]  ·  /history [from] [to]
/explain <bot> [message...]  ·  /reset [bot]  ·  /compact [bot]
Ctrl+C interrupts a reply or exits when idle.  /exit  ·  /quit`

function color(code: number, text: string) {
  return stdout.isTTY && process.env.NO_COLOR === undefined ? `\x1b[${code}m${text}\x1b[0m` : text
}

function message(m: ChatMessage) {
  const who = m.from === 'human' ? color(36, 'you') : color(35, '@' + m.from)
  const files = m.attachments?.map(f => `\n  ↳ ${f.name} · ${f.path}`).join('') ?? ''
  return `${color(90, '#' + m.seq)} ${who}  ${m.text}${files}`
}

export function replPlugin({ store, bus }: Runtime, spaceId: string): YajiPlugin {
  const { cwd, project } = store.getSpace(spaceId)
  function bots(ids: string[]) {
    return ids.map(id => {
      const h = store.getHarness(id)
      return `@${id} (${[h.adapter, h.model, h.effort].filter(Boolean).join('/')})`
    }).join('  ') || 'No bots. Try /bots or /roster add <bot>.'
  }

  return {
    name: 'surface-repl',
    async setup(host) {
      console.log(color(36, '雅集  /  Yaji') + `  ${cwd}${project ? ' · ' + project : ''}  ·  /help`)
      console.log(bots(store.getRoster(spaceId)))
      for (const row of store.readHistory(spaceId, { limit: 10 })) console.log(message(row))

      const rl = createInterface({ input: stdin, output: stdout, prompt: 'you > ' })
      const closed = once(rl, 'close')
      let ended = false
      rl.once('close', () => { ended = true })
      const jobs = new Set<Promise<void>>()
      // Only the unfinished line of each stream is transient. Final text comes from the log.
      const streams = new Map<string, string>()
      function draw(line?: string) {
        if (!rl.terminal || ended) {
          if (line) console.log(line)
          return
        }
        if (process.env.TERM === 'dumb') {
          clearLine(stdout, 0)
          cursorTo(stdout, 0)
          if (line) console.log(line)
          const live = [...streams].map(([id, text]) => `@${id} ${text}  `).join('')
          stdout.write(live + 'you > ' + rl.line)
          return
        }
        if (line) {
          rl.setPrompt('')
          rl.prompt(true)
          clearLine(stdout, 0)
          cursorTo(stdout, 0)
          console.log(line)
        }
        const previews = [...streams].map(([id, text]) => `${color(35, '@' + id)}  ${text}\n`)
        rl.setPrompt(previews.join('') + 'you > ')
        rl.prompt(true)
      }
      host.onMessage(event => {
        switch (event.type) {
          case 'delta': {
            if (!rl.terminal) return
            const text = (streams.get(event.botId) ?? '') + event.chunk
            streams.set(event.botId, text.replace(/\s+/g, ' ').slice(-Math.max(20, stdout.columns - 20)))
            return draw()
          }
          case 'message':
            streams.delete(event.message.from)
            if (event.message.from !== 'human') draw(message(event.message))
            break
          case 'turn': return draw(color(90, `· @${event.plan.botId}  ${event.plan.mode}`))
          case 'no_reply':
          case 'interrupted':
            streams.delete(event.botId)
            return draw(color(90, `· @${event.botId} (${event.type === 'no_reply' ? 'NO_REPLY' : 'interrupted'})`))
          case 'memory_changed':
            for (const file of event.files) {
              const lines = file.lines.map(line => color(line.startsWith('+') ? 32 : 31, line))
              draw([`@${event.botId} · ${file.path}`, ...lines].join('\n'))
            }
            break
          case 'limit': draw(`Reached max_auto_turns (${event.max})`)
        }
      })

      async function handle(line: string) {
        const [cmd, ...args] = line.split(/\s+/)
        const bot = args[0]?.replace(/^@/, '')
        switch (cmd) {
          case '/help': return draw(help)
          case '/bots': return draw(bots(store.listBots()))
          case '/roster': {
            const [action, ...rawIds] = args
            const ids = rawIds.map(id => id.replace(/^@/, ''))
            if (action === 'set') store.setRoster(spaceId, ids)
            else if (action === 'add' && ids.length === 1) store.setRoster(spaceId, [...store.getRoster(spaceId), ...ids])
            else if (action && action !== 'list') throw new Error('/roster [list | add <bot> | set <bots...>]')
            return draw(bots(store.getRoster(spaceId)))
          }
          case '/history': {
            if (args.length > 2 || args.some(s => !/^\d+$/.test(s))) throw new Error('/history [from] [to]')
            const [from, to] = args.map(Number)
            return draw(store.readHistory(spaceId, { from, to }).map(message).join('\n') || 'No messages')
          }
          case '/explain':
            if (!bot) throw new Error('/explain <bot> [message...]')
            return draw(formatExplain(bus.preview(spaceId, bot, args.slice(1).join(' ') || '@' + bot)))
          case '/reset':
            bus.interrupt(bot)
            store.resetSession(spaceId, bot)
            return draw(`Reset ${bot ? '@' + bot : 'all sessions'} · next turn uses anchored handoff`)
          case '/compact': return draw(await bus.compact(spaceId, bot))
          case '/exit':
          case '/quit':
            bus.interrupt()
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
        if (!bus.busy) return rl.close()
        bus.interrupt()
        draw(color(90, 'Interrupting…'))
      }
      rl.on('SIGINT', interrupt)
      process.on('SIGINT', interrupt)
      rl.on('line', input => {
        const line = input.trim()
        if (line) {
          const job = handle(line).catch(error => {
            streams.clear()
            draw(color(31, error.message))
          })
          jobs.add(job)
          job.finally(() => jobs.delete(job))
        }
        draw()
      })
      draw()
      await closed
      await Promise.all(jobs)
      process.off('SIGINT', interrupt)
    },
  }
}
