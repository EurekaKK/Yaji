import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { parse as parseToml } from 'smol-toml'
import { resolveExecutable, spawnTarget, type ResolveOptions } from './proc.ts'
import type { HarnessConfig } from './types.ts'

export interface CliOption {
  value: string
  label: string
  description?: string
}

export interface CliModelOption {
  value: string
  label: string
  provider?: string
  efforts?: string[]
  defaultEffort?: string
}

export interface CliCapabilities {
  id: 'agy' | 'codex' | 'pi' | 'acp'
  name: string
  command: string
  adapter: 'acp' | 'codex' | 'pi'
  baseArgs: string[]
  installed: boolean
  resolvedPath?: string
  probed: boolean
  probeError?: string
  defaultModel?: string
  defaultModelLabel?: string
  defaultEffort?: string
  defaultPermission: string
  models: CliModelOption[]
  efforts: CliOption[]
  permissions: CliOption[]
  supportsCustomCommand?: boolean
}

const EFFORT_LABELS: Record<string, string> = {
  off: '关闭 (Off)',
  none: '关闭 (None)',
  minimal: '极低 (Minimal)',
  low: '低 (Low)',
  medium: '中 (Medium)',
  high: '高 (High)',
  xhigh: '极高 (XHigh)',
  max: '最高 (Max)',
}

const AGY_MODE_LABELS: Record<string, { label: string; description: string }> = {
  auto: { label: '自动模式 (Auto)', description: '自动批准文件编辑与安全命令，不可逆操作前确认' },
  'accept-edits': { label: '自动同意编辑 (Accept edits)', description: '工作区内文件修改无需逐次确认' },
  plan: { label: '规划模式 (Plan)', description: '只规划与分析方案，不直接改文件' },
  default: { label: '默认权限 (Default)', description: '按 CLI 默认策略执行，需要审批的操作将被拒绝' },
}

const CODEX_PERMISSIONS: CliOption[] = [
  { value: 'full', label: '完全访问（推荐）', description: '跳过审批与沙箱，适合完整读写与命令执行' },
  { value: 'workspace-write', label: '工作区可写', description: '沙箱限制仅允许修改当前工作目录内文件' },
  { value: 'read-only', label: '只读模式', description: '沙箱只读，禁止修改文件或执行写入操作' },
  { value: 'default', label: 'CLI 默认', description: '遵循本机 codex config.toml 默认权限设置' },
]

const PI_PERMISSIONS: CliOption[] = [
  { value: 'full', label: '完全访问（Pi 默认）', description: 'Pi 非交互模式直接执行工具，无交互审批弹窗' },
]

const AGY_DEFAULT_PERMISSIONS: CliOption[] = [
  { value: 'full', label: '完全访问（推荐）', description: '自动跳过所有权限确认' },
  { value: 'auto', ...AGY_MODE_LABELS.auto },
  { value: 'accept-edits', ...AGY_MODE_LABELS['accept-edits'] },
  { value: 'plan', ...AGY_MODE_LABELS.plan },
  { value: 'default', ...AGY_MODE_LABELS.default },
]

const PI_EFFORTS: CliOption[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(value => ({
  value,
  label: EFFORT_LABELS[value] ?? value,
}))

const CODEX_DEFAULT_EFFORTS: CliOption[] = ['low', 'medium', 'high', 'xhigh', 'max'].map(value => ({
  value,
  label: EFFORT_LABELS[value] ?? value,
}))

const AGY_DEFAULT_EFFORTS: CliOption[] = ['low', 'medium', 'high', 'xhigh'].map(value => ({
  value,
  label: EFFORT_LABELS[value] ?? value,
}))

export function effortLabel(value: string, fallbackName?: string) {
  if (EFFORT_LABELS[value]) return EFFORT_LABELS[value]
  return fallbackName ? `${fallbackName} (${value})` : value
}

export function normalizeCliBaseName(command: string) {
  return basename(command.replaceAll('\\', '/')).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

export function identifyCliPreset(harness: Partial<HarnessConfig>): 'agy' | 'codex' | 'pi' | 'acp' | 'scripted' {
  if (harness.adapter === 'codex') return 'codex'
  if (harness.adapter === 'pi') return 'pi'
  if (harness.adapter === 'agy') return 'agy'
  if (harness.adapter === 'scripted') return 'scripted'
  if (harness.adapter === 'acp') {
    const cmd = harness.command ? normalizeCliBaseName(harness.command) : ''
    if (cmd === 'agy') return 'agy'
    return 'acp'
  }
  return 'acp'
}

export function stripManagedArgs(preset: string, extraArgs?: string[]): string[] {
  if (!extraArgs?.length) return []
  if (preset !== 'agy') return [...extraArgs]
  const out: string[] = []
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i]
    if (i === 0 && arg === 'acp') continue
    if (arg === '--stdio' || arg === '--dangerously-skip-permissions') continue
    out.push(arg)
  }
  return out
}

