import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, globSync, mkdirSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync,
  rmSync, rmdirSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { parse, stringify } from 'smol-toml'
import type {
  Attachment, BotMeta, BotProfile, BotSessionRecord, ChatMessage, HarnessConfig,
  RosterConfig, SkillSummary, SpaceMeta, YajiConfig,
} from './types.ts'

export const NOT_INITIALIZED_MESSAGE =
  'Yaji is not initialized yet. Run "yaji init" to configure your default bot first.'

const defaults: YajiConfig = { memory_mode: 'notify', max_auto_turns: 50, dream_interval_hours: 24 }
const reservedBotNames = new Set(['human', 'all', 'you', 'user', 'system', 'router', 'status', 'none', 'default'])
const generatedBotIdPattern = /^b_[0-9a-f]{8}$/i
const mimeTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
}

function id(value: string) {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(value)) throw new Error(`Invalid id: ${value}`)
  return value
}

export function normalizeBotName(raw: string) {
  const value = raw.normalize('NFC').trim()
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(value)) {
    throw new Error(`Invalid bot name: ${raw} (use 1-32 letters, digits, "_" or "-"; cannot start with "_" or "-" or contain ".")`)
  }
  if (reservedBotNames.has(value.toLowerCase())) {
    throw new Error(`Bot name "${value}" is reserved`)
  }
  if (generatedBotIdPattern.test(value)) {
    throw new Error(`Bot name "${value}" conflicts with generated bot ID format`)
  }
  return value
}

export function physicalPath(cwd: string) {
  try { return realpathSync(cwd) } catch { return resolve(cwd) }
}

export function spaceId(cwd: string) {
  const path = physicalPath(cwd)
  const name = basename(path).replace(/[^\p{L}\p{N}_-]+/gu, '-') || 'root'
  return `${name}-${createHash('sha256').update(path).digest('hex').slice(0, 8)}`
}

export function readText(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

export function markdown(dir: string) {
  return Object.fromEntries((existsSync(dir) ? readdirSync(dir) : [])
    .filter(name => name.endsWith('.md')).sort().map(name => [name, readText(join(dir, name))]))
}

function toml<T>(path: string): T {
  return parse(readFileSync(path, 'utf8')) as T
}

function write(path: string, data: object | string | null) {
  if (data === null) return rmSync(path, { force: true })
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, typeof data === 'string' ? data : stringify(data))
  renameSync(temp, path)
}

