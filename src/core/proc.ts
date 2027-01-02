import { accessSync, constants, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import { Store } from './store.ts'
import type { HarnessConfig } from './types.ts'

export const localCLIs = ['codex', 'agy', 'pi'] as const

export const DEFAULT_BOT_NAME = 'muse'
export const DEFAULT_BOT_SOUL =
  '你是一位思维敏锐、能聊能干的通用搭档。随手聊想法时直奔本质，给真判断而不是端水，顺手点出盲区和替代路径；' +
  '在具体目录里干活时先看事实和代码，能动手验证就不空谈。说话坦诚凝练，不客套不兜圈子；单聊时独立扛事，群聊里有专才同行时只说有增量的话。'

export interface ResolveOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

function envValue(env: NodeJS.ProcessEnv, key: string) {
  const lower = key.toLowerCase()
  const actual = Object.keys(env).find(name => name.toLowerCase() === lower)
  return actual ? env[actual] : undefined
}

function pathEntries(env: NodeJS.ProcessEnv, win: boolean) {
  const raw = envValue(env, 'PATH') ?? ''
  const sep = win ? ';' : delimiter
  return raw.split(sep).map(dir => dir.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
}

function winExtensions(env: NodeJS.ProcessEnv) {
  const raw = envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD'
  const out: string[] = []
  for (const part of raw.split(';')) {
    const ext = part.trim()
    if (!ext) continue
    const dotted = ext.startsWith('.') ? ext : '.' + ext
    for (const variant of [dotted.toLowerCase(), dotted]) {
      if (!out.includes(variant)) out.push(variant)
    }
  }
  return out
}

function isRunnableFile(file: string, win: boolean) {
  try {
    if (!win) accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch { return false }
}

export function resolveExecutable(name: string, options: ResolveOptions = {}): string | undefined {
  if (!name) return undefined
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const win = platform === 'win32'
  const hasSep = /[\\/]/.test(name)
  const normalized = win && process.platform !== 'win32' ? name.replaceAll('\\', '/') : name
  const abs = isAbsolute(normalized) || (win && (/^[a-zA-Z]:[\\/]/.test(name) || name.startsWith('\\\\')))

  const candidatesFor = (base: string) => {
    if (!win) return [base]
    const exts = winExtensions(env)
    const withExts = exts.map(ext => base + ext)
    // On Windows, bare names without an explicit extension must resolve via PATHEXT so
    // extensionless POSIX shell shims (e.g. npm's `codex` next to `codex.cmd`) are not misdetected.
    return extname(normalized) ? [base, ...withExts] : withExts
  }

  if (hasSep) {
    const base = abs ? normalized : resolve(options.cwd ?? process.cwd(), normalized)
    return candidatesFor(base).find(file => isRunnableFile(file, win))
  }
  for (const dir of pathEntries(env, win)) {
    const found = candidatesFor(join(dir, normalized)).find(file => isRunnableFile(file, win))
    if (found) return found
  }
  return undefined
}

export function executable(name: string, options?: ResolveOptions) {
  return Boolean(resolveExecutable(name, options))
}

export function spawnTarget(command: string, args: string[], options: ResolveOptions = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return { command, args, shell: false as const }
  const resolved = resolveExecutable(command, options) ?? command
  // Node on Windows rejects spawning .cmd/.bat directly without a shell (CVE-2024-27980).
  return { command: resolved, args, shell: /\.(cmd|bat)$/i.test(resolved) }
}

export function availableBackend(config: HarnessConfig, cwd: string, options?: ResolveOptions) {
  if (config.adapter === 'scripted') return 'scripted'
  const name = config.adapter === 'acp' ? config.command : (config.command || config.adapter)
  return name && executable(name, { ...options, cwd }) ? name : undefined
}

export function ensureUser(store: Store) {
  mkdirSync(store.home, { recursive: true })
  try {
    writeFileSync(store.userPath, '# User\n- Background and tools:\n- Communication preferences:\n', { flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

export function defaultHarness(cli: string): HarnessConfig {
  const base = { model: '', permission: 'full' }
  return cli === 'agy'
    ? { ...base, adapter: 'acp', command: cli, extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'] }
    : { ...base, adapter: cli }
}

export function detectLocalCLIs(options?: ResolveOptions) {
  return {
    agy: executable('agy', options),
    codex: executable('codex', options),
    pi: executable('pi', options),
  }
}

export interface InitDefaultBotOptions {
  name?: string
  harness: HarnessConfig
  soul?: string
  taste?: string
}

export function initDefaultBot(store: Store, options: InitDefaultBotOptions) {
  const createdUser = ensureUser(store)
  const name = options.name?.trim() || DEFAULT_BOT_NAME
  const soul = options.soul ?? DEFAULT_BOT_SOUL
  const botId = store.createBot(name, options.harness, soul, options.taste ?? '', { setDefault: true })
  return { botId, name: store.getBotName(botId), createdUser }
}