function readJsonSafe<T>(path: string): T | undefined {
  try {
    if (!existsSync(path)) return undefined
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch { return undefined }
}

function readCodexDefaults(env: NodeJS.ProcessEnv = process.env): { model?: string; effort?: string } {
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex')
  const cfgPath = join(codexHome, 'config.toml')
  try {
    if (!existsSync(cfgPath)) return {}
    const parsed = parseToml(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
    return {
      model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : undefined,
      effort: typeof parsed.model_reasoning_effort === 'string' && parsed.model_reasoning_effort.trim()
        ? parsed.model_reasoning_effort.trim()
        : undefined,
    }
  } catch { return {} }
}

function readCodexModelsCache(env: NodeJS.ProcessEnv = process.env): CliModelOption[] {
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex')
  const raw = readJsonSafe<{
    models?: {
      slug?: string
      display_name?: string
      visibility?: string
      default_reasoning_level?: string
      supported_reasoning_levels?: (string | { effort?: string })[]
    }[]
  }>(join(codexHome, 'models_cache.json'))
  if (!Array.isArray(raw?.models)) return []
  return raw.models
    .filter(m => m?.slug && m.visibility === 'list')
    .map(m => ({
      value: m.slug!,
      label: m.display_name || m.slug!,
      efforts: (m.supported_reasoning_levels ?? [])
        .map(item => (typeof item === 'string' ? item : item?.effort || ''))
        .filter(Boolean),
      defaultEffort: m.default_reasoning_level || undefined,
    }))
}

interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  currentValue?: unknown
  options?: { value: string; name?: string; description?: string }[]
}

interface AcpSessionInfo {
  models?: {
    currentModelId?: string
    availableModels?: { modelId: string; name?: string }[]
  }
  configOptions?: AcpConfigOption[]
}

function killChild(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null || child.killed) return
  try { child.kill('SIGTERM') } catch {}
  setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }, 600).unref()
}

async function probeAcpProtocol(
  command: string,
  args: string[],
  cwd: string,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<AcpSessionInfo> {
  const { signal, env = process.env, timeoutMs = 8000 } = options
  if (signal?.aborted) throw new Error('Aborted')
  const target = spawnTarget(command, args, { cwd, env })
  const child = spawn(target.command, target.args, { cwd, env, shell: target.shell, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1024) })

  return await new Promise<AcpSessionInfo>((resolvePromise, reject) => {
    let settled = false
    const done = (err?: Error, value?: AcpSessionInfo) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      lines.close()
      killChild(child)
      if (err) reject(err)
      else resolvePromise(value!)
    }
    const onAbort = () => done(new Error('Aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => done(new Error(`${command} ACP probe timed out`)), timeoutMs)
    timer.unref()

    child.once('error', err => done(err))
    child.once('exit', (code, sig) => {
      if (!settled) done(new Error(`${command} ACP exited (${sig ?? code}) ${stderr.trim()}`.trim()))
    })
    child.stdin.on('error', () => {})

    lines.on('line', line => {
      if (settled || !line.trim()) return
      let frame: { id?: number; result?: AcpSessionInfo; error?: { message?: string } }
      try { frame = JSON.parse(line) } catch { return }
      if (frame.id === 1) {
        if (frame.error) return done(new Error(frame.error.message || 'ACP initialize failed'))
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: { cwd, mcpServers: [] },
        }) + '\n')
      } else if (frame.id === 2) {
        if (frame.error) return done(new Error(frame.error.message || 'ACP session/new failed'))
        done(undefined, frame.result ?? {})
      }
    })

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'yaji', version: '0.4.0' } },
    }) + '\n')
  })
}

