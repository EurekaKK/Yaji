import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  createReadStream, existsSync, mkdirSync, readdirSync, rmSync,
  statSync, watch, writeFileSync, type FSWatcher,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { TurnError } from '../core/bus.ts'
import { baseCliCatalog, discoverAllClis, normalizeCliBaseName, probeCustomAcpCli, type CliCapabilities } from '../core/cli-catalog.ts'
import { formatExplain } from '../core/context.ts'
import { availableBackend, detectLocalCLIs, executable, initDefaultBot, localCLIs } from '../core/proc.ts'
import { releaseTarget } from '../core/reload.ts'
import { NOT_INITIALIZED_MESSAGE, physicalPath, readText, spaceId, Store } from '../core/store.ts'
import { abortDreams, dreamStatus, runDream } from './memory-dream.ts'
import { defaultRouteTimeout } from './router.ts'
import type { Runtime } from '../core/runtime.ts'
import type { HarnessConfig, RouterConfig, RuntimeEvent, YajiConfig } from '../core/types.ts'

const mimeByExt: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
}

function doctorReport(store: Store) {
  const nodeOK = Number(process.versions.node.split('.')[0]) >= 24
  const found = localCLIs.filter(name => executable(name))
  const errors: string[] = []
  if (!nodeOK) errors.push('Node >=24 required')
  const defaultBotId = store.getDefaultBotId() ?? null
  const configuredDefault = existsSync(store.configPath) ? store.getConfig().default_bot : undefined
  if (configuredDefault && !store.listBots().includes(configuredDefault)) {
    errors.push(`Dangling default_bot: ${configuredDefault}`)
  }
  const duplicateNames = store.duplicateBotNames()
  for (const dup of duplicateNames) {
    errors.push(`Duplicate bot name "${dup.name}" (${dup.ids.join(', ')})`)
  }
  const bots = store.listBots().map(id => {
    const botName = store.getBotName(id)
    try {
      const config = store.getHarness(id)
      const backend = availableBackend(config, store.home)
      const name = config.adapter === 'acp' ? `acp/${config.command || '<command>'}` : config.adapter
      if (!backend) errors.push(`${botName}: missing backend ${name}`)
      return { id, name: botName, isDefault: id === defaultBotId, backend: name, ok: !!backend, adapter: config.adapter }
    } catch (error) {
      const message = (error as Error).message
      errors.push(`${botName}: ${message}`)
      return { id, name: botName, isDefault: id === defaultBotId, backend: 'invalid', ok: false, error: message }
    }
  })
  const usableRealBot = bots.some(b => b.ok && b.adapter !== 'scripted')
  let routerStatus: { enabled: boolean; backend?: string; ok: boolean; error?: string } = { enabled: false, ok: true }
  try {
    const router = store.getConfig().router
    if (router?.enabled) {
      const backend = availableBackend(router, join(store.home, 'runtime', 'router'))
      const name = router.adapter === 'acp' ? `acp/${router.command || '<command>'}` : router.adapter
      routerStatus = { enabled: true, backend: name, ok: !!backend }
      if (!backend) errors.push(`Router: missing backend ${name}`)
    }
  } catch (error) {
    const message = (error as Error).message
    routerStatus = { enabled: false, ok: false, error: message }
    errors.push(message)
  }
  if (!found.length && !usableRealBot) errors.push('No local CLI available (codex, agy, pi)')
  return {
    ok: errors.length === 0,
    initialized: store.isInitialized(),
    defaultBotId,
    duplicateNames,
    node: process.version,
    nodeOK,
    channel: process.env.YAJI_CHANNEL === 'dev' ? 'dev' : 'prod',
    home: store.home,
    current: releaseTarget(store.home, 'current') ?? null,
    prev: releaseTarget(store.home, 'prev') ?? null,
    clis: Object.fromEntries(localCLIs.map(name => [name, found.includes(name)])),
    bots,
    router: routerStatus,
    errors,
  }
}

class HttpError extends Error {
  status: number
  payload?: Record<string, unknown>
  constructor(status: number, message: string, payload?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.payload = payload
  }
}

function safeTokenMatch(provided: string, expected: string) {
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024) {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.length
    if (total > maxBytes) throw new HttpError(413, 'Request body too large')
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const buf = await readBody(req)
  if (!buf.length) return {} as T
  try { return JSON.parse(buf.toString('utf8')) as T }
  catch { throw new HttpError(400, 'Invalid JSON body') }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(data)
}

function normalizeHarness(host: Runtime['host'], input: Partial<HarnessConfig>): HarnessConfig {
  const adapter = (input.adapter ?? '').trim()
  if (!adapter) throw new HttpError(400, 'adapter is required')
  host.harness(adapter)
  const config: HarnessConfig = { adapter, model: (input.model ?? '').trim() }
  const command = (input.command ?? '').trim()
  if (adapter === 'acp') {
    if (!command) throw new HttpError(400, 'ACP requires command')
    config.command = command
  } else if (command && command !== adapter) {
    config.command = command
  }
  if (input.effort?.trim()) config.effort = input.effort.trim()
  if (input.permission?.trim()) config.permission = input.permission.trim()
  if (Array.isArray(input.extra_args)) {
    const clean = input.extra_args.map(s => String(s)).filter(Boolean)
    if (clean.length) config.extra_args = clean
  }
  return config
}

