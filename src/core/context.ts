import { statSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { markdown, readText } from './store.ts'
import type { Host } from './plugin.ts'
import type { Store } from './store.ts'
import type { BotSessionRecord, ChatMessage, ContextSection, HarnessConfig, SkillSummary, TurnContext, TurnPlan } from './types.ts'

function frame(store: Store, msg: ChatMessage, activeNames: Set<string>, group = true) {
  const from = store.displaySender(msg, activeNames)
  const recipients = store.displayRecipients(msg, activeNames).join(', ') || 'all'
  const address = group ? ` -> ${recipients}` : ''
  const body = msg.deleted ? '[已删除]' : msg.text
  return `[#${msg.seq} | ${msg.ts} | ${from}${address}] ${body}`
}

function roomUpdate(
  previous: string[],
  previousNames: Record<string, string>,
  participants: string[],
  currentNames: Record<string, string>,
  group: boolean,
) {
  const prevLabel = (id: string) => id === 'human' ? 'human' : (previousNames[id] ?? id)
  const curLabel = (id: string) => id === 'human' ? 'human' : (currentNames[id] ?? id)
  const joined = participants.filter(id => !previous.includes(id))
  const left = previous.filter(id => !participants.includes(id))
  const stayed = participants.filter(id => id !== 'human' && previous.includes(id))
  const renamed = stayed.filter(id => prevLabel(id) !== curLabel(id))
  if (!joined.length && !left.length && !renamed.length) return

  const replacedLeft = new Set<string>()
  const replacedJoined = new Set<string>()
  const replacements: string[] = []
  for (const jid of joined) {
    const jName = curLabel(jid)
    const lower = jName.normalize('NFC').toLowerCase()
    const matchLeft = left.find(lid => !replacedLeft.has(lid) && prevLabel(lid).normalize('NFC').toLowerCase() === lower)
    if (matchLeft) {
      replacedLeft.add(matchLeft)
      replacedJoined.add(jid)
      replacements.push(`a new ${jName} joined (the previous ${prevLabel(matchLeft)} left)`)
    }
  }
  const pureJoined = joined.filter(id => !replacedJoined.has(id)).map(curLabel)
  const pureLeft = left.filter(id => !replacedLeft.has(id)).map(prevLabel)
  const renameNotes = renamed.map(id => `${prevLabel(id)} is now named ${curLabel(id)}`)
  const changes = [
    ...replacements,
    pureJoined.length && `${pureJoined.join(', ')} joined`,
    pureLeft.length && `${pureLeft.join(', ')} left`,
    ...renameNotes,
  ].filter(Boolean).join(', ')
  const prefix = `[Room update: ${changes}.`
  if (!group) {
    return `${prefix} You are now chatting 1-on-1 with human. Reply directly without any "[[to: ...]]" tag or NO_REPLY.]`
  }
  const labels = participants.map(curLabel)
  if (previous.length === 1) {
    const sample = pureJoined[0] ?? (joined[0] ? curLabel(joined[0]) : labels.find(p => p !== 'human') ?? 'all')
    return `${prefix} This room is now a group chat (participants: ${labels.join(', ')}). ` +
      `Address every reply with "[[to: <recipients>]]" (e.g. "[[to: human]]", "[[to: ${sample}]]", "[[to: all]]") ` +
      'at the start or final conclusion of your reply. When unmentioned and not relevant to your role or current work, reply with only NO_REPLY.]'
  }
  return `${prefix} Current participants: ${labels.join(', ')}.]`
}

function drift(previous: HarnessConfig, current: HarnessConfig) {
  const changed = ['adapter', 'model', 'command', 'effort', 'permission'] as const
  if (!changed.some(key => previous[key] !== current[key])) return
  const label = (h: HarnessConfig) => [h.adapter, h.model,
    ...(['command', 'effort', 'permission'] as const)
      .filter(key => previous[key] !== current[key]).map(key => `${key}=${h[key] ?? 'default'}`),
  ].join('/')
  return `harness drift: ${label(previous)} -> ${label(current)}`
}

function skillEntry(s: SkillSummary) {
  return `- ${s.name} (${s.path})${s.description ? `: ${s.description}` : ''}`
}

function contextUpdates({ store, space, botId }: TurnContext, resume: BotSessionRecord, skills: SkillSummary[], paths: string[]) {
  const since = Date.parse(resume.updated_at)
  const newer = (path: string) => Math.floor(statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) > since
  const updates: string[] = []
  const bot = store.botDir(botId)
  const files = [store.userPath, join(bot, 'SOUL.md'), join(bot, 'taste.md')].filter(newer)
  if (files.length) updates.push(`[Context updated: ${files.map(path => `${basename(path)} (${path})`).join(', ')}]`)
  // Removing a nested SKILL.md or breaking a symlink need not touch the skills root.
  const prior = resume.skill_paths
  if (newer(join(bot, 'skills')) || skills.some(s => newer(s.path)) ||
      (prior && (prior.length !== paths.length || prior.some((path, i) => path !== paths[i])))) {
    updates.push(`[Skills updated: ${skills.map(skillEntry).join(' · ') || 'none'}]`)
  }
  const project = space.project ?? ''
  const names = project ? store.projectFiles(project) : []
  if (Object.hasOwn(resume, 'project') && resume.project !== project) {
    const paths = names.map(name => join(store.projectDir(project), name))
    updates.push(`[Project changed: ${resume.project || 'none'} -> ${project || 'none'}${paths.length ? '. Read as needed: ' + paths.join(', ') : ''}]`)
  } else if (project) {
    const changed = names.filter(name => newer(join(store.projectDir(project), name)))
    if (changed.length) updates.push(`[Project memory updated: ${changed.join(', ')}]`)
  }
  return updates
}

function sectionsFor(context: TurnContext, host: Host, handoff: boolean, firstSeq: number, skills: SkillSummary[], activeNames: Set<string>, anchor = 0) {
  const { store, botId, botName, space, spaceId, participants, names, roster } = context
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
  if (skills.length) {
    add('Skills', join(bot, 'skills'), [
      'Only use skills configured for this bot (ignore any host/harness default skills). Read a skill file on demand only when relevant to the current task:',
      ...skills.map(skillEntry),
    ].join('\n'))
  }
  if (space.project) {
    const dir = store.projectDir(space.project)
    add('Project', join(dir, 'project.md'), readText(join(dir, 'project.md')))
    files(join(dir, 'decisions'))
    files(join(dir, 'memory'))
  }

  const log = store.chatPath(spaceId)
  const participantLabels = participants.map(id => id === 'human' ? 'human' : (names[id] ?? id))
  const skillScope = skills.length ? [] : ['Ignore any host/harness default skills unless explicitly asked; only bot-configured skills apply.']
  const contract = roster.length > 1 ? [
    `You are ${botName} in ${space.cwd}. Participants: ${participantLabels.join(', ')}. Full chat: ${log}`,
    'Read ranges with yaji history --from A --to B (maps bot IDs to current names). Answer direct messages.',
    ...skillScope,
    'Address each reply with "[[to: <recipients>]]" (comma-separated participant names or "[[to: all]]" for the room).',
    'Put it on line 1, or on its own line before/after your final answer if you call tools first (the last valid tag decides delivery).',
    'Use "[[to: human]]" when answering the human, including group questions, to avoid waking other bots.',
    'When unmentioned, reply with only NO_REPLY unless this concerns your role or current work.',
  ] : [
    `You are ${botName} in ${space.cwd}, chatting 1-on-1 with human. Full chat: ${log}`,
    'Read earlier ranges with yaji history --from A --to B if needed. Reply directly to human in plain text.',
    ...skillScope,
  ]
  add('Space & history', log, contract.join('\n'))
  for (const hook of host.context) {
    for (const section of hook(context)) add(section.name, section.source, section.text)
  }
  const recent = anchor + 1 < firstSeq
    ? store.readHistory(spaceId, { from: anchor + 1, to: firstSeq - 1, limit: 12 }) : []
  if (recent.length || handoff) {
    add('Recent chat', log, [`Through #${recent.at(-1)?.seq ?? 0} (incoming #${firstSeq})`,
      ...recent.map(msg => [frame(store, msg, activeNames), ...msg.attachments?.map(a => join(store.spaceDir(spaceId), a.path)) ?? []].join('\n')),
    ].join('\n'))
  }
  return sections
}

export function interruptionHint(seq: number) {
  return `[Interrupted in-flight turn on #${seq} by human. Address this message; unless it cancels or redirects #${seq}, check workspace state and continue #${seq}.]`
}

export function buildTurnPlan(store: Store, host: Host, spaceId: string, botId: string, input: ChatMessage | ChatMessage[], interrupted?: number): TurnPlan {
  const messages = Array.isArray(input) ? input : [input]
  const message = messages.at(-1)!
  const space = store.getSpace(spaceId)
  const roster = store.getRoster(spaceId)
  const isGroup = roster.length > 1
  const names = Object.fromEntries(roster.map(id => [id, store.getBotName(id)]))
  const botName = names[botId] ?? store.getBotName(botId)
  const activeNames = store.activeNameSet()
  const participants = ['human', ...roster.filter(id => id !== botId).sort((a, b) => names[a].localeCompare(names[b]) || a.localeCompare(b))]
  const context: TurnContext = { store, spaceId, space, botId, botName, roster, names, participants, message, settings: store.getConfig() }
  const config = store.getHarness(botId)
  const { bots, reset, fresh } = store.getSessions(spaceId)
  const prior = Object.hasOwn(bots, botId) ? bots[botId] : undefined
  const change = prior && drift(prior, config)
  const resume = prior && !change ? prior : undefined
  const anchor = resume ? undefined : fresh?.[botId]
  const handoff = !resume && !anchor && (prior || reset?.includes(botId) || store.hasBotHistory(spaceId, botId, messages[0].seq))
  const mode = resume ? 'warm-resume' : handoff ? 'handoff' : 'cold-start'
  const reason = anchor ? `new topic after #${anchor}` : change ?? (resume ? `matching session through #${resume.last_seq}`
    : handoff ? 'session reset or missing' : 'first turn in this space')
  const skills = store.listBotSkills(botId)
  const skillPaths = skills.map(s => relative(store.botDir(botId), s.path))
  const sections = resume ? [] : sectionsFor(context, host, mode === 'handoff', messages[0].seq, skills, activeNames, anchor)
  const prompt: string[] = []
  if (interrupted) prompt.push(interruptionHint(interrupted))
  if (resume) {
    const prevSelfName = resume.self_name ?? botId
    if (prevSelfName !== botName) {
      prompt.push(`[Identity update: You have been renamed from ${prevSelfName} to ${botName}.]`)
    }
    const update = roomUpdate(resume.participants ?? ['human'], resume.participant_names ?? {}, participants, names, isGroup)
    if (update) prompt.push(update)
  }
  const attachments = messages.flatMap(msg => {
    prompt.push(frame(store, msg, activeNames, isGroup))
    return (msg.attachments ?? []).map(a => {
      const absolutePath = join(store.spaceDir(spaceId), a.path)
      prompt.push(`Attachment: ${absolutePath} ${a.caption ?? ''}`.trimEnd())
      return { ...a, absolutePath }
    })
  })
  if (resume) prompt.push(...contextUpdates(context, resume, skills, skillPaths))
  if (isGroup && messages.every(m => !m.to.length)) prompt.push('Unmentioned: reply with only NO_REPLY unless this concerns your role or current work. If you reply, include "[[to: <recipients>]]" (e.g. "[[to: human]]").')
  let last = resume?.last_seq ?? messages[0].seq - 1
  for (const msg of messages) {
    const from = last + 1
    const to = msg.seq - 1
    if (from <= to) prompt.push(`Gap: #${from}..#${to} since #${last}. Run "yaji history --from ${from} --to ${to}" if needed.`)
    last = msg.seq
  }
  // Some CLIs only apply the appended system prompt on the first invocation.
  if (resume && isGroup) prompt.push(message.from === 'human'
    ? 'For answers to the human, including group questions, include "[[to: human]]" (e.g. on line 1 or before your final answer).'
    : 'Include "[[to: <recipients>]]" to address your reply (e.g. "[[to: human]]", "[[to: all]]", or bot names).')
  return {
    ...context, mode, reason, sections, skillPaths,
    request: {
      yajiHome: store.home, cwd: space.cwd, botId, botName, config, sessionId: resume?.session_id, attachments,
      systemContext: sections.map(s => `## ${s.name}\n${s.text}`).join('\n\n') || undefined,
      prompt: prompt.join('\n'),
    },
  }
}

export function formatExplain({ botId, botName, mode, reason, sections, request, roster }: TurnPlan) {
  const prompt = [request.systemContext, request.prompt].filter(Boolean).join('\n\n')
  const label = botName === botId ? botName : `${botName} (${botId})`
  return [
    `${label} · ${roster.length > 1 ? 'group' : 'solo'} · ${mode} · ${reason}`,
    ...sections.map(s => `  ${s.name} · ${s.bytes} B · ${s.text.length} chars · ~${s.tokens} tokens · ${s.source}`),
    `Prompt · ${prompt.length} chars · ~${Math.ceil(prompt.length / 4)} tokens`,
    prompt,
  ].join('\n')
}