function parseAcpInfo(
  base: CliCapabilities,
  info: AcpSessionInfo,
  isAgy: boolean,
): CliCapabilities {
  const options = info.configOptions ?? []
  const modelOpt = options.find(o => o.category === 'model' || o.id === 'model')
  const effortOpt = options.find(o => o.category === 'thought_level' || o.id === 'thought_level')
  const modeOpt = options.find(o => o.category === 'mode' || o.id === 'mode')

  const efforts: CliOption[] = effortOpt?.options?.length
    ? effortOpt.options.map(o => ({ value: o.value, label: effortLabel(o.value, o.name) }))
    : (isAgy ? AGY_DEFAULT_EFFORTS : [])

  const effortValues = efforts.map(e => e.value)
  const availIds = new Set((info.models?.availableModels ?? []).map(m => m.modelId))
  const defaultEffort = typeof effortOpt?.currentValue === 'string' ? effortOpt.currentValue : undefined

  let models: CliModelOption[] = []
  if (modelOpt?.options?.length) {
    models = modelOpt.options.map(o => {
      let modelEfforts: string[] | undefined
      if (availIds.size && effortValues.length) {
        const matched = effortValues.filter(ev => availIds.has(`${o.value}-${ev}`))
        if (matched.length) modelEfforts = matched
        else if (availIds.has(o.value)) modelEfforts = []
      }
      return {
        value: o.value,
        label: o.name || o.value,
        ...(modelEfforts !== undefined ? { efforts: modelEfforts } : (effortValues.length ? { efforts: effortValues } : {})),
        ...(defaultEffort && (!modelEfforts || modelEfforts.includes(defaultEffort)) ? { defaultEffort } : {}),
      }
    })
  } else if (info.models?.availableModels?.length) {
    models = info.models.availableModels.map(m => ({
      value: m.modelId,
      label: m.name || m.modelId,
      ...(effortValues.length ? { efforts: effortValues } : {}),
    }))
  }

  const defaultModel = typeof modelOpt?.currentValue === 'string'
    ? modelOpt.currentValue
    : info.models?.currentModelId
  const defaultModelLabel = models.find(m => m.value === defaultModel)?.label || defaultModel

  const permissions: CliOption[] = [
    { value: 'full', label: '完全访问（推荐）', description: '自动跳过所有权限确认' },
  ]
  if (modeOpt?.options?.length) {
    for (const m of modeOpt.options) {
      if (m.value === 'full') continue
      const preset = isAgy ? AGY_MODE_LABELS[m.value] : undefined
      permissions.push({
        value: m.value,
        label: preset?.label || m.name || m.value,
        description: preset?.description || m.description,
      })
    }
  } else if (isAgy) {
    permissions.push(...AGY_DEFAULT_PERMISSIONS.slice(1))
  } else {
    permissions.push({ value: 'default', label: '默认权限', description: '不自动批准 ACP 权限请求' })
  }

  return {
    ...base,
    probed: true,
    defaultModel,
    defaultModelLabel,
    defaultEffort,
    models,
    efforts,
    permissions,
  }
}

