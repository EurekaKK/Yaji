#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises'
import { accessSync, constants, existsSync, readdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { formatExplain, interruptionHint } from './core/context.ts'
import { CLI_ERROR_EXIT_CODE, installBin, selfReload, sourceDir } from './core/reload.ts'
import { createRuntime, type Runtime } from './core/runtime.ts'
import { readText, spaceId, Store } from './core/store.ts'
import { dreamStatus, formatDream, runDream } from './plugins/memory-dream.ts'
import type { HarnessConfig, RuntimeEvent } from './core/types.ts'

const usage = `Yaji · 雅集
  init [--cwd <dir>]
  bot create <id> --adapter <name> [--model <model>] [--command <bin>] [--effort <level>] [--soul <text>] [--taste <text>]
  bot list | bot show <id> | bot set-harness <id> [--adapter ...] [--command <bin>] [--model ...] [--effort ...] [--permission ...] [--extra-args '["--flag","value"]']
  bot rm|remove <id>
  Omit --model for the local default. ACP requires --command and only grants requests with --permission full.
  Codex, Pi and AGY default to --permission full. Use --permission default for CLI defaults.
  roster [set <bots...> | add <bot> | rm <bot> | remove <bot> | list]
  space list | space rm|remove [<space-id>]
  project list | project show <id> | project create <id> [--desc <text>] | project link <id> | project unlink
  project rm|remove <id>
  send [--attach <file> ...] [--interrupt] <message>
  chat | compact [--bot <id>]
  dream [--bot <id>] [--force]
  self-reload [--from <repo>] [--dev] | install-bin [--dev] [--dir <bin-dir>]
  history [--from <seq>] [--to <seq>] [--limit <n>] [--query <text>] [--json]
  explain --bot <id> [--message <text>] | reset [--bot <id>]
  e2e [--scenario <filter>]
Space commands accept --cwd <dir>.`

function required(value: string | undefined, name: string) {
  if (!value?.trim()) throw new Error(`Missing ${name}`)
  return value
}

function botName(value: string | undefined, name = 'bot id') {
  return required(value, name).replace(/^@/, '')
}

function number(value?: string) {
  if (value === undefined) return
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid integer: ${value}`)
  return Number(value)
}

function executable(name: string) {
  const dirs = isAbsolute(name) ? [''] : (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  return dirs.some(dir => {
    const file = join(dir, name)
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  })
}

function init(cwd: string) {
  const store = new Store()
  const sid = store.ensureSpace(cwd)
  const found = ['codex', 'agy', 'pi'].filter(executable)
  console.log(`CLI: ${found.join(', ') || 'none'}`)
  if (!found.length) console.log('Install and sign in to Codex CLI, AGY or Pi, add it to PATH and rerun yaji init.')
  try {
    writeFileSync(store.userPath, '# User\n- Background and tools:\n- Communication preferences:\n', { flag: 'wx' })
    console.log('Created USER.md')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    console.log('Reused USER.md')
  }

  const defaults = ['coder', 'reviewer'].slice(0, found.length)
  const existing = store.listBots()
  function availableBackend(bot: string) {
    const config = store.getHarness(bot)
    const name = config.adapter === 'acp' ? config.command : config.adapter
    return name && (name === 'scripted' || executable(name)) ? name : undefined
  }
  const reserved = new Map(defaults.filter(bot => existing.includes(bot)).map(bot => [bot, availableBackend(bot)]))
  const available = found.filter(cli => ![...reserved.values()].includes(cli))
  const bots: string[] = []
  for (const role of defaults) {
    const reuse = reserved.get(role)
    const cli = reuse ?? available.shift()!
    // Keep an existing profile intact when its executable is missing from this PATH.
    const bot = !reuse && existsSync(store.botDir(role)) ? `${role}-${cli}` : role
    if (existing.includes(bot)) {
      if (!reuse && !availableBackend(bot)) continue
      console.log(`Reused bot ${bot}`)
      bots.push(bot)
      continue
    }
    const adapter = cli === 'agy' ? 'acp' : cli
    const acp = cli === 'agy' ? { command: cli, extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'] } : {}
    const soul = role === 'coder' ? 'Implement and verify practical solutions.' : 'Review designs and code for concrete risks and regressions.'
    store.createBot(bot, { adapter, model: '', permission: 'full', ...acp }, soul)
    bots.push(bot)
    console.log(`Created bot ${bot} · ${cli === 'agy' ? 'agy (ACP)' : cli} · full`)
  }
  let roster = store.getRoster(sid)
  if (!roster.length) {
    roster = bots.length ? bots : existing.filter(availableBackend).slice(0, 2)
    if (roster.length) store.setRoster(sid, roster)
  }
  console.log(`Roster: ${roster.join(', ') || 'empty'}`)
  if (roster.length) console.log('Next: yaji chat' + (cwd === process.cwd() ? '' : ' --cwd ' + JSON.stringify(cwd)))
}

// Inspect existing files without bootstrapping a home, loading plugins or creating a space.
function inspect(cmd: string, action: string, id?: string) {
  const store = new Store(undefined, { initialize: false })
  function spaces(project?: string) {
    for (const sid of store.listSpaces()) {
      const meta = store.getSpace(sid)
      if (project && meta.project !== project) continue
      console.log(`${sid}  ${meta.cwd}  project=${meta.project ?? '-'}  bots=${store.getRoster(sid).join(',') || '-'}`)
    }
  }
  if (cmd === 'space' && action === 'list') return spaces()
  if (cmd === 'bot') {
    if (action === 'list') {
      for (const bot of store.listBots()) {
        const config = store.getHarness(bot)
        console.log(`${bot}  ${config.adapter}/${config.model || 'default'}`)
      }
      return
    }
    const bot = botName(id)
    if (!store.listBots().includes(bot)) throw new Error(`Unknown bot: ${bot}`)
    const { harness, soul, taste, skills } = store.getBot(bot)
    console.log(`${bot}  ${store.botDir(bot)}\n${JSON.stringify(harness, null, 2)}`)
    console.log(`skills: ${skills.map(s => s.name).join(', ') || '-'}\n\nSOUL.md\n${soul}\n\ntaste.md\n${taste}`)
    console.log('dream · ' + dreamStatus(store, bot))
    return
  }
  if (cmd === 'project') {
    if (action === 'list') {
      for (const project of store.listProjects()) console.log(`${project}  ${store.projectDir(project)}`)
      return
    }
    const project = required(id, 'project id')
    if (!store.listProjects().includes(project)) throw new Error(`Unknown project: ${project}`)
    const dir = store.projectDir(project)
    console.log(`${project}  ${dir}\n${readText(join(dir, 'project.md'))}`)
    for (const file of store.projectFiles(project)) if (file !== 'project.md') console.log(file)
    return spaces(project)
  }
  throw new Error(usage)
}

function display() {
  let streaming: string | undefined
  const streamed = new Set<string>()
  function finish() {
    if (streaming) console.log()
    streaming = undefined
  }
  return (event: RuntimeEvent) => {
    if (event.type === 'activity') return
    if (event.type === 'delta') {
      streamed.add(event.botId)
      if (streaming !== event.botId) {
        finish()
        streaming = event.botId
        process.stdout.write(`${streaming}  `)
      }
      process.stdout.write(event.chunk)
      return
    }
    finish()
    if (event.type === 'turn') streamed.delete(event.plan.botId)
    if (event.type === 'message' && event.message.from !== 'human' && !streamed.has(event.message.from)) {
      console.log(`${event.message.from}  ${event.message.text}`)
    }
    if (event.type === 'memory_changed') {
      for (const file of event.files) console.log(`${event.botId} · ${file.path}\n${file.lines.join('\n')}`)
    }
    if (event.type === 'interrupted') console.log(`${event.botId} interrupted`)
    if (event.type === 'limit') console.log(`Reached max_auto_turns (${event.max})`)
  }
}

// One temporary signal file per active CLI turn. Removal acknowledges shutdown.
function listenForInterrupt({ host, store, bus }: Runtime, interrupt: boolean) {
  const cleanup = new Map<string, () => void>()
  host.onTurnStart(async ({ spaceId, botId, message, request }) => {
    const dir = store.spaceDir(spaceId)
    if (interrupt && message.from === 'human') {
      for (const name of readdirSync(dir)) {
        const match = name.match(/^\.send-(\d+)-(\d+)-(.+)$/)
        if (!match || match[3] !== botId || Number(match[2]) >= message.seq) continue
        const path = join(dir, name)
        try {
          process.kill(Number(match[1]), 0)
          writeFileSync(path, 'stop', { flag: 'r+' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
          rmSync(path, { force: true })
          continue
        }
        const deadline = Date.now() + 5000
        while (existsSync(path)) {
          if (Date.now() > deadline) throw new Error(`Timed out interrupting ${botId}`)
          await delay(10)
        }
        request.prompt = interruptionHint(Number(match[2])) + '\n' + request.prompt
      }
    }
    const path = join(dir, `.send-${process.pid}-${message.seq}-${botId}`)
    writeFileSync(path, '')
    const stop = () => {
      if (readText(path) === 'stop') bus.interrupt([botId], { spaceId, resume: false })
    }
    const watcher = watch(path, stop)
    stop()
    cleanup.set(botId, () => {
      watcher.close()
      rmSync(path, { force: true })
    })
  })
  host.onTurnEnd(({ botId }) => {
    cleanup.get(botId)?.()
    cleanup.delete(botId)
  })
}

async function main() {
  const string = { type: 'string' } as const
  const boolean = { type: 'boolean' } as const
  const { values: flags, positionals: [cmd, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      adapter: string, command: string, model: string, effort: string, permission: string, soul: string, taste: string,
      dir: string, force: boolean, dev: boolean,
      cwd: string, desc: string, attach: { ...string, multiple: true }, interrupt: boolean,
      from: string, to: string, limit: string, query: string, json: boolean, bot: string,
      message: string, scenario: string, 'extra-args': string, help: { ...boolean, short: 'h' },
    },
  })
  if (!cmd || flags.help) return console.log(usage)
  if (cmd === 'e2e') {
    const { run } = await import('../e2e/runner.ts')
    return run(flags.scenario)
  }
  if (flags.dev) process.env.YAJI_CHANNEL = 'dev'
  const cwd = flags.cwd ?? process.cwd()
  if (cmd === 'init') return init(cwd)
  if (cmd === 'install-bin') {
    const { path, home, channel } = installBin({ dev: flags.dev || process.env.YAJI_CHANNEL === 'dev', binDir: flags.dir })
    return console.log(`installed (${channel}) -> ${path} (YAJI_HOME=${home})`)
  }

  const [action, id] = args
  if (['bot', 'project', 'space'].includes(cmd) && (action === 'rm' || action === 'remove')) {
    if (args.length > 2) throw new Error(usage)
    const store = new Store(undefined, { initialize: false })
    if (cmd === 'bot') return store.deleteBot(botName(id))
    if (cmd === 'project') return store.deleteProject(required(id, 'project id'))
    if (cmd === 'space') return store.deleteSpace(id ?? spaceId(cwd))
  }
  if (cmd === 'project' && action === 'unlink') {
    if (args.length !== 1) throw new Error(usage)
    const store = new Store(undefined, { initialize: false })
    const sid = spaceId(cwd)
    if (store.listSpaces().includes(sid) && store.getSpace(sid).project) store.linkProject(sid)
    return
  }
  if (['bot', 'space', 'project'].includes(cmd) && (action === 'list' || action === 'show')) {
    return inspect(cmd, action, id)
  }
  await using runtime = await createRuntime()
  const { store, host, bus } = runtime
  const space = () => store.ensureSpace(cwd)
  switch (cmd) {
    case 'self-reload':
      return console.log(`reloaded -> ${selfReload({ home: store.home, fromDir: flags.from ?? sourceDir })}`)
    case 'dream': {
      host.onMessage(event => {
        if (event.type === 'dream') console.log(formatDream(event))
      })
      const results = await runDream(runtime, { botId: flags.bot?.replace(/^@/, ''), force: flags.force })
      if (!results.length) console.log('No dreams due')
      return
    }
    case 'bot': {
      required(id, 'bot id')
      const patch: Partial<HarnessConfig> = {}
      if (flags['extra-args'] !== undefined) {
        let extra: unknown
        try { extra = JSON.parse(flags['extra-args']) } catch {
          throw new Error('--extra-args expects valid JSON')
        }
        if (!Array.isArray(extra) || extra.some(arg => typeof arg !== 'string')) {
          throw new Error('--extra-args expects a JSON array of strings')
        }
        patch.extra_args = extra
      }
      for (const key of ['adapter', 'command', 'model', 'effort', 'permission'] as const) {
        if (flags[key] !== undefined) patch[key] = flags[key]
      }
      if (action === 'create') {
        const adapter = required(flags.adapter, '--adapter')
        if (adapter === 'acp') required(flags.command, '--command')
        if (['codex', 'pi', 'agy'].includes(adapter)) patch.permission ??= 'full'
        store.createBot(id, {
          ...patch, adapter, model: flags.model ?? '',
        }, flags.soul, flags.taste)
      } else if (action === 'set-harness') {
        const config = { ...store.getHarness(id), ...patch }
        if (config.adapter === 'acp') required(config.command, '--command')
        store.setHarness(id, config)
      } else throw new Error(usage)
      return
    }
    case 'roster': {
      const sid = space()
      if (action === 'set') store.setRoster(sid, args.slice(1).map(s => s.replace(/^@/, '')))
      else if (action === 'add') store.addToRoster(sid, botName(id))
      else if (action === 'rm' || action === 'remove') store.removeFromRoster(sid, botName(id))
      else if (action && action !== 'list') throw new Error(usage)
      return console.log(store.getRoster(sid).join(' '))
    }
    case 'project':
      required(id, 'project id')
      if (action === 'create') return store.createProject(id, flags.desc)
      if (action === 'link') return store.linkProject(space(), id)
      throw new Error(usage)
    case 'chat': {
      listenForInterrupt(runtime, false)
      const { replPlugin } = await import('./plugins/surface-repl.ts')
      return await replPlugin(runtime, space()).setup(host)
    }
    case 'compact':
      return console.log(await bus.compact(space(), flags.bot?.replace(/^@/, '')))
    case 'send': {
      const text = required(args.join(' '), 'message')
      const sid = space()
      host.onMessage(display())
      listenForInterrupt(runtime, !!flags.interrupt)
      const stop = () => bus.interrupt()
      process.once('SIGINT', stop)
      try {
        await bus.sendHumanMessage(sid, text, { interrupt: flags.interrupt, attachments: flags.attach })
      } finally { process.off('SIGINT', stop) }
      return
    }
    case 'history': {
      const rows = store.readHistory(space(), {
        from: number(flags.from), to: number(flags.to), limit: number(flags.limit), query: flags.query,
      })
      if (flags.json) return console.log(JSON.stringify(rows))
      for (const m of rows) {
        console.log(`#${m.seq}  ${m.ts}  ${m.from} → ${m.to.join(', ') || 'all'}  ${m.text}`)
        for (const a of m.attachments ?? []) console.log(`  ${a.path} (${a.name}, ${a.size} B)`)
      }
      return
    }
    case 'explain': {
      const bot = botName(flags.bot, '--bot')
      return console.log(formatExplain(bus.preview(space(), bot, flags.message ?? `@${bot} …`)))
    }
    case 'reset':
      return store.resetSession(space(), flags.bot?.replace(/^@/, ''))
    default:
      throw new Error(usage)
  }
}

main().catch(error => {
  console.error(`yaji: ${error.message}`)
  // Node's parseArgs reports user input errors as TypeError.
  const invalidArgs = typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')
  const defect = (error instanceof TypeError && !invalidArgs) ||
    error instanceof ReferenceError || error instanceof SyntaxError || error instanceof RangeError
  process.exitCode = process.env.YAJI_SUPERVISED === '1' && !defect ? CLI_ERROR_EXIT_CODE : 1
})
