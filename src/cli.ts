#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface as createPrompt } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { parseArgs } from 'node:util'
import { formatExplain } from './core/context.ts'
import {
  availableBackend, DEFAULT_BOT_NAME, defaultHarness, ensureUser, executable,
  initDefaultBot, localCLIs,
} from './core/proc.ts'
import { CLI_ERROR_EXIT_CODE, installBin, releaseTarget, selfReload, sourceDir } from './core/reload.ts'
import { createRuntime } from './core/runtime.ts'
import { NOT_INITIALIZED_MESSAGE, physicalPath, readText, spaceId, Store } from './core/store.ts'
import { dreamStatus, formatDream, runDream } from './plugins/memory-dream.ts'
import type { HarnessConfig, RuntimeEvent } from './core/types.ts'

const usage = `Yaji · 雅集
  yaji [--cwd <dir>] [--dev]   Open this directory (seeds default bot on first open)
  yaji chat [--dev]           Open the global lounge
  yaji serve [--port <n>] [--token <t>] [--dev]  Start local HTTP/SSE API engine
  yaji -h | --help            Show this help
  init [--name <name>] [--adapter <name>] [--command <bin>] [--model <model>] [--effort <level>] [--permission <mode>] [--extra-args '[...]'] [--soul <text>]
  doctor [--cwd <dir>]
  bot create <name> --adapter <name> [--model <model>] [--command <bin>] [--effort <level>] [--permission <mode>] [--extra-args '[...]'] [--soul <text>] [--taste <text>]
  bot rename <bot> <new-name>
  bot default [<bot>]
  bot list | bot show <bot> | bot set-harness <bot> [--adapter ...] [--command <bin>] [--model ...] [--effort ...] [--permission ...] [--extra-args '[...]']
  bot rm|remove <bot>
  Omit --model for the local default. ACP requires --command and only grants requests with --permission full.
  Codex, Pi and AGY default to --permission full. Use --permission default for CLI defaults.
  roster [set <bots...> | add <bot> | rm <bot> | remove <bot> | list]
  space list | space rm|remove [<space-id>]
  project list | project show <id> | project create <id> [--desc <text>] | project link <id> | project unlink
  project rm|remove <id>
  send [--attach <file> ...] [--interrupt] <message>
  compact [--bot <bot>]
  dream [--bot <bot>] [--force]
  self-reload [--from <repo>] [--dev] | install-bin [--dev] [--dir <bin-dir>]
  history [--from <seq>] [--to <seq>] [--limit <n>] [--query <text>] [--json]
  explain --bot <bot> [--message <text>] | reset [--bot <bot>] [--fresh]
  e2e [--scenario <filter>]
Space commands accept --cwd <dir>. <bot> accepts either a bot's current name or immutable id.`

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