async function probeAgyModelsFallback(
  command: string,
  cwd: string,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ models: CliModelOption[]; efforts: CliOption[] }> {
  const target = spawnTarget(command, ['models'], { cwd, env: options.env })
  const stdout = await new Promise<string>((resolvePromise, reject) => {
    execFile(
      target.command,
      target.args,
      { cwd, env: options.env, shell: target.shell, timeout: 10_000, signal: options.signal },
      (err, out) => (err ? reject(err) : resolvePromise(out)),
    )
  })
  const grouped = new Map<string, { label: string; efforts: string[] }>()
  const seenEfforts = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.includes('\t')) continue
    const [id, rawLabel] = line.split('\t')
    if (!id) continue
    const suffix = id.match(/^(.+)-(none|minimal|low|medium|high|xhigh|max)$/)
    const baseId = suffix ? suffix[1] : id
    const effort = suffix ? suffix[2] : undefined
    const cleanLabel = (rawLabel || baseId).replace(/\s*\((None|Minimal|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim()
    const entry = grouped.get(baseId) ?? { label: cleanLabel || baseId, efforts: [] }
    if (effort) {
      seenEfforts.add(effort)
      if (!entry.efforts.includes(effort)) entry.efforts.push(effort)
    }
    grouped.set(baseId, entry)
  }
  const effortOrder = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const efforts = effortOrder.filter(e => seenEfforts.has(e)).map(value => ({ value, label: effortLabel(value) }))
  const models: CliModelOption[] = [...grouped.entries()].map(([value, entry]) => ({
    value,
    label: entry.label,
    efforts: effortOrder.filter(e => entry.efforts.includes(e)),
  }))
  return { models, efforts: efforts.length ? efforts : AGY_DEFAULT_EFFORTS }
}

async function probeCodexAppServer(
  command: string,
  cwd: string,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ models: CliModelOption[]; defaultModel?: string; defaultEffort?: string }> {
  const { signal, env = process.env, timeoutMs = 5000 } = options
  if (signal?.aborted) throw new Error('Aborted')
  const target = spawnTarget(command, ['app-server'], { cwd, env })
  const child = spawn(target.command, target.args, { cwd, env, shell: target.shell, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })

  return await new Promise((resolvePromise, reject) => {
    let settled = false
    const done = (err?: Error, val?: { models: CliModelOption[]; defaultModel?: string; defaultEffort?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      lines.close()
      killChild(child)
      if (err) reject(err)
      else resolvePromise(val!)
    }
    const onAbort = () => done(new Error('Aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => done(new Error('codex app-server timed out')), timeoutMs)
    timer.unref()

    child.once('error', err => done(err))
    child.once('exit', (code, sig) => { if (!settled) done(new Error(`codex app-server exited (${sig ?? code})`)) })
    child.stdin.on('error', () => {})

    lines.on('line', line => {
      if (settled || !line.trim()) return
      let frame: { id?: number; result?: { data?: Record<string, unknown>[]; models?: Record<string, unknown>[] }; error?: { message?: string } }
      try { frame = JSON.parse(line) } catch { return }
      if (frame.id === 1) {
        if (frame.error) return done(new Error(frame.error.message || 'codex initialize failed'))
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} }) + '\n')
      } else if (frame.id === 2) {
        if (frame.error) return done(new Error(frame.error.message || 'codex model/list failed'))
        const list = Array.isArray(frame.result?.data) ? frame.result!.data!
          : Array.isArray(frame.result?.models) ? frame.result!.models! : []
        let defaultModel: string | undefined
        let defaultEffort: string | undefined
        const models: CliModelOption[] = []
        for (const item of list) {
          const value = String(item.id ?? item.model ?? item.slug ?? '').trim()
          if (!value) continue
          const label = String(item.displayName ?? item.display_name ?? value)
          const rawEfforts = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts
            : Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : []
          const efforts = rawEfforts
            .map((e: unknown) => typeof e === 'string' ? e : String((e as { reasoningEffort?: string; effort?: string })?.reasoningEffort ?? (e as { effort?: string })?.effort ?? ''))
            .filter(Boolean)
          const defEff = typeof item.defaultReasoningEffort === 'string' ? item.defaultReasoningEffort
            : typeof item.default_reasoning_level === 'string' ? item.default_reasoning_level : undefined
          if (item.isDefault) {
            defaultModel = value
            defaultEffort = defEff
          }
          models.push({ value, label, efforts, defaultEffort: defEff })
        }
        done(undefined, { models, defaultModel, defaultEffort })
      }
    })

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'yaji', version: '0.4.0' }, capabilities: {} },
    }) + '\n')
  })
}

