import { once } from 'node:events'
import { relative, resolve } from 'node:path'
import { clearScreenDown, createInterface, cursorTo, moveCursor } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { formatExplain } from '../core/context.ts'
import type { Runtime } from '../core/runtime.ts'
import type { ChatMessage, YajiPlugin } from '../core/types.ts'

const help = `/bots  ·  /roster [list | add <bot> | set <bots...>]
/attach <file> [message...]  ·  /history [from] [to]
/explain <bot> [message...]  ·  /debug  ·  /reset [bot]  ·  /compact [bot]
Ctrl+C interrupts a reply or exits when idle.  /exit  ·  /quit`

function color(code: number | string, text: string) {
  return stdout.isTTY && process.env.NO_COLOR === undefined ? `\x1b[${code}m${text}\x1b[0m` : text
}

function message(m: ChatMessage) {
  const who = m.from === 'human' ? color(36, 'you') : color('1;35', m.from)
  const to = m.to.map(id => id === 'human' ? 'you' : id).join(', ') || 'all'
  const files = m.attachments?.map(f => `\n  ↳ ${f.name} · ${f.path}`).join('') ?? ''
  return `\n${who} → ${to}  ${color(2, '#' + m.seq)}\n  ${m.text.replaceAll('\n', '\n  ')}${files}`
}

export function replPlugin({ store, bus }: Runtime, spaceId: string): YajiPlugin {
  const { cwd, project } = store.getSpace(spaceId)
  function bots(ids: string[]) {
    return ids.map(id => {
      const h = store.getHarness(id)
      return `${id} (${[h.adapter, h.model, h.effort].filter(Boolean).join('/')})`
    }).join('  ') || 'No bots. Try /bots or /roster add <bot>.'
  }

  return {
    name: 'surface-repl',
    async setup(host) {
      const roster = store.getRoster(spaceId).join(' · ')
      console.log(color(36, '雅集') + ` · ${cwd}${project ? ' · ' + project : ''}   [${roster}]   ${color(2, '(/help)')}`)
      for (const row of store.readHistory(spaceId, { limit: 10 })) console.log(message(row))

      const prompt = 'you > '
      const rl = createInterface({ input: stdin, output: stdout, prompt, terminal: !!(stdin.isTTY && stdout.isTTY) })
      const closed = once(rl, 'close')
      let ended = false
      rl.once('close', () => { ended = true })
      const jobs = new Set<Promise<void>>()
      let debug = false
      const thinking = new Set<string>()
      const memory = new Map<string, string>()
      const dumb = process.env.TERM === 'dumb'

      function erase(rows: number) {
        cursorTo(stdout, 0)
        if (rows) moveCursor(stdout, 0, -rows)
        clearScreenDown(stdout)
      }

      function draw(line?: string) {
        if (!rl.terminal || ended) {
          if (line) console.log(line)
          return
        }
        if (dumb) erase(rl.getCursorPos().rows)
        else if (line) {
          rl.setPrompt('')
          rl.prompt(true)
          erase(rl.getCursorPos().rows)
        }
        if (line) console.log(line)
        const status = thinking.size ? color(2, `· ${[...thinking].join(', ')} thinking…\n`) : ''
        rl.setPrompt(status + prompt)
        if (dumb) stdout.write(status + prompt + rl.line)
        else rl.prompt(true)
      }

      function finish(id: string, line = '') {
        thinking.delete(id)
        const notes = memory.get(id)
        memory.delete(id)
        draw([line, notes].filter(Boolean).join('\n'))
      }
      host.onMessage(event => {
        switch (event.type) {
          case 'message':
            return finish(event.message.from, message(event.message))
          case 'turn':
            thinking.add(event.plan.botId)
            return draw(debug ? color(2, `· ${event.plan.botId}  ${event.plan.mode}`) : undefined)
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
          case '/help': return draw(help)
          case '/debug':
            debug = !debug
            return draw(`Debug ${debug ? 'on' : 'off'}`)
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
            return draw(formatExplain(bus.preview(spaceId, bot, args.slice(1).join(' ') || `@${bot} …`)))
          case '/reset':
            bus.interrupt(bot)
            store.resetSession(spaceId, bot)
            return draw(`Reset ${bot || 'all sessions'}`)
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
        if (rl.terminal) {
          // Enter moves below the echo and clears rl.line. Measure its wrapped rows before replacing it.
          rl.setPrompt(rl.getPrompt() + input)
          erase(rl.getCursorPos().rows + 1)
          rl.setPrompt(prompt)
        }
        const line = input.trim()
        if (line) {
          const job = handle(line).catch(error => {
            if (!bus.busy) thinking.clear()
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
