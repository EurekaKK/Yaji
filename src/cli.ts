#!/usr/bin/env node
import { accessSync, constants, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { formatExplain } from './core/context.ts'
import { CLI_ERROR_EXIT_CODE, installBin, releaseTarget, selfReload, sourceDir } from './core/reload.ts'
import { createRuntime } from './core/runtime.ts'
import { physicalPath, readText, spaceId, Store, update } from './core/store.ts'
import { dreamStatus, formatDream, runDream } from './plugins/memory-dream.ts'
import type { HarnessConfig, RuntimeEvent } from './core/types.ts'

const usage = `Yaji · 雅集
  yaji [--cwd <dir>] [--dev]   Open this directory
  yaji chat [--dev]           Open the global lounge
  yaji serve [--port <n>] [--token <t>] [--dev]  Start local HTTP/SSE API engine
  yaji -h | --help            Show this help
  init [--cwd <dir>]
  doctor [--cwd <dir>]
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
  compact [--bot <id>]
  dream [--bot <id>] [--force]
  self-reload [--from <repo>] [--dev] | install-bin [--dev] [--dir <bin-dir>]
  history [--from <seq>] [--to <seq>] [--limit <n>] [--query <text>] [--json]
  explain --bot <id> [--message <text>] | reset [--bot <id>] [--fresh]
  e2e [--scenario <filter>]
Space commands accept --cwd <dir>.`

function required(value: string | undefined, name: string) {
  if (!value?.trim()) throw new Error(`Missing ${name}`)
  return value
}

function botName(value: string | undefined, name = 'bot id') {
  return required(value, name).replace(/^@/, '')
}

function existingSpace(store: Store, cwd: string, verb: 'query' | 'target' = 'target') {
  const sid = spaceId(cwd)
  if (!store.listSpaces().includes(sid)) {
    throw new Error(`No chat space for ${physicalPath(cwd)} (use --cwd <dir> to ${verb} another directory)`)
  }
  return sid
}

function number(value?: string) {
  if (value === undefined) return
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid integer: ${value}`)
  return Number(value)
}

const localCLIs = ['codex', 'agy', 'pi']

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

function availableBackend(config: HarnessConfig, cwd: string) {
  if (config.adapter === 'scripted') return 'scripted'
  const name = config.adapter === 'acp' ? config.command : config.adapter
  return name && executable(name.includes('/') ? resolve(cwd, name) : name) ? name : undefined
}

function doctor(cwd: string) {
  const store = new Store(undefined, { initialize: false })
  const nodeOK = Number(process.versions.node.split('.')[0]) >= 24
  const found = localCLIs.filter(executable)
  const errors: string[] = []
  console.log(`Node ${process.version} · ${nodeOK ? 'OK' : 'requires >=24'}`)
  console.log(`Channel: ${process.env.YAJI_CHANNEL === 'dev' ? 'dev' : 'prod'} · YAJI_HOME=${store.home}`)
  for (const name of ['current', 'prev'] as const) console.log(`${name}: ${releaseTarget(store.home, name) ?? 'none'}`)
  console.log('CLI: ' + localCLIs.map(name => name + '=' + (found.includes(name) ? 'OK' : 'missing')).join(' '))
  if (!nodeOK) errors.push('Node >=24 required')
  const bots = store.listBots()
  let usableRealBot = false
  for (const id of bots) {
    try {
      const config = store.getHarness(id)
      const backend = availableBackend(config, cwd)
      const name = config.adapter === 'acp' ? `acp/${config.command || '<command>'}` : config.adapter
      console.log(`Bot ${id}: ${name} · ${backend ? 'OK' : 'missing'}`)
      if (backend && config.adapter !== 'scripted') usableRealBot = true
      if (!backend) errors.push(`${id}: missing backend ${name}`)
    } catch (error) { errors.push(`${id}: ${(error as Error).message}`) }
  }
  try {
    const router = store.getConfig().router
    if (router?.enabled) {
      const backend = availableBackend(router, join(store.home, 'runtime', 'router'))
      const name = router.adapter === 'acp' ? `acp/${router.command || '<command>'}` : router.adapter
      console.log(`Router: on · ${name} · ${backend ? 'OK' : 'missing'}`)
      if (!backend) errors.push(`Router: missing backend ${name}`)
    } else console.log('Router: off')
  } catch (error) { errors.push((error as Error).message) }
  if (!found.length && !usableRealBot) errors.push('No local CLI available (codex, agy, pi)')
  const sid = spaceId(cwd)
  if (!store.listSpaces().includes(sid)) console.log(`Space: ${sid} · not initialized`)
  else {
    const { project } = store.getSpace(sid)
    const roster = store.getRoster(sid)
    console.log(`Space: ${sid}\nProject: ${project ?? 'none'}\nRoster: ${roster.join(', ') || 'empty'}`)
    if (project && !store.listProjects().includes(project)) errors.push(`Missing project: ${project}`)
    for (const id of roster) if (!bots.includes(id)) errors.push(`Missing roster bot: ${id}`)
  }
  if (errors.length) throw new Error(errors.join('\n'))
}

function ensureUser(store: Store) {
  try {
    writeFileSync(store.userPath, '# User\n- Background and tools:\n- Communication preferences:\n', { flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

function defaultHarness(cli: string): HarnessConfig {
  const base = { model: '', permission: 'full' }
  return cli === 'agy'
    ? { ...base, adapter: 'acp', command: cli, extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'] }
    : { ...base, adapter: cli }
}

function lounge(store: Store) {
  const cwd = join(store.home, 'lounge')
  mkdirSync(cwd, { recursive: true })
  const sid = store.ensureSpace(cwd)
  ensureUser(store)
  if (store.getRoster(sid).length) return sid
  // Two terminals may open the lounge for the first time together.
  return update(join(store.spaceDir(sid), 'roster.toml'), () => {
    if (store.getRoster(sid).length) return sid
    const cli = ['agy', 'codex', 'pi'].find(executable)
    if (cli && !existsSync(store.botDir('muse'))) {
      store.createBot('muse', { ...defaultHarness(cli), effort: 'low' },
        '你是 muse，陪人随手聊聊、碰撞想法的通识伙伴。用自然的语言直接说出你的看法和理由。' +
        '对方还没想清楚时，顺着好奇心聊，偶尔追问容易忽略的角度。遇到值得留下的灵感，帮对方用几句话记下来。')
    }
    const bots = store.listBots()
    const bot = ['muse', ...bots.filter(id => id !== 'muse')].find(id => {
      if (!bots.includes(id)) return false
      try { return availableBackend(store.getHarness(id), cwd) } catch { return false }
    })
    if (!bot) {
      console.log('Install and sign in to AGY, Codex CLI or Pi, or fix the backend for muse, then rerun yaji chat.')
      return
    }
    store.setRoster(sid, [bot])
    return sid
  })
}

function init(cwd: string) {
  const store = new Store()
  const sid = store.ensureSpace(cwd)
  const found = localCLIs.filter(executable)
  console.log(`CLI: ${found.join(', ') || 'none'}`)
  if (!found.length) console.log('Install and sign in to Codex CLI, AGY or Pi, add it to PATH and rerun yaji init.')
  console.log(ensureUser(store) ? 'Created USER.md' : 'Reused USER.md')

  const defaults = ['coder', 'reviewer'].slice(0, found.length)
  const existing = store.listBots()
  const backend = (bot: string) => availableBackend(store.getHarness(bot), cwd)
  const reserved = new Map(defaults.filter(bot => existing.includes(bot)).map(bot => [bot, backend(bot)]))
  const available = found.filter(cli => ![...reserved.values()].includes(cli))
  const bots: string[] = []
  for (const role of defaults) {
    const reuse = reserved.get(role)
    const cli = reuse ?? available.shift()!
    // Keep an existing profile intact when its executable is missing from this PATH.
    const bot = !reuse && existsSync(store.botDir(role)) ? `${role}-${cli}` : role
    if (existing.includes(bot)) {
      if (!reuse && !backend(bot)) continue
      console.log(`Reused bot ${bot}`)
      bots.push(bot)
      continue
    }
    const soul = role === 'coder' ? 'Implement and verify practical solutions.' : 'Review designs and code for concrete risks and regressions.'
    store.createBot(bot, defaultHarness(cli), soul)
    bots.push(bot)
    console.log(`Created bot ${bot} · ${cli === 'agy' ? 'agy (ACP)' : cli} · full`)
  }
  let roster = store.getRoster(sid)
  if (!roster.length) {
    roster = bots.length ? bots : existing.filter(backend).slice(0, 2)
    if (roster.length) store.setRoster(sid, roster)
  }
  console.log(`Roster: ${roster.join(', ') || 'empty'}`)
  if (roster.length) console.log('Next: yaji' + (cwd === process.cwd() ? '' : ' --cwd ' + JSON.stringify(cwd)))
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

async function main() {
  const string = { type: 'string' } as const
  const boolean = { type: 'boolean' } as const
  const { values: flags, positionals: [cmd, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      adapter: string, command: string, model: string, effort: string, permission: string, soul: string, taste: string,
      dir: string, force: boolean, dev: boolean, fresh: boolean,
      cwd: string, desc: string, attach: { ...string, multiple: true }, interrupt: boolean,
      from: string, to: string, limit: string, query: string, json: boolean, bot: string,
      port: string, token: string,
      message: string, scenario: string, 'extra-args': string, help: { ...boolean, short: 'h' },
    },
  })
  if (flags.help) return console.log(usage)
  if (cmd === 'chat' && flags.cwd !== undefined) {
    throw new Error('yaji chat opens the global lounge; use "yaji --cwd <dir>" for a directory')
  }
  if (cmd === 'e2e') {
    const { run } = await import('../e2e/runner.ts')
    return run(flags.scenario)
  }
  if (flags.dev) process.env.YAJI_CHANNEL = 'dev'
  const cwd = flags.cwd ?? process.cwd()
  if (cmd === 'doctor') return doctor(cwd)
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
  if (cmd === 'history') {
    const store = new Store(undefined, { initialize: false })
    const sid = existingSpace(store, cwd, 'query')
    const rows = store.readHistory(sid, {
      from: number(flags.from), to: number(flags.to), limit: number(flags.limit), query: flags.query,
    })
    if (flags.json) return console.log(JSON.stringify(rows))
    for (const m of rows) {
      console.log(`#${m.seq}  ${m.ts}  ${m.from} → ${m.to.join(', ') || 'all'}  ${m.text}`)
      for (const a of m.attachments ?? []) console.log(`  ${a.path} (${a.name}, ${a.size} B)`)
    }
    return
  }
  if (cmd === 'roster' && (!action || action === 'list')) {
    if (args.length > 1) throw new Error(usage)
    const store = new Store(undefined, { initialize: false })
    const sid = existingSpace(store, cwd, 'query')
    return console.log(store.getRoster(sid).join(' '))
  }
  await using runtime = await createRuntime()
  const { store, host, bus } = runtime
  const space = () => store.ensureSpace(cwd)
  const currentSpace = () => existingSpace(store, cwd)
  switch (cmd) {
    case 'self-reload':
      return console.log(`reloaded -> ${selfReload({ home: store.home, fromDir: flags.from ?? sourceDir })}`)
    case 'dream': {
      host.onMessage(event => {
        if (event.type === 'dream') console.log(formatDream(event))
      })
      const controller = new AbortController()
      const stop = (signal: NodeJS.Signals) => {
        if (signal === 'SIGTERM') process.exitCode = 143
        controller.abort()
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        const results = await runDream(runtime, {
          botId: flags.bot?.replace(/^@/, ''), force: flags.force, signal: controller.signal,
        })
        if (!results.length && !controller.signal.aborted) console.log('No dreams due')
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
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
        else delete config.command
        store.setHarness(id, config)
      } else throw new Error(usage)
      return
    }
    case 'roster': {
      if (action === 'set') {
        const bots = args.slice(1).map(s => s.replace(/^@/, ''))
        for (const bot of bots) store.getHarness(bot)
        const sid = bots.length ? space() : currentSpace()
        store.setRoster(sid, bots)
        return console.log(store.getRoster(sid).join(' '))
      }
      if (action === 'add') {
        const bot = botName(id)
        store.getHarness(bot)
        const sid = space()
        store.addToRoster(sid, bot)
        return console.log(store.getRoster(sid).join(' '))
      }
      if (action === 'rm' || action === 'remove') {
        const sid = currentSpace()
        store.removeFromRoster(sid, botName(id))
        return console.log(store.getRoster(sid).join(' '))
      }
      throw new Error(usage)
    }
    case 'project':
      required(id, 'project id')
      if (action === 'create') return store.createProject(id, flags.desc)
      if (action === 'link') {
        if (!existsSync(store.projectDir(id))) throw new Error(`Unknown project: ${id}`)
        return store.linkProject(space(), id)
      }
      throw new Error(usage)
    case 'serve': {
      const { startServer } = await import('./plugins/surface-server.ts')
      const port = flags.port === undefined ? 0 : number(flags.port)!
      const handle = await startServer(runtime, { port, token: flags.token || process.env.YAJI_SERVER_TOKEN })
      console.log(JSON.stringify({
        url: handle.url,
        port: handle.port,
        token: handle.token,
        home: store.home,
        channel: process.env.YAJI_CHANNEL === 'dev' ? 'dev' : 'prod',
      }))
      await new Promise<void>(resolveStop => {
        const stop = (signal: NodeJS.Signals) => {
          if (signal === 'SIGTERM') process.exitCode = 0
          resolveStop()
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      await handle.close()
      return
    }
    case undefined:
    case 'chat': {
      const sid = cmd === 'chat' ? lounge(store) : space()
      if (!sid) return
      const { replPlugin } = await import('./plugins/surface-repl.ts')
      return await replPlugin(runtime, sid).setup(host)
    }
    case 'compact': {
      const stop = (signal: NodeJS.Signals) => {
        if (signal === 'SIGTERM') process.exitCode = 143
        bus.interrupt()
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        console.log(await bus.compact(currentSpace(), flags.bot?.replace(/^@/, '')))
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
      return
    }
    case 'send': {
      const text = required(args.join(' '), 'message')
      const sid = currentSpace()
      host.onMessage(display())
      const stop = (signal: NodeJS.Signals) => {
        if (signal === 'SIGTERM') process.exitCode = 143
        bus.interrupt()
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        await bus.sendHumanMessage(sid, text, { interrupt: flags.interrupt, attachments: flags.attach })
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
      return
    }
    case 'explain': {
      const bot = botName(flags.bot, '--bot')
      return console.log(formatExplain(bus.preview(currentSpace(), bot, flags.message ?? `@${bot} …`)))
    }
    case 'reset':
      return store.resetSession(currentSpace(), flags.bot?.replace(/^@/, ''), { fresh: flags.fresh })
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