async function probePiCli(
  command: string,
  cwd: string,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ models: CliModelOption[]; defaultModel?: string; defaultEffort?: string }> {
  const env = options.env ?? process.env
  const piDir = env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  const settings = readJsonSafe<{ defaultProvider?: string; defaultModel?: string; defaultThinkingLevel?: string }>(
    join(piDir, 'settings.json'),
  )
  const defaultModel = settings?.defaultModel
    ? (settings.defaultProvider && !settings.defaultModel.includes('/')
      ? `${settings.defaultProvider}/${settings.defaultModel}`
      : settings.defaultModel)
    : undefined
  const defaultEffort = settings?.defaultThinkingLevel || undefined

  const target = spawnTarget(command, ['--list-models'], { cwd, env })
  const stdout = await new Promise<string>((resolvePromise, reject) => {
    execFile(
      target.command,
      target.args,
      { cwd, env, shell: target.shell, timeout: 6000, signal: options.signal },
      (err, out) => (err ? reject(err) : resolvePromise(out)),
    )
  })
  const models: CliModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^provider\s+model\b/i.test(line)) continue
    const cols = line.split(/\s+/)
    if (cols.length < 2) continue
    const [provider, model] = cols
    const thinkingCol = cols[4]?.toLowerCase()
    const supportsThinking = thinkingCol !== 'no' && thinkingCol !== 'false'
    const value = `${provider}/${model}`
    models.push({
      value,
      label: `${model} (${provider})`,
      provider,
      efforts: supportsThinking ? PI_EFFORTS.map(e => e.value) : [],
      ...(supportsThinking && defaultEffort ? { defaultEffort } : {}),
    })
  }
  return { models, defaultModel, defaultEffort }
}

export function baseCliCatalog(options?: ResolveOptions): CliCapabilities[] {
  const agyPath = resolveExecutable('agy', options)
  const codexPath = resolveExecutable('codex', options)
  const piPath = resolveExecutable('pi', options)
  return [
    {
      id: 'agy',
      name: 'Antigravity',
      command: 'agy',
      adapter: 'acp',
      baseArgs: ['acp', '--stdio'],
      installed: Boolean(agyPath),
      resolvedPath: agyPath,
      probed: false,
      defaultPermission: 'full',
      models: [],
      efforts: AGY_DEFAULT_EFFORTS,
      permissions: AGY_DEFAULT_PERMISSIONS,
    },
    {
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      adapter: 'codex',
      baseArgs: [],
      installed: Boolean(codexPath),
      resolvedPath: codexPath,
      probed: false,
      defaultPermission: 'full',
      models: [],
      efforts: CODEX_DEFAULT_EFFORTS,
      permissions: CODEX_PERMISSIONS,
    },
    {
      id: 'pi',
      name: 'Pi',
      command: 'pi',
      adapter: 'pi',
      baseArgs: [],
      installed: Boolean(piPath),
      resolvedPath: piPath,
      probed: false,
      defaultPermission: 'full',
      models: [],
      efforts: PI_EFFORTS,
      permissions: PI_PERMISSIONS,
    },
  ]
}

