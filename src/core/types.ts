import type { Store } from './store.ts'

export interface YajiConfig {
  memory_mode: 'confirm' | 'notify' | 'silent'
  max_auto_turns: number
  dream_interval_hours: number
  default_bot?: string
  router?: RouterConfig
}

export interface RouterConfig extends Omit<HarnessConfig, 'permission'> {
  enabled: boolean
  timeout_ms?: number
}

export interface HarnessConfig {
  adapter: string
  command?: string
  model: string
  effort?: string
  permission?: string
  extra_args?: string[]
}

export interface SkillSummary {
  name: string
  description: string
  path: string
}

export interface BotMeta {
  name: string
  created_at: string
}

export interface BotProfile {
  id: string
  name: string
  created_at?: string
  soul: string
  taste: string
  skills: SkillSummary[]
  harness: HarnessConfig
}

export interface SpaceMeta {
  cwd: string
  project?: string
  hidden?: boolean
  created_at: string
}

export interface RosterConfig {
  bots: string[]
}

export interface Attachment {
  path: string
  mime: string
  size: number
  name: string
  caption?: string
}

export interface ResolvedAttachment extends Attachment {
  absolutePath: string
}

export interface ChatMessage {
  seq: number
  ts: string
  from: string
  from_name?: string
  to: string[]
  to_names?: string[]
  text: string
  attachments?: Attachment[]
  edited_at?: string
  deleted?: boolean
  deleted_at?: string
}

export interface BotSessionRecord extends Omit<HarnessConfig, 'extra_args'> {
  session_id: string
  last_seq: number
  resolved_model?: string
  self_name?: string
  participants?: string[]
  participant_names?: Record<string, string>
  project?: string // Empty means unlinked. Absent on older sessions.
  skill_paths?: string[]
  updated_at: string
}

export interface ContextSection {
  name: string
  source: string
  text: string
  bytes: number
  tokens: number
}

export interface TurnContext {
  store: Store
  spaceId: string
  space: SpaceMeta
  botId: string
  botName: string
  roster: string[]
  names: Record<string, string>
  participants: string[]
  message: ChatMessage
  settings: YajiConfig
}

export interface TurnPlan extends TurnContext {
  skillPaths: string[]
  mode: 'cold-start' | 'handoff' | 'warm-resume'
  reason: string
  sections: ContextSection[]
  request: Omit<TurnRequest, 'signal'>
}

export interface TurnRequest {
  yajiHome?: string
  cwd: string
  botId: string
  botName?: string
  sessionId?: string
  systemContext?: string
  prompt: string
  attachments: ResolvedAttachment[]
  config: HarnessConfig
  signal: AbortSignal
  onDelta?: (chunk: string) => void
  onActivity?: (text: string) => void
  onHistory?: (from: number, to: number) => void
}

export interface TurnResult {
  sessionId: string
  text: string
  resolvedModel?: string
  aborted?: boolean
}

export interface HarnessAdapter {
  name: string
  dispose?(): void | Promise<void>
  sendTurn(req: TurnRequest): Promise<TurnResult>
  compact?(req: { cwd: string; sessionId: string; config: HarnessConfig }): Promise<void>
}

export interface MemoryDiff {
  path: string
  lines: string[]
}

export type RuntimeEvent =
  | { type: 'routing'; spaceId: string; active: boolean; targets?: string[]; ms?: number; fallback?: string }
  | { type: 'queue'; spaceId?: string; botId: string; count: number }
  | { type: 'dream_start' | 'dream_end'; botId: string }
  | { type: 'dream'; botId: string; mode: YajiConfig['memory_mode']; summary: string; diff: string[]; scheduled?: boolean }
  | { type: 'message'; spaceId: string; message: ChatMessage }
  | { type: 'message_updated'; spaceId: string; message: ChatMessage }
  | { type: 'route'; spaceId: string; seq: number; targets: string[] }
  | { type: 'turn'; plan: TurnPlan }
  | { type: 'delta'; spaceId?: string; botId: string; chunk: string }
  | { type: 'activity'; spaceId?: string; botId: string; text: string }
  | { type: 'turn_error'; spaceId?: string; botId: string; error: string }
  | { type: 'no_reply' | 'interrupted'; spaceId?: string; botId: string }
  | { type: 'history'; spaceId?: string; botId: string; from: number; to: number }
  | { type: 'memory_changed'; spaceId?: string; botId: string; files: MemoryDiff[] }
  | { type: 'limit'; spaceId?: string; max: number }

export interface RouteContext {
  store: Store
  host: PluginHost
  spaceId: string
  roster: string[]
  text: string
  attachments: string[]
  signal: AbortSignal
}

export type RouteHook = (context: RouteContext) => string[] | undefined | Promise<string[] | undefined>
export type ContextHook = (context: TurnContext) => Pick<ContextSection, 'name' | 'source' | 'text'>[]
export type TurnHook = (plan: TurnPlan) => void | Promise<void>
export type Listener = (event: RuntimeEvent) => void

export interface PluginHost {
  registerHarness(adapter: HarnessAdapter): void
  harness(name: string): HarnessAdapter
  onRoute(hook: RouteHook): void
  onBeforeContext(hook: ContextHook): void
  onTurnStart(hook: TurnHook): void
  onTurnEnd(hook: TurnHook): void
  onMessage(listener: Listener): void
  emitEvent(event: RuntimeEvent): void
}

export interface YajiPlugin {
  name: string
  setup(host: PluginHost): void | Promise<void>
}