function doctor(cwd: string) {
  const store = new Store(undefined, { initialize: false })
  const nodeOK = Number(process.versions.node.split('.')[0]) >= 24
  const found = localCLIs.filter(name => executable(name))
  const errors: string[] = []
  console.log(`Node ${process.version} · ${nodeOK ? 'OK' : 'requires >=24'}`)
  console.log(`Channel: ${process.env.YAJI_CHANNEL === 'dev' ? 'dev' : 'prod'} · YAJI_HOME=${store.home}`)
  for (const name of ['current', 'prev'] as const) console.log(`${name}: ${releaseTarget(store.home, name) ?? 'none'}`)
  console.log('CLI: ' + localCLIs.map(name => name + '=' + (found.includes(name) ? 'OK' : 'missing')).join(' '))
  if (!nodeOK) errors.push('Node >=24 required')
  const bots = store.listBots()
  const configuredDefault = existsSync(store.configPath) ? store.getConfig().default_bot : undefined
  const defaultId = store.getDefaultBotId()
  if (configuredDefault && !bots.includes(configuredDefault)) {
    errors.push(`Dangling default_bot: ${configuredDefault} (run "yaji bot default <bot>" to fix)`)
  }
  console.log(`Default bot: ${defaultId ? `${store.getBotName(defaultId)} (${defaultId})` : 'none (run yaji init)'}`)
  for (const dup of store.duplicateBotNames()) {
    errors.push(`Duplicate bot name "${dup.name}" (${dup.ids.join(', ')}). Run "yaji bot rename <id> <newName>" to fix.`)
  }
  let usableRealBot = false
  for (const id of bots) {
    try {
      const config = store.getHarness(id)
      const backend = availableBackend(config, cwd)
      const backendLabel = config.adapter === 'acp' ? `acp/${config.command || '<command>'}` : config.adapter
      const name = store.getBotName(id)
      const label = name === id ? id : `${name} (${id})`
      console.log(`Bot ${label}: ${backendLabel} · ${backend ? 'OK' : 'missing'}`)
      if (backend && config.adapter !== 'scripted') usableRealBot = true
      if (!backend) errors.push(`${label}: missing backend ${backendLabel}`)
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
    console.log(`Space: ${sid}\nProject: ${project ?? 'none'}\nRoster: ${roster.map(id => store.getBotName(id)).join(', ') || 'empty'}`)
    if (project && !store.listProjects().includes(project)) errors.push(`Missing project: ${project}`)
    for (const id of roster) if (!bots.includes(id)) errors.push(`Missing roster bot: ${id}`)
  }
  if (errors.length) throw new Error(errors.join('\n'))
}

function parseExtraArgs(raw?: string): string[] | undefined {
  if (raw === undefined) return
  let extra: unknown
  try { extra = JSON.parse(raw) } catch {
    throw new Error('--extra-args expects valid JSON')
  }
  if (!Array.isArray(extra) || extra.some(arg => typeof arg !== 'string')) {
    throw new Error('--extra-args expects a JSON array of strings')
  }
  return extra
}

function buildAgyExtraArgs(permission?: string) {
  return permission === 'full' ? ['acp', '--stdio', '--dangerously-skip-permissions'] : ['acp', '--stdio']
}

interface InitFlags {
  name?: string
  adapter?: string
  command?: string
  model?: string
  effort?: string
  permission?: string
  soul?: string
  taste?: string
  'extra-args'?: string
}

async function runInit(flags: InitFlags, existingStore?: Store): Promise<string | undefined> {
  const store = existingStore ?? new Store()
  const found = ['agy', 'codex', 'pi'].filter(name => executable(name))
  const explicitAdapter = flags.adapter?.trim()

  if (store.isInitialized()) {
    const defaultId = store.getDefaultBotId()!
    const bot = store.getBot(defaultId)
    console.log(`CLI: ${found.join(', ') || 'none'}`)
    console.log(ensureUser(store) ? 'Created USER.md' : 'Reused USER.md')
    console.log(`Default bot: ${bot.name} (${bot.id}) · ${[bot.harness.adapter, bot.harness.command, bot.harness.model || 'default', bot.harness.effort].filter(Boolean).join('/')}`)
    if (explicitAdapter) {
      console.log('Already initialized. Use "yaji bot set-harness", "yaji bot rename" or "yaji bot default" to update settings.')
    } else {
      console.log('Next: yaji  (opens current directory) or yaji chat (global lounge)')
    }
    return defaultId
  }

  let name = flags.name?.trim() || DEFAULT_BOT_NAME
  let harness: HarnessConfig

  if (explicitAdapter) {
    const adapter = explicitAdapter
    const command = flags.command?.trim()
    if (adapter === 'acp') required(command, '--command')
    const permission = flags.permission?.trim() || (['codex', 'pi', 'agy', 'acp'].includes(adapter) ? 'full' : undefined)
    const extra_args = parseExtraArgs(flags['extra-args']) ?? (adapter === 'acp' && command === 'agy' ? buildAgyExtraArgs(permission) : undefined)
    harness = {
      adapter,
      ...(adapter === 'acp' ? { command } : {}),
      model: flags.model?.trim() ?? '',
      ...(flags.effort?.trim() ? { effort: flags.effort.trim() } : {}),
      ...(permission ? { permission } : {}),
      ...(extra_args?.length ? { extra_args } : {}),
    }
  } else if (stdin.isTTY && stdout.isTTY) {
    console.log('雅集 Yaji · 首次初始化全局默认 Bot')
    console.log('CLI: ' + localCLIs.map(cli => `${cli}=${found.includes(cli) ? 'OK' : 'missing'}`).join(' '))
    const rl = createPrompt({ input: stdin, output: stdout })
    try {
      const ask = async (prompt: string, fallback = '') => {
        const answer = (await rl.question(prompt)).trim()
        return answer || fallback
      }
      name = await ask(`默认 Bot 名称 [${name}]: `, name)
      const defaultAdapter = found[0] === 'agy' ? 'acp' : (found[0] ?? 'acp')
      const adapter = await ask(`底层 Adapter (acp/codex/pi/agy) [${defaultAdapter}]: `, defaultAdapter)
      let command = flags.command?.trim() ?? ''
      if (adapter === 'acp') {
        const defaultCmd = found.includes('agy') ? 'agy' : ''
        command = await ask(`ACP 命令${defaultCmd ? ` [${defaultCmd}]` : ''}: `, defaultCmd)
        required(command, 'ACP command')
      }
      const model = await ask(`Model (留空用默认，如 gemini-helium)${flags.model ? ` [${flags.model}]` : ''}: `, flags.model?.trim() ?? '')
      const effort = await ask(`思考强度 Effort (low/medium/high/xhigh/max，留空用默认)${flags.effort ? ` [${flags.effort}]` : ''}: `, flags.effort?.trim() ?? '')
      const defaultPerm = flags.permission?.trim() || 'full'
      const permission = await ask(`权限模式 Permission (full/default) [${defaultPerm}]: `, defaultPerm)
      let extra_args = parseExtraArgs(flags['extra-args'])
      if (adapter === 'acp' && !extra_args) {
        if (command === 'agy') {
          extra_args = buildAgyExtraArgs(permission)
        } else {
          const rawArgs = await ask('ACP extra_args JSON 数组 (可选，留空为 []): ', '')
          if (rawArgs) extra_args = parseExtraArgs(rawArgs)
        }
      }
      harness = {
        adapter,
        ...(adapter === 'acp' ? { command } : {}),
        model,
        ...(effort ? { effort } : {}),
        ...(permission ? { permission } : {}),
        ...(extra_args?.length ? { extra_args } : {}),
      }
    } finally {
      rl.close()
    }
  } else {
    const cli = found[0]
    console.log(`CLI: ${found.join(', ') || 'none'}`)
    if (!cli) {
      throw new Error('No local CLI available (agy, codex, pi). Install one or run "yaji init --adapter acp --command <bin> [--model <model>] [--effort <level>]".')
    }
    const base = defaultHarness(cli)
    const permission = flags.permission?.trim() || base.permission
    const extra_args = parseExtraArgs(flags['extra-args']) ?? (base.adapter === 'acp' && base.command === 'agy' ? buildAgyExtraArgs(permission) : base.extra_args)
    harness = {
      ...base,
      model: flags.model?.trim() ?? base.model,
      ...(flags.effort?.trim() ? { effort: flags.effort.trim() } : {}),
      ...(permission ? { permission } : {}),
      ...(extra_args?.length ? { extra_args } : {}),
    }
  }

  const created = initDefaultBot(store, { name, harness, soul: flags.soul, taste: flags.taste })
  console.log(created.createdUser ? 'Created USER.md' : 'Reused USER.md')
  console.log(`Created default bot ${created.name} (${created.botId}) · ${[harness.adapter, harness.command, harness.model || 'default', harness.effort, harness.permission].filter(Boolean).join(' · ')}`)
  console.log('Next: yaji  (opens current directory) or yaji chat (global lounge)')
  return created.botId
}

// Inspect existing files without bootstrapping a home, loading plugins or creating a space.
function inspect(cmd: string, action: string, id?: string) {
  const store = new Store(undefined, { initialize: false })
  function spaces(project?: string) {
    for (const sid of store.listSpaces()) {
      const meta = store.getSpace(sid)
      if (project && meta.project !== project) continue
      const names = store.getRoster(sid).map(botId => store.getBotName(botId))
      console.log(`${sid}  ${meta.cwd}  project=${meta.project ?? '-'}  bots=${names.join(',') || '-'}`)
    }
  }
  if (cmd === 'space' && action === 'list') return spaces()
  if (cmd === 'bot') {
    const defaultId = store.getDefaultBotId()
    if (action === 'list') {
      for (const botId of store.listBots()) {
        const name = store.getBotName(botId)
        const config = store.getHarness(botId)
        const tag = botId === defaultId ? '  [default]' : ''
        const idCol = name === botId ? '' : `  (${botId})`
        console.log(`${name}${idCol}  ${[config.adapter, config.model || 'default', config.effort].filter(Boolean).join('/')}${tag}`)
      }
      return
    }
    const botId = store.resolveBot(botName(id))
    const { name, harness, soul, taste, skills } = store.getBot(botId)
    const tag = botId === defaultId ? ' [default]' : ''
    console.log(`${name} (${botId})${tag}  ${store.botDir(botId)}\n${JSON.stringify(harness, null, 2)}`)
    console.log(`skills: ${skills.map(s => s.name).join(', ') || '-'}\n\nSOUL.md\n${soul}\n\ntaste.md\n${taste}`)
    console.log('dream · ' + dreamStatus(store, botId))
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

function display(store: Store) {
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
        process.stdout.write(`${store.getBotName(streaming)}  `)
      }
      process.stdout.write(event.chunk)
      return
    }
    finish()
    if (event.type === 'turn') streamed.delete(event.plan.botId)
    if (event.type === 'message' && event.message.from !== 'human' && !streamed.has(event.message.from)) {
      console.log(`${store.displaySender(event.message)}  ${event.message.text}`)
    }
    if (event.type === 'memory_changed') {
      const label = store.getBotName(event.botId)
      for (const file of event.files) console.log(`${label} · ${file.path}\n${file.lines.join('\n')}`)
    }
    if (event.type === 'interrupted') console.log(`${store.getBotName(event.botId)} interrupted`)
    if (event.type === 'limit') console.log(`Reached max_auto_turns (${event.max})`)
  }
}

