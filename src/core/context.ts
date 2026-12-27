import { join } from 'node:path'
import { markdown, readText } from './store.ts'
import type { Host } from './plugin.ts'
import type { Store } from './store.ts'
import type { ChatMessage, ContextSection, HarnessConfig, TurnContext, TurnPlan } from './types.ts'

function frame(msg: ChatMessage) {
  return `[#${msg.seq} | ${msg.ts} | ${msg.from} -> ${msg.to.join(', ') || 'all'}] ${msg.text}`
}

function drift(previous: HarnessConfig, current: HarnessConfig) {
  const changed = ['adapter', 'model', 'effort', 'permission'] as const
  if (!changed.some(key => previous[key] !== current[key])) return
  const label = (h: HarnessConfig) => [h.adapter, h.model,
    ...(['effort', 'permission'] as const)
      .filter(key => previous[key] !== current[key]).map(key => `${key}=${h[key] ?? 'default'}`),
  ].join('/')
  return `harness drift: ${label(previous)} -> ${label(current)}`
}

function sectionsFor(context: TurnContext, host: Host, handoff: boolean) {
  const { store, botId, space, spaceId, message } = context
  const sections: ContextSection[] = []
  function add(name: string, source: string, text: string) {
    if (text) sections.push({ name, source, text, bytes: Buffer.byteLength(text), tokens: Math.ceil(text.length / 4) })
  }
  function files(dir: string) {
    for (const [name, text] of Object.entries(markdown(dir))) add(name, join(dir, name), text)
  }
  add('User', store.userPath, store.getUser())
  const bot = store.botDir(botId)
  for (const name of ['SOUL.md', 'taste.md']) add(name, join(bot, name), readText(join(bot, name)))
  files(join(bot, 'skills'))
  if (space.project) {
    const dir = store.projectDir(space.project)
    add('Project', join(dir, 'project.md'), readText(join(dir, 'project.md')))
    files(join(dir, 'decisions'))
    files(join(dir, 'memory'))
  }

  const log = store.chatPath(spaceId)
  const participants = ['human', ...store.getRoster(spaceId).filter(id => id !== botId)]
  add('Space & history', log, [
    `You are ${botId} in ${space.cwd}. Participants: ${participants.join(', ')}. Full chat: ${log}`,
    'Read ranges with yaji history --from A --to B. Answer direct messages.',
    'Start each reply with "to: <recipients>" on its own first line, then the body on the next line.',
    'Use comma-separated participant names or "to: all" for the room.',
    'Use "to: human" when answering the human, including group questions, to avoid waking other bots.',
    'When unmentioned, reply with only NO_REPLY unless this concerns your role or current work.',
  ].join('\n'))
  for (const hook of host.context) {
    for (const section of hook(context)) add(section.name, section.source, section.text)
  }
  const recent = store.readHistory(spaceId, { to: message.seq - 1, limit: 12 })
  if (recent.length || handoff) {
    add('Recent chat', log, [`Through #${recent.at(-1)?.seq ?? 0} (incoming #${message.seq})`,
      ...recent.map(msg => [frame(msg), ...msg.attachments?.map(a => join(store.spaceDir(spaceId), a.path)) ?? []].join('\n')),
    ].join('\n'))
  }
  return sections
}

export function buildTurnPlan(store: Store, host: Host, spaceId: string, botId: string, message: ChatMessage): TurnPlan {
  const space = store.getSpace(spaceId)
  const context = { store, spaceId, space, botId, message, settings: store.getConfig() }
  const config = store.getHarness(botId)
  const { bots, reset } = store.getSessions(spaceId)
  const prior = Object.hasOwn(bots, botId) ? bots[botId] : undefined
  const change = prior && drift(prior, config)
  const resume = prior && !change ? prior : undefined
  const seen = prior || reset?.includes(botId) || store.hasBotHistory(spaceId, botId, message.seq)
  const mode = resume ? 'warm-resume' : seen ? 'handoff' : 'cold-start'
  const reason = change ?? (resume ? `matching session through #${resume.last_seq}`
    : seen ? 'session reset or missing' : 'first turn in this space')
  const sections = resume ? [] : sectionsFor(context, host, mode === 'handoff')
  const attachments = (message.attachments ?? []).map(a => ({
    ...a, absolutePath: join(store.spaceDir(spaceId), a.path),
  }))
  const prompt = [frame(message)]
  for (const file of attachments) prompt.push(`Attachment: ${file.absolutePath} ${file.caption ?? ''}`.trimEnd())
  if (!message.to.length) prompt.push('Unmentioned: reply with only NO_REPLY unless this concerns your role or current work. If you reply, start with "to: <recipients>" (e.g. "to: human").')
  if (resume && message.seq > resume.last_seq + 1) {
    const from = resume.last_seq + 1
    const to = message.seq - 1
    prompt.push(`Gap: #${from}..#${to} since #${resume.last_seq}. Run "yaji history --from ${from} --to ${to}" if needed.`)
  }
  // Some CLIs only apply the appended system prompt on the first invocation.
  if (resume) prompt.push(message.from === 'human'
    ? 'For answers to the human, including group questions, put exactly "to: human" on line 1 and your answer on line 2.'
    : 'Start replies with "to: <recipients>" on line 1, followed by the body.')
  return {
    ...context, mode, reason, sections,
    request: {
      yajiHome: store.home, cwd: space.cwd, botId, config, sessionId: resume?.session_id, attachments,
      systemContext: sections.map(s => `## ${s.name}\n${s.text}`).join('\n\n') || undefined,
      prompt: prompt.join('\n'),
    },
  }
}

export function formatExplain({ botId, mode, reason, sections, request }: TurnPlan) {
  const prompt = [request.systemContext, request.prompt].filter(Boolean).join('\n\n')
  return [
    `${botId} · ${mode} · ${reason}`,
    ...sections.map(s => `  ${s.name} · ${s.bytes} B · ${s.text.length} chars · ~${s.tokens} tokens · ${s.source}`),
    `Prompt · ${prompt.length} chars · ~${Math.ceil(prompt.length / 4)} tokens`,
    prompt,
  ].join('\n')
}