export async function probeBuiltinCli(
  base: CliCapabilities,
  cwd: string,
  options: { yajiHome?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<CliCapabilities> {
  if (!base.installed) return { ...base, probed: true }
  const env = options.env ?? process.env

  if (base.id === 'agy') {
    const args = ['acp', '--stdio', '--include-default-customizations=false']
    if (options.yajiHome) {
      const empty = join(options.yajiHome, 'runtime', 'agy-empty-gemini')
      mkdirSync(empty, { recursive: true })
      args.push('--gemini-dir', empty)
    }
    try {
      const info = await probeAcpProtocol(base.command, args, cwd, { signal: options.signal, env, timeoutMs: 8000 })
      return parseAcpInfo(base, info, true)
    } catch (acpErr) {
      try {
        const fallback = await probeAgyModelsFallback(base.command, cwd, { signal: options.signal, env })
        return { ...base, probed: true, models: fallback.models, efforts: fallback.efforts }
      } catch {
        return { ...base, probed: true, probeError: (acpErr as Error).message }
      }
    }
  }

  if (base.id === 'codex') {
    const cfgDefaults = readCodexDefaults(env)
    let models: CliModelOption[] = []
    let defaultModel = cfgDefaults.model
    let defaultEffort = cfgDefaults.effort
    let probeError: string | undefined
    try {
      const live = await probeCodexAppServer(base.command, cwd, { signal: options.signal, env, timeoutMs: 5000 })
      models = live.models
      if (!defaultModel && live.defaultModel) defaultModel = live.defaultModel
      if (!defaultEffort && live.defaultEffort) defaultEffort = live.defaultEffort
    } catch (err) {
      const cached = readCodexModelsCache(env)
      if (cached.length) models = cached
      else probeError = (err as Error).message
    }
    if (defaultModel && !models.some(m => m.value === defaultModel)) {
      models = [
        {
          value: defaultModel,
          label: defaultModel,
          efforts: CODEX_DEFAULT_EFFORTS.map(e => e.value),
          defaultEffort,
        },
        ...models,
      ]
    }
    const effortOrder = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const seen = new Set<string>()
    for (const m of models) for (const e of m.efforts ?? []) seen.add(e)
    const efforts = seen.size
      ? effortOrder.filter(e => seen.has(e)).map(value => ({ value, label: effortLabel(value) }))
      : CODEX_DEFAULT_EFFORTS
    const defaultModelLabel = models.find(m => m.value === defaultModel)?.label || defaultModel
    return {
      ...base,
      probed: true,
      ...(probeError ? { probeError } : {}),
      defaultModel,
      defaultModelLabel,
      defaultEffort,
      models,
      efforts,
    }
  }

  if (base.id === 'pi') {
    try {
      const live = await probePiCli(base.command, cwd, { signal: options.signal, env })
      const defaultModelLabel = live.models.find(m => m.value === live.defaultModel)?.label || live.defaultModel
      return {
        ...base,
        probed: true,
        defaultModel: live.defaultModel,
        defaultModelLabel,
        defaultEffort: live.defaultEffort,
        models: live.models,
      }
    } catch (err) {
      return { ...base, probed: true, probeError: (err as Error).message }
    }
  }

  return { ...base, probed: true }
}

export async function probeCustomAcpCli(
  command: string,
  extraArgs: string[],
  cwd: string,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<CliCapabilities> {
  const resolved = resolveExecutable(command, { cwd, env: options.env })
  const base: CliCapabilities = {
    id: 'acp',
    name: basename(command) || command,
    command,
    adapter: 'acp',
    baseArgs: [],
    installed: Boolean(resolved),
    resolvedPath: resolved,
    probed: false,
    defaultPermission: 'full',
    models: [],
    efforts: [],
    permissions: [
      { value: 'full', label: '完全访问（推荐）', description: '自动批准 ACP 权限请求' },
      { value: 'default', label: '默认权限', description: '不自动批准 ACP 权限请求' },
    ],
    supportsCustomCommand: true,
  }
  if (!resolved) return { ...base, probed: true, probeError: `未找到可执行命令：${command}` }
  try {
    const info = await probeAcpProtocol(command, extraArgs, cwd, { signal: options.signal, env: options.env, timeoutMs: 8000 })
    return parseAcpInfo(base, info, normalizeCliBaseName(command) === 'agy')
  } catch (err) {
    return { ...base, probed: true, probeError: (err as Error).message }
  }
}

export async function discoverAllClis(
  cwd: string,
  options: { yajiHome?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; skipProbe?: boolean } = {},
): Promise<CliCapabilities[]> {
  const bases = baseCliCatalog({ cwd, env: options.env })
  if (options.skipProbe) return bases.map(b => ({ ...b, probed: false }))
  return await Promise.all(bases.map(b => probeBuiltinCli(b, cwd, options)))
}