async function main() {
  const string = { type: 'string' } as const
  const boolean = { type: 'boolean' } as const
  const { values: flags, positionals: [cmd, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      name: string, adapter: string, command: string, model: string, effort: string, permission: string, soul: string, taste: string,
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
  if (cmd === 'init') {
    await runInit(flags)
    return
  }
  if (cmd === 'install-bin') {
    const { path, home, channel } = installBin({ dev: flags.dev || process.env.YAJI_CHANNEL === 'dev', binDir: flags.dir })
    return console.log(`installed (${channel}) -> ${path} (YAJI_HOME=${home})`)
  }

  const [action, id, extra] = args
  if (cmd === 'bot' && action === 'rename') {
    if (args.length !== 3) throw new Error('Usage: yaji bot rename <bot> <new-name>')
    const store = new Store(undefined, { initialize: false })
    const res = store.renameBot(botName(id), botName(extra, 'new bot name'))
    console.log(`Renamed ${res.oldName} -> ${res.name} (${res.id})`)
    if (res.mentionsInFiles.length) {
      console.log(`Note: ${res.mentionsInFiles.map(f => `bots/${res.id}/${f}`).join(', ')} still mentions "${res.oldName}"`)
    }
    return
  }
  if (cmd === 'bot' && action === 'default') {
    if (args.length > 2) throw new Error('Usage: yaji bot default [<bot>]')
    const store = new Store(undefined, { initialize: false })
    if (!id) {
      const def = store.getDefaultBotId()
      console.log(def ? `${store.getBotName(def)} (${def})` : 'none (run yaji init)')
      return
    }
    const botId = store.setDefaultBot(botName(id))
    console.log(`Default bot: ${store.getBotName(botId)} (${botId})`)
    return
  }
  if (['bot', 'project', 'space'].includes(cmd) && (action === 'rm' || action === 'remove')) {
    if (args.length > 2) throw new Error(usage)
    const store = new Store(undefined, { initialize: false })
    if (cmd === 'bot') return void store.deleteBot(botName(id))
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
    const activeNames = store.activeNameSet()
    for (const m of rows) {
      const sender = store.displaySender(m, activeNames)
      const recipients = store.displayRecipients(m, activeNames).join(', ') || 'all'
      console.log(`#${m.seq}  ${m.ts}  ${sender} → ${recipients}  ${m.deleted ? '[已删除]' : m.text}`)
      for (const a of m.attachments ?? []) console.log(`  ${a.path} (${a.name}, ${a.size} B)`)
    }
    return
  }
  if (cmd === 'roster' && (!action || action === 'list')) {
    if (args.length > 1) throw new Error(usage)
    const store = new Store(undefined, { initialize: false })
    const sid = existingSpace(store, cwd, 'query')
    return console.log(store.getRoster(sid).map(botId => store.getBotName(botId)).join(' '))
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
        if (event.type === 'dream') console.log(formatDream(event, store.getBotName(event.botId)))
      })
      const controller = new AbortController()
      const stop = (signal: NodeJS.Signals) => {
        if (signal === 'SIGTERM') process.exitCode = 143
        controller.abort()
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        const target = flags.bot ? store.resolveBot(flags.bot.replace(/^@/, '')) : undefined
        const results = await runDream(runtime, {
          botId: target, force: flags.force, signal: controller.signal,
        })
        if (!results.length && !controller.signal.aborted) console.log('No dreams due')
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
      return
    }
    case 'bot': {
      const targetRef = botName(id)
      const patch: Partial<HarnessConfig> = {}
      const extraArgs = parseExtraArgs(flags['extra-args'])
      if (extraArgs !== undefined) patch.extra_args = extraArgs
      for (const key of ['adapter', 'command', 'model', 'effort', 'permission'] as const) {
        if (flags[key] !== undefined) patch[key] = flags[key]
      }
      if (action === 'create') {
        const adapter = required(flags.adapter, '--adapter')
        if (adapter === 'acp') required(flags.command, '--command')
        if (['codex', 'pi', 'agy'].includes(adapter)) patch.permission ??= 'full'
        const botId = store.createBot(targetRef, {
          ...patch, adapter, model: flags.model ?? '',
        }, flags.soul, flags.taste)
        console.log(`Created bot ${store.getBotName(botId)} (${botId})`)
      } else if (action === 'set-harness') {
        const botId = store.resolveBot(targetRef)
        const config = { ...store.getHarness(botId), ...patch }
        if (config.adapter === 'acp') required(config.command, '--command')
        else delete config.command
        store.setHarness(botId, config)
      } else throw new Error(usage)
      return
    }
    case 'roster': {
      if (action === 'set') {
        const bots = args.slice(1).map(s => store.resolveBot(s.replace(/^@/, '')))
        for (const bot of bots) store.getHarness(bot)
        const sid = bots.length ? space() : currentSpace()
        store.setRoster(sid, bots)
        return console.log(store.getRoster(sid).map(botId => store.getBotName(botId)).join(' '))
      }
      if (action === 'add') {
        const bot = store.resolveBot(botName(id))
        store.getHarness(bot)
        const sid = space()
        store.addToRoster(sid, bot)
        return console.log(store.getRoster(sid).map(botId => store.getBotName(botId)).join(' '))
      }
      if (action === 'rm' || action === 'remove') {
        const sid = currentSpace()
        const ref = botName(id)
        const roster = store.getRoster(sid)
        const resolved = roster.includes(ref) ? ref : store.resolveBot(ref)
        store.removeFromRoster(sid, resolved)
        return console.log(store.getRoster(sid).map(botId => store.getBotName(botId)).join(' '))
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
      if (!store.isInitialized()) {
        if (stdin.isTTY && stdout.isTTY) {
          await runInit({}, store)
          if (!store.isInitialized()) return
        } else {
          throw new Error(NOT_INITIALIZED_MESSAGE)
        }
      }
      const sid = cmd === 'chat' ? store.openLounge().spaceId : store.openSpace(cwd).spaceId
      const { replPlugin } = await import('./plugins/surface-repl.ts')
      return await replPlugin(runtime, sid).setup(host)
    }
    case 'compact': {
      const sid = currentSpace()
      const target = flags.bot ? store.resolveBot(flags.bot.replace(/^@/, '')) : undefined
      const stop = (signal: NodeJS.Signals) => {
        if (signal === 'SIGTERM') process.exitCode = 143
        bus.interrupt()
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      try {
        console.log(await bus.compact(sid, target))
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
      return
    }
    case 'send': {
      const text = required(args.join(' '), 'message')
      const sid = currentSpace()
      host.onMessage(display(store))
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
      const sid = currentSpace()
      const botId = store.resolveBot(botName(flags.bot, '--bot'))
      return console.log(formatExplain(bus.preview(sid, botId, flags.message)))
    }
    case 'reset': {
      const sid = currentSpace()
      const ref = flags.bot?.replace(/^@/, '')
      const sessions = store.getSessions(sid)
      const target = ref === undefined ? undefined
        : (Object.hasOwn(sessions.bots, ref) || Object.hasOwn(sessions.fresh ?? {}, ref) ? ref : store.resolveBot(ref))
      return store.resetSession(sid, target, { fresh: flags.fresh })
    }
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