function parseSkill(path: string, fallbackName: string): SkillSummary {
  const raw = readText(path)
  let name = fallbackName
  let description = ''
  let body = raw
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (fm) {
    body = raw.slice(fm[0].length)
    const lines = fm[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(name|description)\s*:\s*(.*)$/)
      if (!m) continue
      const key = m[1]
      let value = m[2].trim()
      if (/^[>|][+-]?$/.test(value)) {
        const block: string[] = []
        while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
          i++
          block.push(lines[i].trim())
        }
        value = block.filter(Boolean).join(' ')
      } else {
        if (!value || !/^(['"]).*\1$/.test(value)) {
          const cont: string[] = value ? [value] : []
          while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
            i++
            cont.push(lines[i].trim())
          }
          value = cont.join(' ')
        }
        value = value.replace(/^(['"])(.*)\1$/, '$2').trim()
      }
      if (key === 'name' && value) name = value
      if (key === 'description' && value) description = value
    }
  }
  if (!description) {
    const line = body.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? ''
    description = line.replace(/^#+\s*/, '').trim()
  }
  const chars = [...description.replace(/\s+/g, ' ').trim()]
  description = chars.length > 320 ? chars.slice(0, 319).join('') + '…' : chars.join('')
  return { name, description, path }
}

export function listSkills(dir: string): SkillSummary[] {
  if (!existsSync(dir)) return []
  const skills: SkillSummary[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isDirectory()) {
      const skillFile = join(full, 'SKILL.md')
      if (statSync(skillFile, { throwIfNoEntry: false })?.isFile()) {
        skills.push(parseSkill(skillFile, entry))
      }
    } else if (stat.isFile() && entry.endsWith('.md')) {
      skills.push(parseSkill(full, entry.slice(0, -3)))
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
}

function editMarkdown(dir: string, file: string, text: string | null) {
  const target = join(dir, ...file.split('/').map(id))
  if (text !== null) mkdirSync(dirname(target), { recursive: true })
  write(target, text)
}

// Only serialize short file updates across CLI processes. Never hold a lock over a turn.
export function update<T>(path: string, action: () => T): T {
  const lock = path + '.lock'
  const deadline = Date.now() + 5000
  while (true) {
    try { mkdirSync(lock); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const stat = statSync(lock, { throwIfNoEntry: false })
      if (stat && Date.now() - stat.mtimeMs > 15_000) {
        try { rmdirSync(lock) } catch {}
        continue
      }
      if (Date.now() >= deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  try { return action() } finally { try { rmdirSync(lock) } catch {} }
}

// Scan from the tail so appending, recent history and handoffs only read the needed pages.
function* reverseLog(path: string): Generator<ChatMessage> {
  const fd = openSync(path, 'r')
  try {
    let offset = fstatSync(fd).size
    let rest: Buffer = Buffer.alloc(0)
    while (offset) {
      const page = Buffer.alloc(Math.min(offset, 64 * 1024))
      offset -= page.length
      readSync(fd, page, 0, page.length, offset)
      const data = Buffer.concat([page, rest])
      let end = data.length
      for (let i = page.length - 1; i >= 0; i--) {
        if (data[i] !== 10) continue
        if (end > i + 1) yield JSON.parse(data.toString('utf8', i + 1, end))
        end = i
      }
      rest = data.subarray(0, end)
    }
    if (rest.length) yield JSON.parse(rest.toString('utf8'))
  } finally { closeSync(fd) }
}

export interface HistoryOptions {
  from?: number; to?: number; limit?: number; query?: string
  after?: string; filter?: (message: ChatMessage) => boolean
}
type Dreams = { bots: Record<string, { last_dream_at: string; last_summary?: string; last_changed?: number }> }
interface Sessions {
  bots: Record<string, BotSessionRecord>
  // Silent participants have no authored message to identify them after reset.
  reset?: string[]
  fresh?: Record<string, number>
}

function writeSessions(path: string, { bots, reset, fresh }: Sessions) {
  write(path, {
    reset: reset?.length ? reset : undefined,
    fresh: fresh && Object.keys(fresh).length ? fresh : undefined,
    bots,
  })
}

export class Store {
  readonly home: string

  constructor(
    home = process.env.YAJI_HOME || join(homedir(), process.env.YAJI_CHANNEL === 'dev' ? '.yaji-dev' : '.yaji'),
    { initialize = true } = {},
  ) {
    this.home = resolve(home)
    if (!initialize) return
    for (const dir of ['bots', 'projects', 'spaces', 'plugins']) {
      mkdirSync(join(this.home, dir), { recursive: true })
    }
    if (!existsSync(this.configPath)) this.setConfig(defaults)
  }

  get configPath() { return join(this.home, 'config.toml') }
  get userPath() { return join(this.home, 'USER.md') }
  getConfig(): YajiConfig {
    if (!existsSync(this.configPath)) return { ...defaults }
    const config = { ...defaults, ...toml<YajiConfig>(this.configPath) }
    if (!Number.isSafeInteger(config.max_auto_turns) || config.max_auto_turns < 0) {
      throw new Error('max_auto_turns must be a non-negative integer')
    }
    if (!['confirm', 'notify', 'silent'].includes(config.memory_mode)) throw new Error('Invalid memory_mode')
    const timeout = config.router?.timeout_ms
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0)) {
      throw new Error('router.timeout_ms must be a positive integer')
    }
    return config
  }
  setConfig(config: Partial<YajiConfig> | null) {
    write(this.configPath, config === null ? null : { ...this.getConfig(), ...config })
  }
  getUser() { return readText(this.userPath) }
  setUser(text: string | null) { write(this.userPath, text) }

  get botsLockPath() { return join(this.home, 'bots') }

  botDir(bot: string) {
    if (bot === 'human') throw new Error('The id human is reserved')
    return join(this.home, 'bots', id(bot))
  }
  botMetaPath(bot: string) { return join(this.botDir(bot), 'bot.toml') }
  spaceDir(space: string) { return join(this.home, 'spaces', id(space)) }
  projectDir(project: string) { return join(this.home, 'projects', id(project)) }
  rosterPath(space: string) { return join(this.spaceDir(space), 'roster.toml') }
  hasRosterFile(space: string) { return existsSync(this.rosterPath(space)) }

  hasBot(bot: string) {
    if (!bot || bot === 'human' || bot === 'system') return false
    try { return existsSync(join(this.botDir(bot), 'harness.toml')) } catch { return false }
  }

  getBotMeta(bot: string): BotMeta {
    const path = this.botMetaPath(bot)
    if (existsSync(path)) {
      const raw = toml<Partial<BotMeta>>(path)
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.normalize('NFC').trim() : bot
      return { name, created_at: typeof raw.created_at === 'string' ? raw.created_at : '' }
    }
    return { name: bot, created_at: '' }
  }

  getBotName(bot: string): string {
    if (bot === 'human' || bot === 'system') return bot
    if (this.hasBot(bot)) return this.getBotMeta(bot).name
    return bot
  }

  activeNameSet(): Set<string> {
    return new Set(this.listBots().map(botId => this.getBotName(botId).normalize('NFC').toLowerCase()))
  }

  displayBot(bot: string, snapshotName?: string, activeNames?: Set<string>): string {
    if (bot === 'human' || bot === 'system') return bot
    if (this.hasBot(bot)) return this.getBotName(bot)
    if (snapshotName) {
      const active = activeNames ?? this.activeNameSet()
      return active.has(snapshotName.normalize('NFC').toLowerCase()) ? `${snapshotName} (former)` : snapshotName
    }
    return bot
  }

  displaySender(msg: ChatMessage, activeNames?: Set<string>): string {
    return this.displayBot(msg.from, msg.from_name, activeNames)
  }

  displayRecipients(msg: ChatMessage, activeNames?: Set<string>): string[] {
    return msg.to.map((target, i) => this.displayBot(target, msg.to_names?.[i], activeNames))
  }

  duplicateBotNames(): { name: string; ids: string[] }[] {
    const groups = new Map<string, { name: string; ids: string[] }>()
    for (const botId of this.listBots()) {
      const name = this.getBotName(botId)
      const key = name.normalize('NFC').toLowerCase()
      const entry = groups.get(key)
      if (entry) entry.ids.push(botId)
      else groups.set(key, { name, ids: [botId] })
    }
    return [...groups.values()].filter(g => g.ids.length > 1)
  }

  resolveBot(ref: string): string {
    const clean = ref.normalize('NFC').trim()
    if (!clean) throw new Error('Missing bot id')
    const bots = this.listBots()
    if (bots.includes(clean)) return clean
    const lower = clean.toLowerCase()
    const matches = bots.filter(botId => this.getBotName(botId).normalize('NFC').toLowerCase() === lower)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new Error(`Ambiguous bot name "${clean}" (matched ${matches.join(', ')}). Use the bot id to rename or remove one.`)
    }
    throw new Error(`Unknown bot: ${clean}`)
  }

  private assertUniqueBotName(name: string, selfId?: string) {
    const lower = name.normalize('NFC').toLowerCase()
    for (const other of this.listBots()) {
      if (other === selfId) continue
      if (other.toLowerCase() === lower) {
        throw new Error(`Bot name "${name}" conflicts with existing bot id "${other}"`)
      }
      if (this.getBotName(other).normalize('NFC').toLowerCase() === lower) {
        throw new Error(`Bot name "${name}" is already in use`)
      }
    }
  }

  getDefaultBotId(): string | undefined {
    const bots = this.listBots()
    if (!bots.length) return undefined
    const configured = this.getConfig().default_bot
    if (configured && bots.includes(configured)) return configured
    return bots.find(botId => botId === 'muse' || this.getBotName(botId).normalize('NFC').toLowerCase() === 'muse') ?? bots[0]
  }

  isInitialized(): boolean {
    return Boolean(this.getDefaultBotId())
  }

  setDefaultBot(ref: string): string {
    mkdirSync(join(this.home, 'bots'), { recursive: true })
    return update(this.botsLockPath, () => {
      const botId = this.resolveBot(ref)
      this.setConfig({ default_bot: botId })
      return botId
    })
  }

  renameBot(ref: string, newName: string) {
    mkdirSync(join(this.home, 'bots'), { recursive: true })
    return update(this.botsLockPath, () => {
      const botId = this.resolveBot(ref)
      const cleanName = normalizeBotName(newName)
      const metaPath = this.botMetaPath(botId)
      const existing = existsSync(metaPath) ? toml<Record<string, unknown>>(metaPath) : {}
      const oldName = typeof existing.name === 'string' && existing.name.trim()
        ? existing.name.normalize('NFC').trim()
        : botId
      if (oldName === cleanName) {
        return { id: botId, oldName, name: cleanName, mentionsInFiles: [] as string[] }
      }
      this.assertUniqueBotName(cleanName, botId)
      const next = {
        created_at: typeof existing.created_at === 'string' && existing.created_at ? existing.created_at : new Date().toISOString(),
        ...existing,
        name: cleanName,
      }
      write(metaPath, next)
      const dir = this.botDir(botId)
      const mentionsInFiles = (['SOUL.md', 'taste.md'] as const).filter(file => readText(join(dir, file)).includes(oldName))
      return { id: botId, oldName, name: cleanName, mentionsInFiles }
    })
  }

  deleteBot(ref: string) {
    mkdirSync(join(this.home, 'bots'), { recursive: true })
    return update(this.botsLockPath, () => {
      const bot = this.resolveBot(ref)
      const defaultId = this.getDefaultBotId()
      if (bot === defaultId) {
        const name = this.getBotName(bot)
        if (this.listBots().length <= 1) {
          throw new Error(`Cannot delete the only bot "${name}". Rename it or update its harness instead.`)
        }
        throw new Error(`Cannot delete the default bot "${name}". Set another default bot first (e.g. yaji bot default <other>).`)
      }
      const dir = this.botDir(bot)
      for (const space of this.listSpaces()) {
        if (this.getRoster(space).includes(bot)) this.removeFromRoster(space, bot)
        const path = join(this.spaceDir(space), 'sessions.toml')
        update(path, () => {
          const { bots, reset, fresh } = this.getSessions(space)
          if (!Object.hasOwn(bots, bot) && !reset?.includes(bot) && !fresh?.[bot]) return
          // Peers need their last-seen participants and participant_names to detect the departure on resume.
          delete bots[bot]
          delete fresh?.[bot]
          writeSessions(path, { bots, reset: reset?.filter(entry => entry !== bot), fresh })
        })
      }
      if (existsSync(this.dreamsPath)) update(this.dreamsPath, () => {
        const dreams = this.getDreams()
        if (Object.hasOwn(dreams.bots, bot)) {
          delete dreams.bots[bot]
          write(this.dreamsPath, dreams)
        }
      })
      rmSync(dir, { recursive: true })
      return bot
    })
  }

  deleteProject(project: string) {
    const dir = this.projectDir(project)
    if (!this.listProjects().includes(project)) throw new Error(`Unknown project: ${project}`)
    for (const space of this.listSpaces()) {
      if (this.getSpace(space).project === project) this.linkProject(space)
    }
    rmSync(dir, { recursive: true })
  }

  deleteSpace(space: string) {
    const dir = this.spaceDir(space)
    if (!this.listSpaces().includes(space)) throw new Error(`Unknown space: ${space}`)
    rmSync(dir, { recursive: true })
  }

  createBot(
    name: string,
    harness: HarnessConfig,
    soul = '',
    taste = '',
    options: { id?: string; setDefault?: boolean } = {},
  ): string {
    mkdirSync(join(this.home, 'bots'), { recursive: true })
    return update(this.botsLockPath, () => {
      const cleanName = normalizeBotName(name)
      const existingNames = this.activeNameSet()
      let botId: string
      if (options.id !== undefined) {
        botId = id(options.id)
        if (existsSync(this.botDir(botId))) throw new Error(`Bot already exists: ${botId}`)
      } else {
        do {
          botId = `b_${randomBytes(4).toString('hex')}`
        } while (existsSync(join(this.home, 'bots', botId)) || existingNames.has(botId))
      }
      this.assertUniqueBotName(cleanName, botId)
      const dir = this.botDir(botId)
      mkdirSync(dir)
      mkdirSync(join(dir, 'skills'))
      write(join(dir, 'SOUL.md'), soul)
      write(join(dir, 'taste.md'), taste)
      write(join(dir, 'bot.toml'), { name: cleanName, created_at: new Date().toISOString() })
      // Write harness.toml last so listBots() never observes a partially written bot.
      this.setHarness(botId, harness)
      const currentDefault = this.getConfig().default_bot
      if (options.setDefault || !currentDefault || !this.hasBot(currentDefault)) {
        this.setConfig({ default_bot: botId })
      }
      return botId
    })
  }

  listBots() { return globSync('*/harness.toml', { cwd: join(this.home, 'bots') }).map(dirname).sort() }
  listSpaces() { return globSync('*/space.toml', { cwd: join(this.home, 'spaces') }).map(dirname).sort() }
  listProjects() { return globSync('*/project.md', { cwd: join(this.home, 'projects') }).map(dirname).sort() }

  get dreamsPath() { return join(this.home, 'runtime', 'dreams.toml') }
  getDreams(): Dreams {
    return existsSync(this.dreamsPath) ? toml<Dreams>(this.dreamsPath) : { bots: {} }
  }
  recordDream(bot: string, at: string, summary: string, changed: number) {
    mkdirSync(join(this.home, 'runtime'), { recursive: true })
    update(this.dreamsPath, () => {
      const { bots } = this.getDreams()
      const record = { last_dream_at: at, last_summary: summary, last_changed: changed }
      write(this.dreamsPath, { bots: { ...bots, [bot]: record } })
    })
  }

  listBotSkills(bot: string): SkillSummary[] {
    return listSkills(join(this.botDir(bot), 'skills'))
  }

  getBot(bot: string): BotProfile {
    const dir = this.botDir(bot)
    const meta = this.getBotMeta(bot)
    return {
      id: bot,
      name: meta.name,
      ...(meta.created_at ? { created_at: meta.created_at } : {}),
      harness: this.getHarness(bot),
      soul: readText(join(dir, 'SOUL.md')),
      taste: readText(join(dir, 'taste.md')),
      skills: listSkills(join(dir, 'skills')),
    }
  }

  getHarness(bot: string) { return toml<HarnessConfig>(join(this.botDir(bot), 'harness.toml')) }
  setHarness(bot: string, config: HarnessConfig) { write(join(this.botDir(bot), 'harness.toml'), config) }

  setBotFile(bot: string, file: 'SOUL.md' | 'taste.md' | `skills/${string}.md`, text: string | null) {
    editMarkdown(this.botDir(bot), file, text)
  }

  createProject(project: string, description = '') {
    const dir = this.projectDir(project)
    mkdirSync(dir)
    for (const sub of ['memory', 'decisions']) mkdirSync(join(dir, sub))
    write(join(dir, 'project.md'), description)
  }

  getProject(project: string) {
    const dir = this.projectDir(project)
    return {
      description: readText(join(dir, 'project.md')),
      decisions: markdown(join(dir, 'decisions')), memory: markdown(join(dir, 'memory')),
    }
  }

  projectFiles(project: string) {
    const cwd = this.projectDir(project)
    return globSync(['project.md', 'memory/*.md', 'decisions/*.md'], { cwd }).sort()
  }

  setProjectFile(project: string, file: 'project.md' | `${'memory' | 'decisions'}/${string}.md`, text: string | null) {
    editMarkdown(this.projectDir(project), file, text)
  }

  linkProject(space: string, project?: string) {
    if (project && !existsSync(this.projectDir(project))) throw new Error(`Unknown project: ${project}`)
    write(join(this.spaceDir(space), 'space.toml'), { ...this.getSpace(space), project })
  }

  setSpaceHidden(space: string, hidden: boolean) {
    if (!this.listSpaces().includes(space)) throw new Error(`Unknown space: ${space}`)
    const next: SpaceMeta = { ...this.getSpace(space) }
    if (hidden) next.hidden = true
    else delete next.hidden
    write(join(this.spaceDir(space), 'space.toml'), next)
  }

  ensureSpace(cwd: string) {
    const path = physicalPath(cwd)
    const space = spaceId(path)
    const dir = this.spaceDir(space)
    mkdirSync(join(dir, 'media'), { recursive: true })
    const meta = join(dir, 'space.toml')
    if (!existsSync(meta)) update(meta, () => {
      if (existsSync(meta)) return
      write(join(dir, 'sessions.toml'), { bots: {} })
      appendFileSync(join(dir, 'chat.jsonl'), '')
      write(meta, { cwd: path, created_at: new Date().toISOString() })
    })
    return space
  }

  openSpace(cwd: string): { spaceId: string; seeded?: string } {
    const defaultBot = this.getDefaultBotId()
    if (!defaultBot) throw new Error(NOT_INITIALIZED_MESSAGE)
    const sid = this.ensureSpace(cwd)
    if (this.getSpace(sid).hidden) this.setSpaceHidden(sid, false)
    if (this.hasRosterFile(sid)) return { spaceId: sid }
    return update(this.rosterPath(sid), () => {
      if (this.hasRosterFile(sid)) return { spaceId: sid }
      this.setRoster(sid, [defaultBot])
      return { spaceId: sid, seeded: defaultBot }
    })
  }

  openLounge(): { spaceId: string; seeded?: string } {
    const defaultBot = this.getDefaultBotId()
    if (!defaultBot) throw new Error(NOT_INITIALIZED_MESSAGE)
    const cwd = join(this.home, 'lounge')
    mkdirSync(cwd, { recursive: true })
    return this.openSpace(cwd)
  }

  getSpace(space: string) { return toml<SpaceMeta>(join(this.spaceDir(space), 'space.toml')) }
  getRoster(space: string) {
    const path = this.rosterPath(space)
    return existsSync(path) ? toml<RosterConfig>(path).bots : []
  }
  setRoster(space: string, bots: string[]) {
    for (const bot of bots) this.getHarness(bot)
    write(this.rosterPath(space), { bots: [...new Set(bots)] })
  }

  addToRoster(space: string, bot: string) {
    this.setRoster(space, [...this.getRoster(space), bot])
  }

  removeFromRoster(space: string, bot: string) {
    this.setRoster(space, this.getRoster(space).filter(id => id !== bot))
  }

  getSessions(space: string) { return toml<Sessions>(join(this.spaceDir(space), 'sessions.toml')) }

  getSession(space: string, bot: string): BotSessionRecord | undefined {
    const { bots } = this.getSessions(space)
    return Object.hasOwn(bots, bot) ? bots[bot] : undefined
  }

  setSession(space: string, bot: string, record: BotSessionRecord) {
    const path = join(this.spaceDir(space), 'sessions.toml')
    update(path, () => {
      const { bots, reset, fresh } = this.getSessions(space)
      if (fresh?.[bot] && record.last_seq <= fresh[bot]) return
      delete fresh?.[bot]
      writeSessions(path, { bots: { ...bots, [bot]: record }, reset: reset?.filter(name => name !== bot), fresh })
    })
  }

  resetSession(space: string, bot?: string, { fresh = false } = {}) {
    if (bot !== undefined) this.botDir(bot)
    const path = join(this.spaceDir(space), 'sessions.toml')
    update(path, () => {
      const { bots, reset, fresh: anchors = Object.create(null) } = this.getSessions(space)
      if (bot !== undefined && !this.listBots().includes(bot) && !Object.hasOwn(bots, bot) && !Object.hasOwn(anchors, bot)) {
        throw new Error(`Unknown bot: ${bot}`)
      }
      const pending = new Set(reset)
      const anchor = fresh ? this.nextSeq(space) - 1 : 0
      const targets = bot ? [bot] : new Set([...Object.keys(bots), ...(fresh ? this.getRoster(space) : Object.keys(anchors))])
      for (const name of targets) {
        if (fresh) pending.delete(name)
        else if (Object.hasOwn(bots, name) || Object.hasOwn(anchors, name)) pending.add(name)
        delete bots[name]
        if (anchor > 0) anchors[name] = anchor
        else delete anchors[name]
      }
      writeSessions(path, { bots, reset: [...pending], fresh: anchors })
    })
  }

  private stageAttachment(space: string, source: string, caption?: string) {
    if (!existsSync(source)) throw new Error(`Attachment not found: ${source}`)
    const dir = this.spaceDir(space)
    const ext = extname(source)
    const temp = join(dir, 'media', randomUUID())
    copyFileSync(source, temp)
    const fd = openSync(temp, 'r')
    const hash = createHash('sha256')
    try {
      const buf = Buffer.alloc(64 * 1024)
      let n
      while ((n = readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n))
    } finally { closeSync(fd) }
    const digest = hash.digest('hex').slice(0, 8)
    const size = statSync(temp).size
    return {
      temp,
      commit(seq: number): Attachment {
        const path = `media/${String(seq).padStart(4, '0')}-${digest}${ext}`
        renameSync(temp, join(dir, path))
        return { path, mime: mimeTypes[ext.toLowerCase()] ?? 'application/octet-stream', size, name: basename(source), caption }
      },
    }
  }

  ingestAttachment(space: string, seq: number, source: string, caption?: string) {
    return this.stageAttachment(space, source, caption).commit(seq)
  }

  chatPath(space: string) { return join(this.spaceDir(space), 'chat.jsonl') }
  nextSeq(space: string) { return (this.readHistory(space, { limit: 1 })[0]?.seq ?? 0) + 1 }

  hasBotHistory(space: string, bot: string, before: number) {
    for (const msg of reverseLog(this.chatPath(space))) {
      if (msg.seq < before && (msg.from === bot || msg.to.includes(bot))) return true
    }
    return false
  }

  appendMessage(space: string, input: Omit<ChatMessage, 'seq' | 'ts'>, sources: string[] = []) {
    const path = this.chatPath(space)
    const staged: ReturnType<Store['stageAttachment']>[] = []
    try {
      for (const file of sources) staged.push(this.stageAttachment(space, file))
      return update(path, () => {
        const seq = this.nextSeq(space)
        const fromName = input.from !== 'human' && input.from !== 'system'
          ? (input.from_name ?? this.getBotName(input.from))
          : undefined
        const toNames = input.to.length
          ? (input.to_names ?? input.to.map(target => target === 'human' || target === 'system' ? target : this.getBotName(target)))
          : undefined
        const message: ChatMessage = {
          seq,
          ts: new Date().toISOString(),
          from: input.from,
          ...(fromName ? { from_name: fromName } : {}),
          to: input.to,
          ...(toNames ? { to_names: toNames } : {}),
          text: input.text,
          ...(input.attachments ? { attachments: input.attachments } : {}),
        }
        if (staged.length) message.attachments = staged.map(file => file.commit(seq))
        appendFileSync(path, JSON.stringify(message) + '\n')
        return message
      })
    } finally {
      for (const file of staged) rmSync(file.temp, { force: true })
    }
  }

  updateMessage(space: string, seq: number, patch: { text: string; to: string[] }): ChatMessage {
    const path = this.chatPath(space)
    return update(path, () => {
      const raw = readText(path)
      const lines = raw ? raw.split('\n').filter(Boolean) : []
      let updated: ChatMessage | undefined
      const nextLines = lines.map(line => {
        const msg = JSON.parse(line) as ChatMessage
        if (msg.seq !== seq) return line
        if (msg.deleted) throw new Error(`Cannot edit deleted message #${seq}`)
        const toNames = patch.to.length
          ? patch.to.map(target => target === 'human' || target === 'system' ? target : this.getBotName(target))
          : undefined
        updated = {
          ...msg,
          text: patch.text,
          to: patch.to,
          ...(toNames ? { to_names: toNames } : {}),
          edited_at: new Date().toISOString(),
        }
        if (!toNames) delete updated.to_names
        return JSON.stringify(updated)
      })
      if (!updated) throw new Error(`Unknown message: #${seq}`)
      write(path, nextLines.join('\n') + '\n')
      return updated
    })
  }

  deleteMessage(space: string, seq: number): ChatMessage {
    const path = this.chatPath(space)
    const mediaDir = resolve(this.spaceDir(space), 'media')
    return update(path, () => {
      const raw = readText(path)
      const lines = raw ? raw.split('\n').filter(Boolean) : []
      let deleted: ChatMessage | undefined
      let attachmentsToRemove: Attachment[] = []
      const nextLines = lines.map(line => {
        const msg = JSON.parse(line) as ChatMessage
        if (msg.seq !== seq) return line
        if (msg.deleted) {
          deleted = msg
          return line
        }
        attachmentsToRemove = msg.attachments ?? []
        deleted = {
          seq: msg.seq,
          ts: msg.ts,
          from: msg.from,
          ...(msg.from_name ? { from_name: msg.from_name } : {}),
          to: msg.to,
          ...(msg.to_names ? { to_names: msg.to_names } : {}),
          text: '已删除',
          deleted: true,
          deleted_at: new Date().toISOString(),
        }
        return JSON.stringify(deleted)
      })
      if (!deleted) throw new Error(`Unknown message: #${seq}`)
      write(path, nextLines.join('\n') + '\n')
      for (const att of attachmentsToRemove) {
        const target = resolve(this.spaceDir(space), att.path)
        if (target.startsWith(mediaDir + sep)) rmSync(target, { force: true })
      }
      return deleted
    })
  }

  readHistory(space: string, { from = 1, to = Infinity, limit = Infinity, query, after, filter }: HistoryOptions = {}) {
    const matches: ChatMessage[] = []
    const keyword = query?.toLowerCase()
    for (const message of reverseLog(this.chatPath(space))) {
      if (message.seq < from || limit <= 0 || (after && message.ts <= after)) break
      if (filter && !filter(message)) continue
      if (message.seq > to) continue
      if (keyword && (message.deleted || !message.text.toLowerCase().includes(keyword))) continue
      matches.push(message)
      if (matches.length >= limit) break
    }
    return matches.reverse()
  }
}