function normalizeRouter(host: Runtime['host'], prev: RouterConfig | undefined, patch: Partial<RouterConfig>): RouterConfig {
  const next: RouterConfig = { enabled: false, adapter: '', model: '', ...prev, ...patch }
  const wasAgyAcp = prev?.adapter === 'acp' && !!prev?.command && normalizeCliBaseName(prev.command) === 'agy'
  next.adapter = (next.adapter ?? '').trim()
  next.model = (next.model ?? '').trim()
  if (next.effort !== undefined && !next.effort.trim()) delete next.effort
  else if (next.effort) next.effort = next.effort.trim()
  if (Array.isArray(next.extra_args)) {
    const clean = next.extra_args.map(s => String(s)).filter(Boolean)
    if (clean.length) next.extra_args = clean
    else delete next.extra_args
  }
  if (next.timeout_ms === undefined || next.timeout_ms === null || (next.timeout_ms as unknown) === '') {
    delete next.timeout_ms
  } else {
    const ms = Number(next.timeout_ms)
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new HttpError(400, 'router.timeout_ms must be a positive integer')
    next.timeout_ms = ms
  }
  if (next.enabled || next.adapter) {
    if (!next.adapter) throw new HttpError(400, 'Configure router adapter before enabling')
    host.harness(next.adapter)
    const cmd = (next.command ?? '').trim()
    if (next.adapter === 'acp') {
      if (!cmd) throw new HttpError(400, 'ACP router requires command')
      next.command = cmd
    } else if (cmd && cmd !== next.adapter) {
      next.command = cmd
    } else {
      delete next.command
    }
  } else {
    delete next.command
    delete next.effort
    delete next.extra_args
  }
  const isAgyAcp = next.adapter === 'acp' && !!next.command && normalizeCliBaseName(next.command) === 'agy'
  if (isAgyAcp) next.extra_args ??= ['acp', '--stdio']
  else if (wasAgyAcp && next.extra_args?.length === 2 &&
    next.extra_args[0] === 'acp' && next.extra_args[1] === '--stdio') delete next.extra_args
  return next
}

function resolveEditableMemoryPath(store: Store, relPath: string) {
  const clean = relPath.replaceAll('\\', '/').replace(/^\/+/, '')
  if (!clean || clean.includes('..')) throw new HttpError(400, 'Invalid memory path')
  if (clean === 'USER.md') {
    return {
      abs: store.userPath,
      write: (text: string) => store.setUser(text),
    }
  }
  const botMatch = clean.match(/^bots\/([^/]+)\/(SOUL\.md|taste\.md)$/)
  if (botMatch) {
    const [, botId, file] = botMatch
    if (!store.listBots().includes(botId)) throw new HttpError(404, `Unknown bot: ${botId}`)
    return {
      abs: join(store.botDir(botId), file),
      write: (text: string) => store.setBotFile(botId, file as 'SOUL.md' | 'taste.md', text),
    }
  }
  const projMatch = clean.match(/^projects\/([^/]+)\/(project\.md|(?:memory|decisions)\/[^/]+\.md)$/)
  if (projMatch) {
    const [, projectId, file] = projMatch
    if (!store.listProjects().includes(projectId)) throw new HttpError(404, `Unknown project: ${projectId}`)
    return {
      abs: join(store.projectDir(projectId), file),
      write: (text: string) => store.setProjectFile(projectId, file as 'project.md' | `${'memory' | 'decisions'}/${string}.md`, text),
    }
  }
  throw new HttpError(403, `Memory file is read-only or outside allowed scope: ${clean}`)
}

export interface ServerHandle {
  url: string
  port: number
  token: string
  close(): Promise<void>
}

interface BotActiveState {
  phase: 'thinking' | 'activity' | 'streaming'
  activity?: string
  preview?: string
  queued: number
}

interface SpaceActiveState {
  routing: boolean
  bots: Record<string, BotActiveState>
}

