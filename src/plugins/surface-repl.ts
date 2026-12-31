import { once } from 'node:events'
import { createReadStream, existsSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { clearScreenDown, createInterface, cursorTo, moveCursor, type Key } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { TurnError } from '../core/bus.ts'
import { formatExplain } from '../core/context.ts'
import { physicalPath } from '../core/store.ts'
import { RELOAD_EXIT_CODE, releaseTarget } from '../core/reload.ts'
import { abortDreams, dreamStatus, formatDream, hasActiveDreams, runDream, scheduleDreams } from './memory-dream.ts'
import { defaultRouteTimeout } from './router.ts'
import { clipWidth, displayWidth, graphemeWidth, renderMarkdown, splitGraphemes } from './markdown-ansi.ts'
import type { Runtime } from '../core/runtime.ts'
import type { ChatMessage, HarnessConfig, RouterConfig, YajiPlugin } from '../core/types.ts'

const help = `/help  ·  /bots  ·  /roster [list | add <bot> | rm <bot> | set <bots...>]
/harness [bot [adapter=… command=… model=… effort=… permission=…]]
/router [on | off] [adapter=… command=… model=… effort=… timeout_ms=…]
/project [list | link <id> | unlink]  ·  /memory  ·  /explain <bot> [msg...]
/now [@bot] <msg>  ·  /stop [bot]  ·  /attach <file> [msg...]
/history [from] [to]  ·  /debug  ·  /compact [bot]
/new [bot] starts fresh  ·  /reset [bot] keeps recent context
/dream [bot | status]  ·  /clear (Ctrl+L)  ·  /exit  ·  /quit
Tab completes commands & @bots. Enter sends the draft.
Group chat: @bot addresses, @all broadcasts; plain text broadcasts (or auto-routes).
New line: Shift+Enter, Alt+Enter, Ctrl+J or a trailing \\ then Enter.
Ctrl+C interrupts a reply or exits when idle.`

const commands = [...new Set(help.match(/\/\w+/g) ?? [])]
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
  const { cwd } = store.getSpace(spaceId)
  const location = cwd === physicalPath(join(store.home, 'lounge')) ? 'lounge' : cwd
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
      function banner() {
        const { project } = store.getSpace(spaceId)
        const roster = store.getRoster(spaceId)
        const label = roster.length === 1 ? `${roster[0]} · 1-on-1` : roster.join(' · ') || 'empty'
        const tag = process.env.YAJI_CHANNEL === 'dev' ? ' ' + color(33, '[dev]') : ''
        return color(36, '雅集') + tag + ` · ${location}${project ? ' · ' + project : ''}   [${label}]   ${color(2, '(/help)')}`
      }
      console.log(banner())
      if (process.env.YAJI_RELOADED !== '1') {
        const solo = store.getRoster(spaceId).length <= 1
        for (const row of store.readHistory(spaceId, { limit: 10 })) console.log(message(row, solo))
      }

      const prompt = 'you > '
      const dumb = process.env.TERM === 'dumb'
      const isTTY = !!(stdin.isTTY && stdout.isTTY)
      const pinned = isTTY && !dumb
      const completer = (line: string): [string[], string] => {
        const choices = line.startsWith('@') ? [...store.getRoster(spaceId), 'all'].map(id => '@' + id) : commands
        const hits = choices.filter(choice => line && choice.startsWith(line))
        if (line.startsWith('@') && hits.length === 1) hits[0] += ' '
        return [hits, line]
      }
      let pinnedReady = false
      let ended = false
      let draining = false
      let needsComposerPaint = false
      let renderComposer: () => void = () => {}
      const sink = pinned ? (() => {
        const stream = Object.assign(new Writable({
          write(_chunk, _enc, cb) {
            if (pinnedReady && !ended && !draining && !needsComposerPaint) {
              needsComposerPaint = true
              queueMicrotask(() => {
                if (needsComposerPaint && pinnedReady && !ended && !draining) {
                  needsComposerPaint = false
                  renderComposer()
                }
              })
            }
            cb()
          },
        }), { isTTY: true })
        Object.defineProperties(stream, {
          columns: { get: () => stdout.columns || 80 },
          rows: { get: () => stdout.rows || 24 },
        })
        return stream
      })() : stdout
      const rl = createInterface({
        input: stdin, output: sink, prompt, terminal: isTTY, completer,
      })
      const closed = once(rl, 'close')
      rl.once('close', () => { ended = true })
      const jobs = new Set<Promise<void>>()
      const dreams = new Set<AbortController>()
      const dreaming = new Set<string>()
      let debug = false
      let routing = false
      let completionHint: string | undefined
      const thinking = new Map<string, { activity?: string; preview?: string; queued?: number }>()
      let paint: NodeJS.Timeout | undefined
      const memory = new Map<string, string>()
      let prevScrollBottom = 0
      let logRow = 0

      function shortLocation() {
        if (location === 'lounge') return 'lounge'
        const home = homedir()
        if (location === home) return '~'
        if (location.startsWith(home + sep)) return '~' + location.slice(home.length)
        return location
      }

      function statusBar(cols: number) {
        const { project } = store.getSpace(spaceId)
        const roster = store.getRoster(spaceId)
        const cfg = store.getConfig()
        const devTag = process.env.YAJI_CHANNEL === 'dev' ? ' [dev]' : ''
        const rosterLabel = roster.length === 1 ? `${roster[0]} · 1-on-1` : roster.join(' · ') || 'empty'
        const tailParts: { text: string; styled: string }[] = []
        const addTail = (text: string, styled = text) => tailParts.push({ text, styled })
        if (project) addTail(`proj:${project}`, color(2, `proj:${project}`))
        addTail(rosterLabel, color('1', rosterLabel))
        if (roster.length > 1) {
          const smart = cfg.router?.enabled === true
          addTail(smart ? 'router:on' : 'broadcast', smart ? color(32, 'router:on') : color(2, 'broadcast'))
        }
        if (debug) addTail('debug', color(33, 'debug'))
        if (cfg.memory_mode !== 'notify') addTail(`mem:${cfg.memory_mode}`, color(33, `mem:${cfg.memory_mode}`))

        const sepPlain = ' · '
        const sepStyled = color(2, sepPlain)
        const build = (loc: string) => {
          const parts = [
            { text: loc + devTag, styled: color(36, loc) + (devTag ? ' ' + color(33, '[dev]') : '') },
            ...tailParts,
          ]
          return {
            plain: parts.map(p => p.text).join(sepPlain),
            styled: parts.map(p => p.styled).join(sepStyled),
          }
        }
        const rightPlain = '(/help)'
        const rightStyled = color(2, rightPlain)
        const rightW = displayWidth(rightPlain)
        const fullLoc = shortLocation()
        const compactLoc = location === 'lounge' ? 'lounge' : basename(location) || fullLoc
        let bar = build(fullLoc)
        if (displayWidth(bar.plain) + 2 + rightW > cols && compactLoc !== fullLoc) {
          bar = build(compactLoc)
        }
        if (displayWidth(bar.plain) > cols) {
          // Shrink only the directory name first so roster, project, router:on and debug stay visible & styled.
          const tailPlain = tailParts.map(p => p.text).join(sepPlain)
          const fixedW = displayWidth(devTag) + (tailPlain ? displayWidth(sepPlain + tailPlain) : 0)
          const locBudget = cols - fixedW
          if (locBudget >= 6) {
            bar = build(clipWidth(compactLoc, locBudget - 1) + '…')
          }
        }
        const leftW = displayWidth(bar.plain)
        if (leftW + 2 + rightW <= cols) {
          return bar.styled + ' '.repeat(cols - leftW - rightW) + rightStyled
        }
        if (leftW <= cols) return bar.styled
        return color(2, clipWidth(bar.plain, Math.max(1, cols - 1)) + '…')
      }

      function activityLines(cols: number) {
        const items: string[] = []
        if (routing) items.push(clipWidth('· routing…', cols))
        for (const id of thinking.keys()) {
          const state = thinking.get(id)!
          const text = state.preview || state.activity
          const suffix = state.queued ? ` (${state.queued} queued)` : ''
          if (!text) {
            items.push(clipWidth(`· ${id} thinking…${suffix}`, cols))
            continue
          }
          const prefix = `· ${id}: `
          const budget = Math.max(1, cols - displayWidth(prefix) - displayWidth(suffix))
          const clipped = state.preview ? clipWidth(text, budget, true) : clipWidth(text, budget, false)
          items.push(prefix + clipped + suffix)
        }
        for (const id of dreaming) items.push(clipWidth(`· ${id} dreaming…`, cols))
        if (completionHint) items.push(clipWidth(completionHint, cols))
        return items
      }

      function layoutInput(promptStr: string, line: string, cursor: number, width: number) {
        const lines = [promptStr]
        let row = 0
        let col = displayWidth(promptStr)
        let cursorRow = 0
        let cursorCol = col
        let found = false
        let offset = 0
        for (const seg of splitGraphemes(line)) {
          const displaySeg = seg === '\t' ? '    ' : seg
          const w = seg === '\t' ? 4 : seg === '\n' ? 0 : graphemeWidth(seg)
          if (seg !== '\n' && (col >= width || col + w > width)) {
            lines.push('')
            row++
            col = 0
          }
          if (!found && offset >= cursor) {
            cursorRow = row
            cursorCol = Math.min(col, Math.max(0, width - 1))
            found = true
          }
          if (seg === '\n') {
            lines.push('')
            row++
            col = 0
          } else {
            lines[row] += displaySeg
            col += w
          }
          offset += seg.length
        }
        if (!found) {
          if (col >= width) {
            lines.push('')
            row++
            col = 0
          }
          cursorRow = row
          cursorCol = col
        }
        return { lines, cursorRow, cursorCol }
      }

      function erase(rows: number) {
        cursorTo(stdout, 0)
        if (rows) moveCursor(stdout, 0, -rows)
        clearScreenDown(stdout)
      }

      function clearPrompt() {
        if (!rl.terminal || pinned) return
        erase(rl.getCursorPos().rows)
        Object.assign(rl, { prevRows: 0 })
      }

      function paintPinned(logLine?: string, { resetClear = false, resized = false } = {}) {
        needsComposerPaint = false
        const cols = Math.max(20, stdout.columns || 80)
        const rows = Math.max(8, stdout.rows || 24)
        const maxInputRows = Math.max(1, Math.min(8, Math.floor(rows / 3)))
        const maxActivityRows = Math.max(1, Math.min(4, Math.max(1, rows - maxInputRows - 4)))
        const activities = activityLines(cols)
        const visibleActivities = activities.length <= maxActivityRows
          ? activities
          : [...activities.slice(0, maxActivityRows - 1), `· +${activities.length - maxActivityRows + 1} more active…`]
        const activityRows = Math.max(1, visibleActivities.length)
        const layout = layoutInput(prompt, rl.line, rl.cursor, cols)
        const inputRows = Math.min(maxInputRows, layout.lines.length)
        const winStart = layout.lines.length <= inputRows ? 0
          : Math.max(0, Math.min(layout.lines.length - inputRows, layout.cursorRow - inputRows + 1))
        const visibleInput = layout.lines.slice(winStart, winStart + inputRows)
        const cursorRowInWin = layout.cursorRow - winStart

        const statusRow = rows
        const inputTop = statusRow - inputRows
        const sepRow = inputTop - 1
        const activityTop = sepRow - activityRows
        const scrollBottom = Math.max(2, activityTop - 1)

        let buf = '\x1b[?2026h'
        if (resetClear) {
          buf += '\x1b[r\x1b[2J\x1b[3J\x1b[H'
          prevScrollBottom = scrollBottom
          logRow = 0
          buf += `\x1b[1;${scrollBottom}r`
        } else if (!pinnedReady) {
          const reserve = rows - scrollBottom
          buf += '\n'.repeat(reserve)
          buf += `\x1b[1;${scrollBottom}r`
          prevScrollBottom = scrollBottom
          logRow = scrollBottom
          pinnedReady = true
        } else if (resized) {
          buf += `\x1b[r\x1b[1;${scrollBottom}r`
          prevScrollBottom = scrollBottom
          logRow = Math.min(logRow, scrollBottom)
        } else if (prevScrollBottom !== scrollBottom) {
          if (scrollBottom < prevScrollBottom) {
            const delta = prevScrollBottom - scrollBottom
            if (logRow > scrollBottom) {
              buf += `\x1b[1;${prevScrollBottom}r\x1b[${prevScrollBottom};1H` + '\n'.repeat(delta)
              logRow = scrollBottom
            }
            buf += `\x1b[1;${scrollBottom}r`
          } else {
            for (let r = prevScrollBottom + 1; r <= scrollBottom; r++) buf += `\x1b[${r};1H\x1b[2K`
            buf += `\x1b[1;${scrollBottom}r`
          }
          prevScrollBottom = scrollBottom
        }

        if (logLine !== undefined && logLine !== '') {
          const lines = logLine.split('\n')
          if (logRow > 0) buf += `\x1b[${Math.min(logRow, scrollBottom)};1H`
          for (const line of lines) {
            if (logRow === 0) {
              logRow = 1
              buf += `\x1b[1;1H\x1b[2K${line}`
            } else {
              buf += `\n\x1b[1G\x1b[2K${line}`
              if (logRow < scrollBottom) logRow++
            }
            const wrapped = Math.max(1, Math.ceil(Math.max(1, displayWidth(line)) / cols))
            logRow = Math.min(scrollBottom, logRow + wrapped - 1)
          }
        }

        for (let i = 0; i < activityRows; i++) {
          const r = activityTop + i
          const text = visibleActivities[i] ?? ''
          buf += `\x1b[${r};1H\x1b[2K` + (text ? color(2, text) : '')
        }

        const scrollTag = layout.lines.length > inputRows ? ` (${winStart + 1}-${winStart + inputRows}/${layout.lines.length}) ` : ''
        const ruleCols = Math.max(0, cols - displayWidth(scrollTag))
        buf += `\x1b[${sepRow};1H\x1b[2K` + color(2, '─'.repeat(ruleCols) + scrollTag)

        for (let i = 0; i < inputRows; i++) {
          const r = inputTop + i
          buf += `\x1b[${r};1H\x1b[2K${visibleInput[i] ?? ''}`
        }

        buf += `\x1b[${statusRow};1H\x1b[2K${statusBar(cols)}`
        const finalRow = inputTop + cursorRowInWin
        const finalCol = Math.min(cols, layout.cursorCol + 1)
        buf += `\x1b[${finalRow};${finalCol}H\x1b[?2026l`
        stdout.write(buf)
      }

      renderComposer = () => paintPinned()

      function draw(line?: string) {
        if (!rl.terminal || ended || draining) {
          if (line) console.log(line)
          return
        }
        if (pinned) return paintPinned(line)
        clearPrompt()
        if (line) console.log(line)
        const cols = stdout.columns || 80
        const status = activityLines(cols)
        rl.setPrompt(status.map(text => color(2, text) + '\n').join('') + prompt)
        if (dumb) stdout.write(rl.getPrompt() + rl.line)
        else rl.prompt(true)
      }

      function clearScreen() {
        if (!rl.terminal) return
        if (pinned) return paintPinned(banner(), { resetClear: true })
        draw('\x1b[2J\x1b[3J\x1b[H' + banner())
      }

      function onResize() {
        if (pinned && pinnedReady && !ended && !draining) paintPinned(undefined, { resized: true })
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
          case 'routing':
            if (event.spaceId !== spaceId) return
            routing = event.active
            if (debug && !routing && event.fallback) {
              const reason = stripVTControlCharacters(event.fallback).replace(/\s+/g, ' ').slice(0, 120)
              return draw(color(2, `· router fallback → all (${event.ms}ms · ${reason})`))
            }
            if (debug && !routing && event.targets) {
              return draw(color(2, `· routed → ${event.targets.join(', ') || 'all'} (${event.ms}ms)`))
            }
            return draw()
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

      const harnessKeys = ['adapter', 'command', 'model', 'effort', 'permission'] as const
      function editHarness(config: HarnessConfig & Partial<RouterConfig>, args: string[]) {
        const router = 'enabled' in config
        for (const arg of args) {
          const split = arg.indexOf('=')
          const name = arg.slice(0, split)
          const value = arg.slice(split + 1)
          if (router && split > 0 && name === 'timeout_ms') {
            if (!value) {
              delete config.timeout_ms
              continue
            }
            const ms = Number(value)
            if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('router.timeout_ms must be a positive integer')
            config.timeout_ms = ms
            continue
          }
          const key = harnessKeys.find(k => k === name)
          if (split < 1 || !key || (router && key === 'permission')) throw new Error(`Expected key=value, got ${arg}`)
          if (key === 'adapter' || key === 'model' || value) config[key] = value
          else delete config[key]
        }
        if (router && !config.adapter) throw new Error('Configure /router adapter=<name> before enabling')
        host.harness(config.adapter)
        if (config.adapter === 'acp') {
          if (!config.command) throw new Error('ACP requires command=<bin>')
        } else delete config.command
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
          case '/clear':
            if (args.length) throw new Error('Usage: /clear')
            return clearScreen()
          case '/debug':
            debug = !debug
            return draw(`\nDebug ${debug ? 'on' : 'off'}`)
          case '/bots': return draw('\n' + bots(store.listBots()))
          case '/harness': {
            if (args.length && !bot) throw new Error('/harness [bot [key=value ...]]')
            if (bot && !store.listBots().includes(bot)) throw new Error(`Unknown bot: ${bot}`)
            if (bot && args.length > 1) {
              const config = store.getHarness(bot)
              editHarness(config, args.slice(1))
              store.setHarness(bot, config)
            }
            const lines = (bot ? [bot] : store.getRoster(spaceId)).map(id => {
              const config = store.getHarness(id)
              return `${id} · ${harnessKeys.map(key => key + '=' + (config[key] || 'default')).join(' ')}`
            })
            if (args.length > 1) lines.push('Global harness saved. Changed settings trigger an anchored handoff on the next turn.')
            return draw('\n' + (lines.join('\n') || 'No bots in this room'))
          }
          case '/router': {
            const config = { enabled: false, adapter: '', model: '', ...store.getConfig().router }
            if (args.length) {
              const on = args.includes('on')
              const off = args.includes('off')
              if (on && off) throw new Error('Cannot combine on and off')
              const settings = args.filter(arg => arg !== 'on' && arg !== 'off')
              const wasAgyAcp = config.adapter === 'acp' && config.command === 'agy'
              if (settings.length || on) editHarness(config, settings)
              const isAgyAcp = config.adapter === 'acp' && config.command === 'agy'
              if (isAgyAcp) config.extra_args ??= ['acp', '--stdio']
              else if (wasAgyAcp && config.extra_args?.length === 2 &&
                  config.extra_args[0] === 'acp' && config.extra_args[1] === '--stdio') delete config.extra_args
              if (on || off) config.enabled = on
              store.setConfig({ router: config })
            }
            const { enabled, adapter, command, model, effort, timeout_ms } = config
            return draw(`\nRouter: ${enabled ? 'on' : 'off'} · adapter=${adapter || 'none'} command=${command || 'default'} ` +
              `model=${model || 'default'} effort=${effort || 'default'} timeout_ms=${timeout_ms ?? defaultRouteTimeout}`)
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
            if (before === 1 && after.length > 1) {
              const mode = store.getConfig().router?.enabled ? 'smart routing' : 'broadcast'
              note = `\nSwitched to group chat (${after.length} bots · ${mode})`
            }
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
          case '/new':
          case '/reset': {
            if (args.length > 1 || (args.length && !bot)) throw new Error(`${cmd} [bot]`)
            const fresh = cmd === '/new'
            bus.interrupt(bot ? [bot] : undefined, { spaceId })
            store.resetSession(spaceId, bot, { fresh })
            return draw(fresh ? `\nNew topic for ${bot || 'all'}` : `\nReset ${bot || 'all sessions'}`)
          }
          case '/compact': return draw('\n' + await bus.compact(spaceId, bot))
          case '/stop': {
            if (args.length > 1 || (args.length && !bot)) throw new Error('/stop [bot]')
            bus.interrupt(bot ? [bot] : undefined)
            const stopped = abortDreams(host, bot ? [bot] : undefined)
            if (!bot) for (const controller of dreams) controller.abort()
            if (stopped.length) draw(stopped.map(id => color(2, `· ${id} dream interrupted`)).join('\n'))
            return
          }
          case '/dream': {
            if (args[0] === 'status') return draw('\n' + store.listBots().map(id => dreamStatus(store, id)).join('\n'))
            const controller = new AbortController()
            dreams.add(controller)
            try {
              const targets = bot ? [bot] : store.listBots()
              if (!targets.length) draw('\nNo available bots to dream')
              for (const id of targets) {
                if (controller.signal.aborted) break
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

      function commonPrefix(items: string[]) {
        let prefix = items[0] ?? ''
        for (const item of items.slice(1)) {
          while (prefix && !item.startsWith(prefix)) prefix = prefix.slice(0, -1)
        }
        return prefix
      }

      let paste: string | undefined
      let submitted: string | undefined
      let savedDraft: string | undefined
      function repaintDraft() {
        if (pinned) paintPinned()
        else rl.prompt(true)
      }
      function insert(text: string, replace = 0) {
        const { line, cursor } = rl
        savedDraft = undefined
        completionHint = undefined
        clearPrompt()
        Object.assign(rl, { line: line.slice(0, cursor - replace) + text + line.slice(cursor), cursor: cursor - replace + text.length })
        repaintDraft()
      }

      function capture(_char: string, key: Key & { code?: string }) {
        // readline frames CSI-u, but doesn't decode its modifiers.
        const csi = paste === undefined && key.sequence?.match(/^\x1b\[(\d+)(?:;(\d+))?u$/)
        if (csi) {
          const code = Number(csi[1])
          const mods = Number(csi[2] ?? 1) - 1
          const letter = String.fromCharCode(code)
          if (code === 13) key.name = 'return'
          else if (code === 27 && !mods) key.name = 'escape'
          else if ((mods & 6) && /^[a-z]$/i.test(letter)) key.name = letter.toLowerCase()
          else return
          Object.assign(key, { ctrl: !!(mods & 4), meta: !!(mods & 2), shift: !!(mods & 1) })
          delete key.code
        }
        if (key.name !== 'up' && key.name !== 'down') savedDraft = undefined
        if (key.name !== 'tab') completionHint = undefined
        if (key.name === 'paste-start') paste = ''
        else if (key.name === 'paste-end' && paste !== undefined) {
          insert(stripVTControlCharacters(paste).replace(/\r\n?/g, '\n'))
          paste = undefined
        } else if (paste !== undefined) {
          if (key.ctrl && key.name === 'c') return
          paste += key.sequence ?? ''
        } else if (key.ctrl && key.name === 'l') {
          clearScreen()
        } else if (pinned && key.name === 'tab' && !key.ctrl && !key.meta && !key.shift) {
          if (!rl.line.includes('\n') && rl.cursor === rl.line.length) {
            const [hits] = completer(rl.line)
            if (hits.length === 1) {
              Object.assign(rl, { line: hits[0], cursor: hits[0].length })
              completionHint = undefined
            } else if (hits.length > 1) {
              const lcp = commonPrefix(hits)
              if (lcp.length > rl.line.length) Object.assign(rl, { line: lcp, cursor: lcp.length })
              completionHint = hits.join('  ')
            }
            paintPinned()
          }
        } else if ((key.name === 'up' || key.name === 'down') && !key.ctrl && !key.meta && !key.shift) {
          const hist = rl as unknown as { history?: string[]; historyIndex?: number }
          if (key.name === 'down' && savedDraft !== undefined && hist.historyIndex === 0) {
            clearPrompt()
            Object.assign(rl, { historyIndex: -1, line: savedDraft, cursor: savedDraft.length })
            savedDraft = undefined
            repaintDraft()
          } else if (rl.line.includes('\n')) {
            const { line, cursor } = rl
            const lines = line.split('\n')
            const before = line.slice(0, cursor).split('\n')
            const row = before.length - 1
            const next = row + (key.name === 'up' ? -1 : 1)
            if (next < 0) {
              if (hist.history?.length) {
                savedDraft = line
                clearPrompt()
                Object.assign(rl, { line: '', cursor: 0 })
                return
              }
            } else if (next < lines.length) {
              // Keep a logical character column, then convert back to readline's UTF-16 offset.
              const column = [...before[row]].length
              const start = cursor - before[row].length
              const target = next < row ? start - lines[next].length - 1 : start + lines[row].length + 1
              const offset = [...lines[next]].slice(0, column).join('').length
              clearPrompt()
              Object.assign(rl, { cursor: target + offset })
              repaintDraft()
            }
          } else return
        } else if (key.name === 'return' || key.name === 'enter') {
          if (key.shift || key.meta || key.sequence === '\n') insert('\n')
          else if (rl.cursor === rl.line.length && rl.line.endsWith('\\')) insert('\n', 1)
          else {
            // Node's history manager can reverse multiline input and join it with CR.
            submitted = rl.line
            return
          }
        } else if (key.ctrl && key.name === 'j') insert('\n')
        else return
        Object.assign(key, { name: 'escape', ctrl: false, meta: false })
      }
      let terminalEnabled = rl.terminal
      function restoreTerminal() {
        if (!terminalEnabled) return
        terminalEnabled = false
        stdin.off('keypress', capture)
        stdout.off('resize', onResize)
        if (pinned && pinnedReady) {
          const rows = Math.max(8, stdout.rows || 24)
          stdout.write(`\x1b[r\x1b[${rows};1H\n`)
          pinnedReady = false
        }
        stdout.write('\x1b[<u\x1b[?2004l')
      }
      function quit(signal?: NodeJS.Signals) {
        if (signal === 'SIGTERM') process.exitCode = 143
        bus.interrupt()
        for (const controller of dreams) controller.abort()
        abortDreams(host)
        rl.close()
      }
      if (terminalEnabled) {
        process.once('SIGTERM', quit)
        stdin.prependListener('keypress', capture)
        stdout.on('resize', onResize)
        rl.once('close', restoreTerminal)
        stdout.write('\x1b[?2004h\x1b[>1u')
      }
      function interrupt() {
        paste = undefined
        if (!bus.busy && !dreams.size && !hasActiveDreams(host)) return rl.close()
        for (const controller of dreams) controller.abort()
        abortDreams(host)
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
        completionHint = undefined
        if (rl.terminal && !pinned) {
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
        restoreTerminal()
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
