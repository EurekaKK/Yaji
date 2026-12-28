import { once } from 'node:events'
import { createReadStream, existsSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { clearScreenDown, createInterface, cursorTo, moveCursor, type Key } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { TurnError } from '../core/bus.ts'
import { formatExplain } from '../core/context.ts'
import { RELOAD_EXIT_CODE, releaseTarget } from '../core/reload.ts'
import { dreamStatus, formatDream, runDream, scheduleDreams } from './memory-dream.ts'
import { renderMarkdown } from './markdown-ansi.ts'
import type { Runtime } from '../core/runtime.ts'
import type { ChatMessage, YajiPlugin } from '../core/types.ts'

const help = `/help  ·  /bots  ·  /roster [list | add <bot> | rm <bot> | set <bots...>]
/harness [bot [adapter=… command=… model=… effort=… permission=…]]
/project [list | link <id> | unlink]  ·  /memory  ·  /explain <bot> [msg...]
/now [@bot] <msg>  ·  /stop [bot]  ·  /attach <file> [msg...]
/history [from] [to]  ·  /debug  ·  /reset [bot]  ·  /compact [bot]
/dream [bot | status]  ·  /exit  ·  /quit
Tab completes commands & @bots. End with \\ to continue. Enter sends a paste.
Ctrl+C interrupts a reply or exits when idle.`

const commands = help.match(/\/\w+/g) ?? []
const useColor = stdout.isTTY && process.env.NO_COLOR === undefined

// Match whole local path tokens, including a screenshot pasted directly after Chinese text.
const mediaPath = /(?<![a-zA-Z0-9_./:])(?:"(\/[^"\r\n]+)"|'(\/[^'\r\n]+)'|(\/(?!\/)(?:\\ |[^\s"',，。！？、；])+?\.(?:png|jpe?g|gif|webp|mp4|mov|webm|mp3|wav))(?=$|[\s"'()[\],，。！？、；\p{Script=Han}]))/giu