export async function startServer(
  runtime: Runtime,
  { port = 0, host: bindHost = '127.0.0.1', token = randomBytes(24).toString('hex') }: {
    port?: number; host?: string; token?: string
  } = {},
): Promise<ServerHandle> {
  const { store, host, bus } = runtime
  const clients = new Set<ServerResponse>()
  const active = new Map<string, SpaceActiveState>()
  const dreaming = new Set<string>()
  const lastSeq = new Map<string, number>()
  const chatSizes = new Map<string, number>()
  const chatTags = new Map<string, string>()
  const uploadedFiles = new Set<string>()
  const pendingJobs = new Set<Promise<void>>()
  const probeController = new AbortController()
  let cliCache: { clis: CliCapabilities[]; fetchedAt: number } | null = null
  let cliInflight: Promise<{ clis: CliCapabilities[]; fetchedAt: number }> | null = null

  async function loadCliCatalog(refresh = false) {
    if (!refresh && cliCache) return cliCache
    if (!refresh && cliInflight) return cliInflight
    const skipProbe = process.env.YAJI_DISABLE_CLI_PROBE === '1'
    const job = discoverAllClis(store.home, {
      yajiHome: store.home,
      signal: probeController.signal,
      skipProbe,
    }).then(clis => {
      const result = { clis, fetchedAt: Date.now() }
      if (!probeController.signal.aborted) cliCache = result
      return result
    }).finally(() => {
      if (cliInflight === job) cliInflight = null
    })
    cliInflight = job
    return job
  }

  function ensureActive(space: string) {
    let state = active.get(space)
    if (!state) {
      state = { routing: false, bots: {} }
      active.set(space, state)
    }
    return state
  }

  function broadcast(payload: object) {
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const res of clients) {
      try { res.write(frame) } catch { clients.delete(res) }
    }
  }

  function syncSpaceCursor(sid: string) {
    const path = store.chatPath(sid)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat) return
    chatSizes.set(sid, stat.size)
    chatTags.set(sid, `${stat.mtimeMs}:${stat.size}`)
    const latest = store.readHistory(sid, { limit: 1 })[0]
    if (latest) lastSeq.set(sid, Math.max(lastSeq.get(sid) ?? 0, latest.seq))
  }

  for (const sid of store.listSpaces()) syncSpaceCursor(sid)

  host.onMessage((event: RuntimeEvent) => {
    switch (event.type) {
      case 'routing':
        ensureActive(event.spaceId).routing = event.active
        break
      case 'turn': {
        const s = ensureActive(event.plan.spaceId)
        s.bots[event.plan.botId] = { phase: 'thinking', queued: s.bots[event.plan.botId]?.queued ?? 0 }
        break
      }
      case 'queue':
        if (event.spaceId) {
          const s = ensureActive(event.spaceId)
          if (s.bots[event.botId]) s.bots[event.botId].queued = event.count
          else if (event.count > 0) s.bots[event.botId] = { phase: 'thinking', queued: event.count }
        }
        break
      case 'activity':
        if (event.spaceId) {
          const s = ensureActive(event.spaceId)
          const b = s.bots[event.botId] ?? { phase: 'activity', queued: 0 }
          b.phase = 'activity'
          b.activity = event.text
          s.bots[event.botId] = b
        }
        break
      case 'delta':
        if (event.spaceId) {
          const s = ensureActive(event.spaceId)
          const b = s.bots[event.botId] ?? { phase: 'streaming', queued: 0 }
          b.phase = 'streaming'
          b.preview = (b.preview ?? '') + event.chunk
          s.bots[event.botId] = b
        }
        break
      case 'message': {
        lastSeq.set(event.spaceId, Math.max(lastSeq.get(event.spaceId) ?? 0, event.message.seq))
        const stat = statSync(store.chatPath(event.spaceId), { throwIfNoEntry: false })
        if (stat) {
          chatSizes.set(event.spaceId, stat.size)
          chatTags.set(event.spaceId, `${stat.mtimeMs}:${stat.size}`)
        }
        const s = active.get(event.spaceId)
        if (s && event.message.from !== 'human') delete s.bots[event.message.from]
        break
      }
      case 'message_updated': {
        lastSeq.set(event.spaceId, Math.max(lastSeq.get(event.spaceId) ?? 0, event.message.seq))
        const stat = statSync(store.chatPath(event.spaceId), { throwIfNoEntry: false })
        if (stat) {
          chatSizes.set(event.spaceId, stat.size)
          chatTags.set(event.spaceId, `${stat.mtimeMs}:${stat.size}`)
        }
        break
      }
      case 'turn_error':
      case 'no_reply':
      case 'interrupted':
        if (event.spaceId) {
          const s = active.get(event.spaceId)
          if (s) delete s.bots[event.botId]
        }
        break
      case 'dream_start':
        dreaming.add(event.botId)
        break
      case 'dream_end':
        dreaming.delete(event.botId)
        break
    }
    if (event.type === 'turn') {
      // Trim heavy prompt text from live SSE turn start events; /explain fetches full plans on demand.
      broadcast({
        type: 'turn',
        spaceId: event.plan.spaceId,
        botId: event.plan.botId,
        mode: event.plan.mode,
        reason: event.plan.reason,
      })
    } else {
      broadcast(event)
    }
  })

  // Cross-process sync: detect external CLI/TUI appends to chat.jsonl and edits to config/memory files.
  let syncTimer: NodeJS.Timeout | undefined
  let watcher: FSWatcher | undefined
  let lastMetaFingerprint = ''

  function listDirs(parent: string) {
    try { return readdirSync(parent, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort() }
    catch { return [] }
  }

  function listMdFiles(dir: string) {
    try { return readdirSync(dir).filter(name => name.endsWith('.md')).sort() }
    catch { return [] }
  }

  function statTag(path: string) {
    const s = statSync(path, { throwIfNoEntry: false })
    return s ? `${s.mtimeMs}:${s.size}` : '-'
  }

  function metaFingerprint() {
    const parts: string[] = [
      `c:${statTag(store.configPath)}`,
      `u:${statTag(store.userPath)}`,
      `d:${statTag(store.dreamsPath)}`,
    ]
    for (const botId of listDirs(join(store.home, 'bots'))) {
      const dir = join(store.home, 'bots', botId)
      const skillsDir = join(dir, 'skills')
      parts.push(`b:${botId}:${statTag(join(dir, 'bot.toml'))}:${statTag(join(dir, 'harness.toml'))}:${statTag(join(dir, 'SOUL.md'))}:${statTag(join(dir, 'taste.md'))}:${statTag(skillsDir)}`)
      try {
        for (const entry of readdirSync(skillsDir).sort()) {
          const p = join(skillsDir, entry)
          const st = statSync(p, { throwIfNoEntry: false })
          if (!st) continue
          parts.push(`sk:${botId}/${entry}:${st.isDirectory() ? statTag(join(p, 'SKILL.md')) : `${st.mtimeMs}:${st.size}`}`)
        }
      } catch {}
    }
    for (const projId of listDirs(join(store.home, 'projects'))) {
      const dir = join(store.home, 'projects', projId)
      parts.push(`p:${projId}:${statTag(join(dir, 'project.md'))}`)
      for (const sub of ['memory', 'decisions']) {
        const subDir = join(dir, sub)
        for (const f of listMdFiles(subDir)) parts.push(`pf:${projId}/${sub}/${f}:${statTag(join(subDir, f))}`)
      }
    }
    for (const sid of listDirs(join(store.home, 'spaces'))) {
      const dir = join(store.home, 'spaces', sid)
      parts.push(`s:${sid}:${statTag(join(dir, 'space.toml'))}:${statTag(join(dir, 'roster.toml'))}:${statTag(join(dir, 'sessions.toml'))}`)
    }
    return parts.join('|')
  }

  lastMetaFingerprint = metaFingerprint()

  function pollExternalChanges() {
    if (!clients.size) return
    try {
      for (const sid of listDirs(join(store.home, 'spaces'))) {
        const path = join(store.home, 'spaces', sid, 'chat.jsonl')
        const stat = statSync(path, { throwIfNoEntry: false })
        if (!stat) continue
        const tag = `${stat.mtimeMs}:${stat.size}`
        const prevSize = chatSizes.get(sid)
        const prevTag = chatTags.get(sid)
        if (prevSize !== undefined && stat.size === prevSize && prevTag === tag) continue
        chatSizes.set(sid, stat.size)
        chatTags.set(sid, tag)
        const prev = lastSeq.get(sid) ?? 0
        const fresh = store.readHistory(sid, { from: prev + 1 })
        if (fresh.length) {
          for (const msg of fresh) {
            lastSeq.set(sid, Math.max(lastSeq.get(sid) ?? 0, msg.seq))
            broadcast({ type: 'message', spaceId: sid, message: msg, external: true })
          }
        } else if (prevTag !== undefined) {
          broadcast({ type: 'messages_changed', spaceId: sid, ts: Date.now() })
        }
      }
      const fp = metaFingerprint()
      if (fp !== lastMetaFingerprint) {
        lastMetaFingerprint = fp
        broadcast({ type: 'sync', ts: Date.now() })
      }
    } catch {
      // Transient atomic rename windows are harmless; next tick reconciles.
    }
  }

  function scheduleSync() {
    if (syncTimer) return
    syncTimer = setTimeout(() => {
      syncTimer = undefined
      pollExternalChanges()
    }, 150)
    syncTimer.unref()
  }

  let watching = false
  try {
    watcher = watch(store.home, { recursive: true }, (_event, filename) => {
      const name = filename ? String(filename) : ''
      if (name.includes('.tmp') || name.endsWith('.lock') || name.includes('runtime/uploads')) return
      scheduleSync()
    })
    watcher.on('error', () => { watching = false })
    watching = true
  } catch {
    // Recursive fs.watch may be unavailable on some filesystems; polling fallback still runs.
  }
  const pollInterval = setInterval(pollExternalChanges, watching ? 5000 : 1000).unref()
  const heartbeat = setInterval(() => {
    for (const res of clients) {
      try { res.write(': ping\n\n') } catch { clients.delete(res) }
    }
  }, 15_000).unref()

  function workspaceState() {
    const loungePath = physicalPath(join(store.home, 'lounge'))
    const loungeSid = spaceId(loungePath)
    const spaceIds = store.listSpaces()
    const spaces = spaceIds
      .map(id => ({ id, meta: store.getSpace(id) }))
      .filter(({ id, meta }) => id === loungeSid || !meta.hidden)
      .map(({ id, meta }) => {
        const roster = store.getRoster(id)
        const last = store.readHistory(id, { limit: 1 })[0] ?? null
        const state = active.get(id)
        return {
          id,
          cwd: meta.cwd,
          name: id === loungeSid ? 'Lounge' : basename(meta.cwd) || meta.cwd,
          project: meta.project ?? null,
          created_at: meta.created_at,
          roster,
          isLounge: id === loungeSid,
          lastMessage: last,
          routing: state?.routing ?? false,
          activeBots: state?.bots ?? {},
        }
      }).sort((a, b) => {
      if (a.isLounge !== b.isLounge) return a.isLounge ? -1 : 1
      const tsA = a.lastMessage?.ts ?? a.created_at
      const tsB = b.lastMessage?.ts ?? b.created_at
      return tsB.localeCompare(tsA)
    })

    const dreams = store.getDreams().bots
    const defaultBotId = store.getDefaultBotId() ?? null
    const resolvedModels = new Map<string, { adapter: string; command: string; model: string; updatedAt: string }>()
    for (const sid of spaceIds) {
      let sessBots: Record<string, { adapter?: string; command?: string; resolved_model?: string; updated_at?: string }>
      try { sessBots = store.getSessions(sid).bots } catch { continue }
      for (const [botId, rec] of Object.entries(sessBots)) {
        if (!rec?.resolved_model) continue
        const prev = resolvedModels.get(botId)
        const ts = rec.updated_at ?? ''
        if (!prev || ts > prev.updatedAt) {
          resolvedModels.set(botId, {
            adapter: rec.adapter ?? '',
            command: rec.command ?? '',
            model: rec.resolved_model,
            updatedAt: ts,
          })
        }
      }
    }
    const bots = store.listBots().map(id => {
      const profile = store.getBot(id)
      const cached = resolvedModels.get(id)
      const matchesHarness = cached
        && cached.adapter === profile.harness.adapter
        && cached.command === (profile.harness.command ?? '')
      return {
        ...profile,
        isDefault: id === defaultBotId,
        displayModel: profile.harness.model || (matchesHarness ? cached.model : ''),
        dreamStatus: dreamStatus(store, id),
        dreamRecord: dreams[id] ?? null,
        dreaming: dreaming.has(id),
      }
    })

    const projects = store.listProjects().map(id => ({
      id,
      description: readText(join(store.projectDir(id), 'project.md')),
      files: store.projectFiles(id),
    }))

    return {
      home: store.home,
      channel: process.env.YAJI_CHANNEL === 'dev' ? 'dev' : 'prod',
      initialized: store.isInitialized(),
      defaultBotId,
      detectedClis: detectLocalCLIs(),
      config: store.getConfig(),
      defaultRouteTimeout,
      loungeId: spaceIds.includes(loungeSid) ? loungeSid : null,
      spaces,
      bots,
      projects,
      dreaming: [...dreaming],
    }
  }

  function memoryFilesForSpace(sid: string) {
    const items: {
      relPath: string; label: string; group: 'User' | 'Bot' | 'Project'; owner?: string
      readonly: boolean; content: string; size: number; mtimeMs: number
    }[] = []
    function pushFile(abs: string, label: string, group: 'User' | 'Bot' | 'Project', owner?: string, readonly = false) {
      const stat = statSync(abs, { throwIfNoEntry: false })
      items.push({
        relPath: relative(store.home, abs).replaceAll('\\', '/'),
        label, group, owner, readonly,
        content: readText(abs),
        size: stat?.size ?? 0,
        mtimeMs: stat ? Math.floor(stat.mtimeMs) : 0,
      })
    }
    pushFile(store.userPath, 'USER.md', 'User')
    for (const botId of store.getRoster(sid)) {
      const dir = store.botDir(botId)
      const label = store.getBotName(botId)
      pushFile(join(dir, 'SOUL.md'), `${label} / SOUL.md`, 'Bot', botId)
      pushFile(join(dir, 'taste.md'), `${label} / taste.md`, 'Bot', botId)
      for (const skill of store.listBotSkills(botId)) {
        const stat = statSync(skill.path, { throwIfNoEntry: false })
        items.push({
          relPath: relative(store.home, skill.path).replaceAll('\\', '/'),
          label: `${label} / skill: ${skill.name}`,
          group: 'Bot',
          owner: botId,
          readonly: true,
          content: readText(skill.path),
          size: stat?.size ?? 0,
          mtimeMs: stat ? Math.floor(stat.mtimeMs) : 0,
        })
      }
    }
    const { project } = store.getSpace(sid)
    if (project && store.listProjects().includes(project)) {
      const dir = store.projectDir(project)
      for (const name of store.projectFiles(project)) {
        pushFile(join(dir, name), `${project} / ${name}`, 'Project', project)
      }
    }
    return { project: project ?? null, files: items }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    const method = req.method ?? 'GET'
    const pathname = url.pathname

    // Authenticate all /api/* routes via Bearer header (or query token strictly on media GETs for <img>/<video>).
    const mediaMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/media\/([^/]+)$/)
    const authHeader = req.headers.authorization ?? ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
    const queryToken = method === 'GET' && mediaMatch ? (url.searchParams.get('token') ?? '') : ''
    const candidate = bearer || queryToken
    if (!candidate || !safeTokenMatch(candidate, token)) {
      throw new HttpError(401, 'Unauthorized')
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      })
      res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`)
      clients.add(res)
      if (!cliCache && !cliInflight && process.env.YAJI_DISABLE_CLI_PROBE !== '1') {
        void loadCliCatalog(false).catch(() => {})
      }
      req.on('close', () => clients.delete(res))
      return
    }

    if (method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, workspaceState())
    }

    if (method === 'GET' && pathname === '/api/clis') {
      const refresh = url.searchParams.get('refresh') === '1'
      const fast = url.searchParams.get('fast') === '1'
      if (fast && !refresh) {
        if (cliCache) return sendJson(res, 200, cliCache)
        if (!cliInflight && process.env.YAJI_DISABLE_CLI_PROBE !== '1') {
          void loadCliCatalog(false).catch(() => {})
        }
        return sendJson(res, 200, { clis: baseCliCatalog({ cwd: store.home }), fetchedAt: 0, loading: process.env.YAJI_DISABLE_CLI_PROBE !== '1' })
      }
      return sendJson(res, 200, await loadCliCatalog(refresh))
    }

    if (method === 'POST' && pathname === '/api/clis/probe-acp') {
      const { command, extra_args = [] } = await readJson<{ command?: string; extra_args?: string[] }>(req)
      const cmd = (command ?? '').trim()
      if (!cmd) throw new HttpError(400, 'command is required')
      const cleanArgs = Array.isArray(extra_args) ? extra_args.map(String).filter(Boolean) : []
      const cli = await probeCustomAcpCli(cmd, cleanArgs, store.home, { signal: probeController.signal })
      return sendJson(res, 200, { cli })
    }

    if (method === 'GET' && pathname === '/api/doctor') {
      return sendJson(res, 200, doctorReport(store))
    }

    if (method === 'POST' && pathname === '/api/init') {
      if (store.isInitialized()) throw new HttpError(409, 'Yaji is already initialized')
      const { name, harness, soul, taste } = await readJson<{
        name?: string; harness?: Partial<HarnessConfig>; soul?: string; taste?: string
      }>(req)
      const config = normalizeHarness(host, harness ?? {})
      if (config.adapter === 'acp' && config.command === 'agy' && !config.extra_args?.length) {
        config.extra_args = config.permission === 'full'
          ? ['acp', '--stdio', '--dangerously-skip-permissions']
          : ['acp', '--stdio']
      }
      const created = initDefaultBot(store, { name, harness: config, soul, taste })
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', ts: Date.now() })
      return sendJson(res, 201, { bot: store.getBot(created.botId), state: workspaceState() })
    }

    if (method === 'POST' && pathname === '/api/spaces/lounge') {
      if (!store.isInitialized()) throw new HttpError(409, NOT_INITIALIZED_MESSAGE)
      const { spaceId: sid } = store.openLounge()
      syncSpaceCursor(sid)
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', ts: Date.now() })
      return sendJson(res, 200, { spaceId: sid, state: workspaceState() })
    }

    if (method === 'POST' && pathname === '/api/spaces/open') {
      if (!store.isInitialized()) throw new HttpError(409, NOT_INITIALIZED_MESSAGE)
      const { cwd } = await readJson<{ cwd?: string }>(req)
      if (!cwd?.trim()) throw new HttpError(400, 'cwd is required')
      const resolved = resolve(cwd.trim())
      const stat = statSync(resolved, { throwIfNoEntry: false })
      if (!stat?.isDirectory()) throw new HttpError(400, `Directory not found: ${resolved}`)
      const { spaceId: sid } = store.openSpace(resolved)
      syncSpaceCursor(sid)
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', ts: Date.now() })
      return sendJson(res, 200, { spaceId: sid, state: workspaceState() })
    }

    if (method === 'GET' && mediaMatch) {
      const sid = decodeURIComponent(mediaMatch[1])
      const filename = decodeURIComponent(mediaMatch[2])
      if (!store.listSpaces().includes(sid)) throw new HttpError(404, `Unknown space: ${sid}`)
      if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
        throw new HttpError(400, 'Invalid media filename')
      }
      const mediaDir = resolve(store.spaceDir(sid), 'media')
      const filePath = resolve(mediaDir, filename)
      if (!filePath.startsWith(mediaDir + sep)) throw new HttpError(400, 'Invalid media path')
      const stat = statSync(filePath, { throwIfNoEntry: false })
      if (!stat?.isFile()) throw new HttpError(404, 'Media not found')
      const mime = mimeByExt[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
      res.writeHead(200, { 'content-type': mime, 'content-length': String(stat.size), 'cache-control': 'private, max-age=3600' })
      createReadStream(filePath).pipe(res)
      return
    }

    const msgMatch = pathname.match(/^\/api\/spaces\/([^/]+)\/messages\/(\d+)$/)
    if (msgMatch) {
      const sid = decodeURIComponent(msgMatch[1])
      const seq = Number(msgMatch[2])
      if (!store.listSpaces().includes(sid)) throw new HttpError(404, `Unknown space: ${sid}`)
      if (!Number.isSafeInteger(seq) || seq < 1) throw new HttpError(400, `Invalid message seq: ${msgMatch[2]}`)

      if (method === 'PUT') {
        const { text = '' } = await readJson<{ text?: string }>(req)
        try {
          bus.validateEditHumanMessage(sid, seq, text)
        } catch (error) {
          const msg = (error as Error).message
          throw new HttpError(/请先停止|busy/i.test(msg) ? 409 : 400, msg)
        }
        const job = bus.editAndResendHumanMessage(sid, seq, text)
          .then(() => undefined)
          .catch(error => {
            if (error instanceof TurnError) return
            const errs = error instanceof AggregateError ? error.errors : [error]
            for (const err of errs) {
              if (err instanceof TurnError) continue
              broadcast({ type: 'human_error', spaceId: sid, error: err instanceof Error ? err.message : String(err) })
            }
          })
          .finally(() => pendingJobs.delete(job))
        pendingJobs.add(job)
        return sendJson(res, 202, { ok: true })
      }

      if (method === 'DELETE') {
        if (bus.isSpaceBusy(sid)) throw new HttpError(409, '请先停止当前回复后再删除消息')
        const deleted = store.deleteMessage(sid, seq)
        const stat = statSync(store.chatPath(sid), { throwIfNoEntry: false })
        if (stat) {
          chatSizes.set(sid, stat.size)
          chatTags.set(sid, `${stat.mtimeMs}:${stat.size}`)
        }
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'message_updated', spaceId: sid, message: deleted })
        broadcast({ type: 'sync', spaceId: sid, ts: Date.now() })
        return sendJson(res, 200, { message: deleted })
      }
    }

    const spaceMatch = pathname.match(/^\/api\/spaces\/([^/]+)(?:\/([^/]+))?$/)
    if (spaceMatch) {
      const sid = decodeURIComponent(spaceMatch[1])
      const sub = spaceMatch[2]
      if (!store.listSpaces().includes(sid)) throw new HttpError(404, `Unknown space: ${sid}`)

      if (!sub && method === 'DELETE') {
        const loungeSid = spaceId(physicalPath(join(store.home, 'lounge')))
        if (sid === loungeSid) throw new HttpError(400, 'Cannot delete Lounge space')
        bus.interrupt(undefined, { spaceId: sid })
        store.deleteSpace(sid)
        active.delete(sid)
        lastSeq.delete(sid)
        chatSizes.delete(sid)
        chatTags.delete(sid)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 200, { ok: true })
      }

      if (sub === 'hidden' && method === 'PUT') {
        const { hidden = true } = await readJson<{ hidden?: boolean }>(req)
        const loungeSid = spaceId(physicalPath(join(store.home, 'lounge')))
        if (sid === loungeSid && hidden) throw new HttpError(400, 'Cannot hide Lounge space')
        if (hidden) bus.interrupt(undefined, { spaceId: sid })
        store.setSpaceHidden(sid, !!hidden)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', spaceId: sid, ts: Date.now() })
        return sendJson(res, 200, { ok: true, hidden: !!hidden })
      }

      if (sub === 'roster' && method === 'PUT') {
        const { bots } = await readJson<{ bots?: string[] }>(req)
        if (!Array.isArray(bots)) throw new HttpError(400, 'bots array is required')
        store.setRoster(sid, bots.map(ref => store.resolveBot(String(ref).replace(/^@/, ''))))
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', spaceId: sid, ts: Date.now() })
        return sendJson(res, 200, { roster: store.getRoster(sid) })
      }

      if (sub === 'project' && method === 'PUT') {
        const { project } = await readJson<{ project?: string | null }>(req)
        store.linkProject(sid, project ? String(project) : undefined)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', spaceId: sid, ts: Date.now() })
        return sendJson(res, 200, { project: store.getSpace(sid).project ?? null })
      }

      if (sub === 'messages' && method === 'GET') {
        const beforeRaw = url.searchParams.get('before')
        const limitRaw = url.searchParams.get('limit')
        const query = url.searchParams.get('query') || undefined
        const before = beforeRaw ? Number(beforeRaw) : undefined
        const limit = Math.min(200, Math.max(1, limitRaw ? Number(limitRaw) : 50))
        const to = before && Number.isSafeInteger(before) && before > 1 ? before - 1 : Infinity
        const rows = store.readHistory(sid, { to, limit: limit + 1, query })
        const hasMore = rows.length > limit
        const messages = hasMore ? rows.slice(1) : rows
        syncSpaceCursor(sid)
        return sendJson(res, 200, { messages, hasMore })
      }

      if (sub === 'messages' && method === 'POST') {
        const { text = '', interrupt = false, attachments = [] } = await readJson<{
          text?: string; interrupt?: boolean; attachments?: string[]
        }>(req)
        const files = Array.isArray(attachments) ? attachments.map(String) : []
        for (const f of files) {
          if (!existsSync(f)) throw new HttpError(400, `Attachment not found: ${f}`)
        }
        try {
          bus.validateHumanMessage(sid, text, files)
        } catch (error) {
          throw new HttpError(400, (error as Error).message)
        }
        const job = bus.sendHumanMessage(sid, text, { interrupt: !!interrupt, attachments: files })
          .then(() => undefined)
          .catch(error => {
            if (error instanceof TurnError) return
            const errs = error instanceof AggregateError ? error.errors : [error]
            for (const err of errs) {
              if (err instanceof TurnError) continue
              broadcast({ type: 'human_error', spaceId: sid, error: err instanceof Error ? err.message : String(err) })
            }
          })
          .finally(() => {
            pendingJobs.delete(job)
            for (const f of files) {
              if (uploadedFiles.delete(f)) rmSync(f, { force: true })
            }
          })
        pendingJobs.add(job)
        return sendJson(res, 202, { ok: true })
      }

      if (sub === 'upload' && method === 'POST') {
        const rawName = decodeURIComponent(String(req.headers['x-filename'] ?? 'attachment.bin'))
        const cleanName = basename(rawName).replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'attachment.bin'
        const body = await readBody(req, 50 * 1024 * 1024)
        const dir = join(store.home, 'runtime', 'uploads')
        mkdirSync(dir, { recursive: true })
        const dest = join(dir, `${randomUUID().slice(0, 8)}-${cleanName}`)
        writeFileSync(dest, body, { mode: 0o600 })
        uploadedFiles.add(dest)
        return sendJson(res, 200, { path: dest, name: cleanName, size: body.length })
      }

      if (sub === 'stop' && method === 'POST') {
        const { botId } = await readJson<{ botId?: string }>(req)
        const resolved = botId ? store.resolveBot(botId) : undefined
        const targets = resolved ? [resolved] : undefined
        bus.interrupt(targets, { spaceId: sid })
        const stoppedDreams = abortDreams(host, targets)
        return sendJson(res, 200, { ok: true, stoppedDreams })
      }

      if (sub === 'reset' && method === 'POST') {
        const { botId, fresh = false } = await readJson<{ botId?: string; fresh?: boolean }>(req)
        const resolved = botId ? store.resolveBot(botId) : undefined
        bus.interrupt(resolved ? [resolved] : undefined, { spaceId: sid })
        store.resetSession(sid, resolved, { fresh: !!fresh })
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', spaceId: sid, ts: Date.now() })
        return sendJson(res, 200, { ok: true })
      }

      if (sub === 'compact' && method === 'POST') {
        const { botId } = await readJson<{ botId?: string }>(req)
        const resolved = botId ? store.resolveBot(botId) : undefined
        const summary = await bus.compact(sid, resolved)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', spaceId: sid, ts: Date.now() })
        return sendJson(res, 200, { summary })
      }

      if (sub === 'explain' && method === 'POST') {
        const { botId, text } = await readJson<{ botId?: string; text?: string }>(req)
        if (!botId) throw new HttpError(400, 'botId is required')
        const resolved = store.resolveBot(botId)
        const plan = bus.preview(sid, resolved, text?.trim() || undefined)
        const fullPrompt = [plan.request.systemContext, plan.request.prompt].filter(Boolean).join('\n\n')
        return sendJson(res, 200, {
          plan: {
            botId: plan.botId,
            botName: plan.botName,
            roster: plan.roster,
            mode: plan.mode,
            reason: plan.reason,
            sections: plan.sections,
            systemContext: plan.request.systemContext ?? '',
            prompt: plan.request.prompt,
            totalChars: fullPrompt.length,
            totalTokens: Math.ceil(fullPrompt.length / 4),
          },
          formatted: formatExplain(plan),
        })
      }

      if (sub === 'memory' && method === 'GET') {
        return sendJson(res, 200, memoryFilesForSpace(sid))
      }
    }

    if (method === 'PUT' && pathname === '/api/memory/file') {
      const { relPath, content, expectedMtimeMs, force = false } = await readJson<{
        relPath?: string; content?: string; expectedMtimeMs?: number; force?: boolean
      }>(req)
      if (!relPath || typeof content !== 'string') throw new HttpError(400, 'relPath and content are required')
      const target = resolveEditableMemoryPath(store, relPath)
      const currentStat = statSync(target.abs, { throwIfNoEntry: false })
      const currentMtime = currentStat ? Math.floor(currentStat.mtimeMs) : 0
      if (!force && expectedMtimeMs !== undefined && currentMtime !== expectedMtimeMs) {
        throw new HttpError(409, 'File was modified externally', {
          currentMtimeMs: currentMtime,
          currentContent: readText(target.abs),
        })
      }
      target.write(content)
      const nextStat = statSync(target.abs, { throwIfNoEntry: false })
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', path: relPath, ts: Date.now() })
      return sendJson(res, 200, {
        ok: true,
        relPath,
        size: nextStat?.size ?? 0,
        mtimeMs: nextStat ? Math.floor(nextStat.mtimeMs) : 0,
      })
    }

    if (method === 'POST' && pathname === '/api/bots') {
      const { name, id, harness, soul = '', taste = '' } = await readJson<{
        name?: string; id?: string; harness?: Partial<HarnessConfig>; soul?: string; taste?: string
      }>(req)
      const botName = (name ?? id ?? '').trim().replace(/^@/, '')
      if (!botName) throw new HttpError(400, 'Bot name is required')
      const config = normalizeHarness(host, harness ?? {})
      const botId = store.createBot(botName, config, soul, taste)
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', ts: Date.now() })
      return sendJson(res, 201, { bot: store.getBot(botId) })
    }

    const botMatch = pathname.match(/^\/api\/bots\/([^/]+)(?:\/([^/]+))?$/)
    if (botMatch) {
      const botId = decodeURIComponent(botMatch[1])
      const sub = botMatch[2]
      if (!store.listBots().includes(botId)) throw new HttpError(404, `Unknown bot: ${botId}`)
      if (!sub && method === 'DELETE') {
        store.deleteBot(botId)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 200, { ok: true })
      }
      if (sub === 'name' && method === 'PUT') {
        const { name } = await readJson<{ name?: string }>(req)
        const resRename = store.renameBot(botId, String(name ?? '').replace(/^@/, ''))
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 200, {
          bot: store.getBot(botId),
          oldName: resRename.oldName,
          mentionsInFiles: resRename.mentionsInFiles,
        })
      }
      if (sub === 'harness' && method === 'PUT') {
        const patch = await readJson<Partial<HarnessConfig>>(req)
        const config = normalizeHarness(host, patch)
        store.setHarness(botId, config)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 200, { harness: store.getHarness(botId) })
      }
      if (sub === 'profile' && method === 'PUT') {
        const { soul, taste } = await readJson<{ soul?: string; taste?: string }>(req)
        if (typeof soul === 'string') store.setBotFile(botId, 'SOUL.md', soul)
        if (typeof taste === 'string') store.setBotFile(botId, 'taste.md', taste)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 200, { bot: store.getBot(botId) })
      }
    }

    if (method === 'POST' && pathname === '/api/projects') {
      const { id, description = '' } = await readJson<{ id?: string; description?: string }>(req)
      const projId = (id ?? '').trim()
      if (!projId) throw new HttpError(400, 'Project id is required')
      if (store.listProjects().includes(projId)) throw new HttpError(409, `Project already exists: ${projId}`)
      store.createProject(projId, description)
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', ts: Date.now() })
      return sendJson(res, 201, { id: projId })
    }

    const projMatch = pathname.match(/^\/api\/projects\/([^/]+)(?:\/([^/]+))?$/)
    if (projMatch) {
      const projId = decodeURIComponent(projMatch[1])
      const sub = projMatch[2]
      if (!store.listProjects().includes(projId)) throw new HttpError(404, `Unknown project: ${projId}`)
      if (!sub && method === 'DELETE') {
        store.deleteProject(projId)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 200, { ok: true })
      }
      if (sub === 'files' && method === 'POST') {
        const { subdir, name, content = '' } = await readJson<{ subdir?: string; name?: string; content?: string }>(req)
        if (subdir !== 'memory' && subdir !== 'decisions') throw new HttpError(400, 'subdir must be memory or decisions')
        const rawName = (name ?? '').trim()
        if (!rawName) throw new HttpError(400, 'name is required')
        const base = rawName.endsWith('.md') ? rawName.slice(0, -3) : rawName
        const rel: `${'memory' | 'decisions'}/${string}.md` = `${subdir}/${base}.md`
        store.setProjectFile(projId, rel, content)
        lastMetaFingerprint = metaFingerprint()
        broadcast({ type: 'sync', ts: Date.now() })
        return sendJson(res, 201, { relPath: `projects/${projId}/${rel}` })
      }
    }

    if (method === 'PUT' && pathname === '/api/config') {
      const body = await readJson<Partial<YajiConfig>>(req)
      const current = store.getConfig()
      const next: Partial<YajiConfig> = {}
      if (body.memory_mode !== undefined) {
        if (!['confirm', 'notify', 'silent'].includes(body.memory_mode)) throw new HttpError(400, 'Invalid memory_mode')
        next.memory_mode = body.memory_mode
      }
      if (body.max_auto_turns !== undefined) {
        const n = Number(body.max_auto_turns)
        if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'max_auto_turns must be a non-negative integer')
        next.max_auto_turns = n
      }
      if (body.dream_interval_hours !== undefined) {
        const h = Number(body.dream_interval_hours)
        if (!Number.isFinite(h) || h < 0) throw new HttpError(400, 'dream_interval_hours must be >= 0')
        next.dream_interval_hours = h
      }
      if (body.router !== undefined) {
        next.router = normalizeRouter(host, current.router, body.router)
      }
      if (body.default_bot !== undefined) {
        store.setDefaultBot(String(body.default_bot).replace(/^@/, ''))
      }
      if (Object.keys(next).length) store.setConfig(next)
      lastMetaFingerprint = metaFingerprint()
      broadcast({ type: 'sync', ts: Date.now() })
      return sendJson(res, 200, { config: store.getConfig(), defaultBotId: store.getDefaultBotId() ?? null })
    }

    if (method === 'POST' && pathname === '/api/dream') {
      const { botId, force = true } = await readJson<{ botId?: string; force?: boolean }>(req)
      const resolved = botId ? store.resolveBot(botId) : undefined
      const job = runDream(runtime, { botId: resolved, force: !!force })
        .then(() => undefined)
        .catch(error => {
          broadcast({ type: 'dream_error', botId: resolved || null, error: error instanceof Error ? error.message : String(error) })
        })
        .finally(() => pendingJobs.delete(job))
      pendingJobs.add(job)
      return sendJson(res, 202, { ok: true })
    }

    throw new HttpError(404, `Not found: ${method} ${pathname}`)
  }

  const server = createServer((req, res) => {
    void route(req, res).catch(error => {
      if (res.headersSent) return res.end()
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { error: error.message, ...error.payload })
      }
      const message = error instanceof Error ? error.message : String(error)
      const status = /already in use|conflicts with|already exists|请先停止/i.test(message) ? 409
        : /Unknown |Invalid |required|not in this room|Missing |Cannot delete|Cannot edit|仅支持修改|已删除|reserved|Ambiguous|not initialized/i.test(message) ? 400
          : 500
      sendJson(res, status, { error: message })
    })
  })

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady)
    server.listen(port, bindHost, () => {
      server.off('error', rejectReady)
      resolveReady()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Failed to bind local server')
  const url = `http://${bindHost}:${address.port}`

  async function close() {
    probeController.abort()
    clearTimeout(syncTimer)
    clearInterval(pollInterval)
    clearInterval(heartbeat)
    watcher?.close()
    bus.interrupt()
    abortDreams(host)
    for (const res of clients) {
      try { res.end() } catch {}
    }
    clients.clear()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    await Promise.allSettled([...pendingJobs])
    for (const f of uploadedFiles) rmSync(f, { force: true })
    uploadedFiles.clear()
  }

  return { url, port: address.port, token, close }
}