function media(text: string, attachments: string[] = []) {
  const body = text.replace(mediaPath, (token, double, single, bare) => {
    const path = double ?? single ?? bare.replaceAll('\\ ', ' ')
    if (!/\.(png|jpe?g|gif|webp|mp4|mov|webm|mp3|wav)$/i.test(path)) return token
    if (!existsSync(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return token
    attachments.push(path)
    return ''
  })
  return { text: body === text ? text : body.trim(), attachments }
}

function color(code: number | string, text: string) {
  return useColor ? `\x1b[${code}m${text}\x1b[0m` : text
}

function message(m: ChatMessage, solo: boolean) {
  const who = m.from === 'human' ? color(36, 'you') : color('1;35', m.from)
  const to = m.to.map(id => id === 'human' ? 'you' : id).join(', ') || 'all'
  const direct = m.to.length === 1 && (m.from === 'human' || m.to[0] === 'human')
  const address = solo && direct ? '' : ` → ${to}`
  const files = m.attachments?.map(f => `\n  ↳ ${f.name} · ${f.path}`).join('') ?? ''
  const body = m.from === 'human' || m.from === 'system' ? stripVTControlCharacters(m.text)
    : renderMarkdown(m.text, { color: useColor, width: (stdout.columns || 80) - 2 })
  return `\n${who}${address}  ${color(2, '#' + m.seq)}\n  ${body.replaceAll('\n', '\n  ')}${files}`
}

export function replPlugin(runtime: Runtime, spaceId: string): YajiPlugin {
  const { store, bus } = runtime
  const { cwd, project } = store.getSpace(spaceId)
  function bots(ids: string[]) {
    const width = Math.max(0, ...ids.map(id => id.length))
    return ids.map(id => {
      const h = store.getHarness(id)
      return `  ${id.padEnd(width)}   ${[h.adapter, h.model || 'default', h.effort].filter(Boolean).join('/')}`
    }).join('\n') || 'No bots. Try /bots or /roster add <bot>.'
  }

  async function memoryReport() {
    function file(path: string) {
      const stat = statSync(path, { throwIfNoEntry: false })
      const info = stat ? `${stat.size} B · ${stat.mtime.toISOString()}` : 'missing'
      return `  ${relative(store.home, path)} · ${info}`
    }
    const lines = ['User', file(store.userPath), 'Bots']
    for (const bot of store.getRoster(spaceId)) {
      const dir = store.botDir(bot)
      const skills = store.listBotSkills(bot).map(s => s.path)
      for (const path of [join(dir, 'SOUL.md'), join(dir, 'taste.md'), ...skills]) lines.push(file(path))
    }
    const { project } = store.getSpace(spaceId)
    if (project) {
      lines.push('Project')
      for (const name of store.projectFiles(project)) lines.push(file(join(store.projectDir(project), name)))
    }
    const path = store.chatPath(spaceId)
    let count = 0
    for await (const line of createInterface({ input: createReadStream(path) })) if (line) count++
    lines.push(`Chat · ${count} messages`, file(path))
    return lines.join('\n')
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
      const rl = createInterface({
        input: stdin, output: stdout, prompt, terminal: !!(stdin.isTTY && stdout.isTTY),
        completer(line: string): [string[], string] {
          const choices = line.startsWith('@') ? [...store.getRoster(spaceId), 'all'].map(id => '@' + id) : commands
          return [choices.filter(choice => line && choice.startsWith(line)), line]
        },
      })
      const closed = once(rl, 'close')
      let ended = false
      let draining = false
      rl.once('close', () => { ended = true })
      const jobs = new Set<Promise<void>>()
      const dreams = new Set<AbortController>()
      const dreaming = new Set<string>()
      let debug = false
      const thinking = new Map<string, { activity?: string; preview?: string; queued?: number }>()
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
        const state = thinking.get(id)!
        const text = state.preview || state.activity
        const suffix = state.queued ? ` (${state.queued} queued)` : ''
        if (!text) return `· ${id} thinking…${suffix}`
        const prefix = `· ${id}: `
        const chars = [...text]
        // Use readline's own display-width calculation for wide characters and emoji.
        // Keep the verb of a long action and the newest text of a streaming reply.
        const clip = (n: number) => state.preview ? chars.slice(n).join('') : chars.slice(0, chars.length - n).join('')
        let start = 0
        let end = chars.length
        while (start < end) {
          const mid = (start + end) >> 1
          rl.setPrompt(prefix + clip(mid) + suffix)
          if (rl.getCursorPos().rows) start = mid + 1
          else end = mid
        }
        return prefix + clip(start) + suffix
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
        const status = [...thinking.keys()].map(preview).concat([...dreaming].map(id => `· ${id} dreaming…`))
        Object.assign(rl, { cursor })
        rl.setPrompt(status.map(text => color(2, text) + '\n').join('') + prompt)
        if (dumb) stdout.write(rl.getPrompt() + rl.line)
        else rl.prompt(true)
      }

      function finish(id: string, line = '') {
        thinking.delete(id)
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
          case 'dream_start':
            dreaming.add(event.botId)
            return draw()
          case 'dream_end':
            dreaming.delete(event.botId)
            return draw()
          case 'dream':
            if (event.scheduled && (event.mode === 'silent' || (!event.diff.length && event.mode !== 'confirm'))) break
            draw(formatDream(event))
            break
          case 'message':
            return finish(event.message.from, message(event.message, store.getRoster(spaceId).length <= 1))
          case 'turn':
            thinking.set(event.plan.botId, {})
            return draw(debug ? color(2, `· ${event.plan.botId}  ${event.plan.mode}`) : undefined)
          case 'queue': {
            const state = thinking.get(event.botId)
            if (state) state.queued = event.count
            return draw()
          }
          case 'activity':
          case 'delta': {
            const state = thinking.get(event.botId)
            if (!rl.terminal || !state) break
            if (event.type === 'activity') {
              state.activity = stripVTControlCharacters(event.text).replace(/\s+/g, ' ')
              state.preview = undefined
            } else {
              const text = (state.preview ?? '') + stripVTControlCharacters(event.chunk)
              state.preview = [...text.replace(/\s+/g, ' ')].slice(-stdout.columns).join('')
            }
            paint ??= setTimeout(() => {
              paint = undefined
              draw()
            }, 50)
            break
          }
          case 'turn_error': return finish(event.botId, color(31, `· ${event.botId}: ${stripVTControlCharacters(event.error)}`))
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

      async function send(text: string, interrupt = false, files?: string[]) {
        const parsed = media(text, files)
        if (!parsed.text.trim() && !parsed.attachments.length) throw new Error('Missing message')
        await bus.sendHumanMessage(spaceId, parsed.text, { attachments: parsed.attachments, interrupt })
      }

      async function handle(line: string) {
        if (!line.startsWith('/')) return send(line)
        const [cmd, ...args] = line.split(/\s+/)
        if (cmd === '/now') return send(line.slice(cmd.length).trimStart(), true)
        if (cmd === '/attach') {
          const match = line.match(/^\/attach\s+(?:"([^"\n]+)"|'([^'\n]+)'|((?:\\ |\S)+))(?:\s+([\s\S]*))?$/)
          if (!match) throw new Error('/attach <file> [message...]')
          const file = resolve(cwd, match[1] ?? match[2] ?? match[3].replaceAll('\\ ', ' '))
          return send(match[4] ?? '', false, [file])
        }
        if (line.includes('\n') || /[/.]/.test(cmd.slice(1))) return send(line)
        const bot = args[0]?.replace(/^@/, '')
        switch (cmd) {
          case '/help': return draw('\n' + help)
          case '/debug':
            debug = !debug
            return draw(`\nDebug ${debug ? 'on' : 'off'}`)
          case '/bots': return draw('\n' + bots(store.listBots()))
          case '/harness': {
            if (args.length && !bot) throw new Error('/harness [bot [key=value ...]]')
            if (bot && !store.listBots().includes(bot)) throw new Error(`Unknown bot: ${bot}`)
            const keys = ['adapter', 'command', 'model', 'effort', 'permission'] as const
            if (bot && args.length > 1) {
              const config = store.getHarness(bot)
              for (const arg of args.slice(1)) {
                const split = arg.indexOf('=')
                const key = keys.find(k => k === arg.slice(0, split))
                if (split < 1 || !key) throw new Error(`Expected ${keys.join('|')}=value, got ${arg}`)
                const value = arg.slice(split + 1)
                if (key === 'adapter' || key === 'model' || value) config[key] = value
                else delete config[key]
              }
              runtime.host.harness(config.adapter)
              if (config.adapter === 'acp') {
                if (!config.command) throw new Error('ACP requires command=<bin>')
              } else {
                delete config.command
              }
              store.setHarness(bot, config)
            }
            const lines = (bot ? [bot] : store.getRoster(spaceId)).map(id => {
              const config = store.getHarness(id)
              return `${id} · ${keys.map(key => key + '=' + (config[key] || 'default')).join(' ')}`
            })
            if (args.length > 1) lines.push('Global harness saved. Changed settings trigger an anchored handoff on the next turn.')
            return draw('\n' + (lines.join('\n') || 'No bots in this room'))
          }
          case '/project': {
            if (args[0] === 'list' && args.length === 1) return draw('\n' + (store.listProjects().join('\n') || 'No projects'))
            if (args[0] === 'link' && args.length === 2) store.linkProject(spaceId, args[1])
            else if (args[0] === 'unlink' && args.length === 1) store.linkProject(spaceId)
            else if (args.length) throw new Error('/project [list | link <id> | unlink]')
            const { project } = store.getSpace(spaceId)
            const count = project ? store.projectFiles(project).length : 0
            return draw('\nProject · ' + (project ? `${project} (${count} ${count === 1 ? 'file' : 'files'})` : 'none'))
          }
          case '/memory': return draw('\n' + await memoryReport())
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
            bus.interrupt(bot ? [bot] : undefined, { resume: false })
            store.resetSession(spaceId, bot)
            return draw(`\nReset ${bot || 'all sessions'}`)
          case '/compact': return draw('\n' + await bus.compact(spaceId, bot))
          case '/stop':
            if (args.length > 1 || (args.length && !bot)) throw new Error('/stop [bot]')
            bus.interrupt(bot ? [bot] : undefined)
            return
          case '/dream': {
            if (args[0] === 'status') return draw('\n' + store.listBots().map(id => dreamStatus(store, id)).join('\n'))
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
                await runDream(runtime, { botId: id, force: true, signal: controller.signal })
              }
            } finally { dreams.delete(controller) }
            break
          }
          case '/exit':
          case '/quit': return quit()
          default: throw new Error('Unknown command. Try /help.')
        }
      }

      let paste: string | undefined
      let submitted: string | undefined
      function capture(_char: string, key: Key) {
        // Node decodes paste markers across input chunks. Consume them before
        // readline treats embedded returns, tabs or control keys as commands.
        if (key.name === 'paste-start') paste = ''
        else if (key.name === 'paste-end' && paste !== undefined) {
          const text = stripVTControlCharacters(paste).replace(/\r\n?/g, '\n')
          const { line, cursor } = rl
          Object.assign(rl, { line: line.slice(0, cursor) + text + line.slice(cursor), cursor: cursor + text.length })
          paste = undefined
          rl.prompt(true)
        } else if (paste !== undefined) {
          if (key.ctrl && key.name === 'c') return
          paste += key.sequence ?? ''
        } else if (key.name === 'return' || key.name === 'enter') {
          if (rl.cursor !== rl.line.length || !rl.line.endsWith('\\')) {
            // Node 24's history manager can reverse multiline input and join it with CR.
            submitted = rl.line
            return
          }
          Object.assign(rl, { line: rl.line.slice(0, -1) + '\n' })
          rl.prompt(true)
        } else return
        key.name = 'escape' // readline ignores this key
      }
      let pasteEnabled = rl.terminal
      function disablePaste() {
        if (!pasteEnabled) return
        pasteEnabled = false
        stdin.off('keypress', capture)
        stdout.write('\x1b[?2004l')
      }
      function quit(signal?: NodeJS.Signals) {
        if (signal === 'SIGTERM') process.exitCode = 143
        bus.interrupt()
        for (const controller of dreams) controller.abort()
        rl.close()
      }
      if (pasteEnabled) {
        process.once('SIGTERM', quit)
        stdin.prependListener('keypress', capture)
        rl.once('close', disablePaste)
        stdout.write('\x1b[?2004h')
      }
      function interrupt() {
        paste = undefined
        if (!bus.busy && !dreams.size) return rl.close()
        for (const controller of dreams) controller.abort()
        bus.interrupt()
        draw(color(90, 'Interrupting…'))
      }
      rl.on('SIGINT', interrupt)
      process.on('SIGINT', interrupt)
      function report(error: Error) {
        if (error instanceof AggregateError) return error.errors.forEach(report)
        if (!(error instanceof TurnError)) draw('\n' + color(31, error.message))
      }
      rl.on('line', input => {
        input = submitted ?? input
        submitted = undefined
        if (rl.terminal) {
          // Enter moves below the echo and clears rl.line. Measure its wrapped rows before replacing it.
          rl.setPrompt(rl.getPrompt() + input)
          erase(rl.getCursorPos().rows + 1)
          rl.setPrompt(prompt)
        }
        const line = input.includes('\n') ? input : input.trim()
        if (line.trim()) {
          const job = handle(line).catch(report)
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
        disablePaste()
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
      process.off('SIGTERM', quit)
      clearTimeout(paint)
      if (process.env.YAJI_SUPERVISED === '1') unwatchFile(marker)
      await Promise.all([...jobs, stopDreams()])
      stdin.unref?.()
      process.off('SIGINT', interrupt)
    },
  }
}
