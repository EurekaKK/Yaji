import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { parseBotEnvelope } from '../../src/core/bus.ts'
import { formatExplain } from '../../src/core/context.ts'
import type { Scene } from '../runner.ts'

export default async function soloGroup({ bot, space, store, bus, events, log, check }: Scene) {
  log('setup', 'One directory · solo → group → solo · one live coder session')
  const id = space('work')
  bot('coder', [
    { match: 'Hello', reply: 'Hi there.' },
    { match: 'tagged', reply: 'Still here.' },
    { match: 'introduce', reply: '[[to: human]]\nI write code.' },
    { match: 'delegate', reply: '[[to: reviewer]]\nCheck the patch.' },
    { match: 'after removal', reply: '[[to: human]]\nPlain again.', chunks: ['[[to: hu', 'man]]\nPlain ', 'again.'] },
    { match: 'one more', reply: 'Back to 1-on-1.' },
  ])
  bot('reviewer', [
    { match: 'Check the patch.', reply: '[[to: human]]\nPatch looks good.' },
    { match: '', reply: 'NO_REPLY' },
  ])
  const session = () => store.getSession(id, 'coder')!
  const last = () => store.readHistory(id, { limit: 1 })[0]
  const preview = (text: string) => bus.preview(id, 'coder', text)
  const roster = (action: string) => execFileSync(process.execPath,
    [resolve(import.meta.dirname, '../../src/cli.ts'), 'roster', action, 'reviewer'],
    { cwd: store.getSpace(id).cwd, env: { ...process.env, YAJI_HOME: store.home } })

  await assert.rejects(bus.sendHumanMessage(id, 'Hello'), /No bots in this room/)
  store.setRoster(id, ['coder'])
  const cold = formatExplain(preview('Hello'))
  check('Empty roster rejects sends, then solo starts without group instructions',
    !store.readHistory(id).length && cold.includes('solo') && cold.includes('1-on-1') && !/NO_REPLY|to:/.test(cold))
  const hello = await bus.sendHumanMessage(id, 'Hello')
  assert(hello)
  const thread = session().session_id
  check('Plain input and plain output both have direct recipients',
    hello.to.join() === 'coder' && last().from === 'coder' && last().to.join() === 'human' &&
    last().text === 'Hi there.' && session().participants?.join() === 'human')
  const tagged = await bus.sendHumanMessage(id, '@coder tagged')
  assert(tagged)
  check('Optional @coder and @all still address the sole bot',
    tagged.text === 'tagged' && tagged.to.join() === 'coder' && preview('@all hello').message.to.join() === 'coder' &&
    last().text === 'Still here.' && session().session_id === thread)
  assert.deepEqual(parseBotEnvelope('NO_REPLY', 'coder', ['coder']), { to: ['human'], text: 'NO_REPLY' })

  roster('add')
  const group = preview('introduce yourselves')
  check('Warm explain announces reviewer joining without resetting coder',
    group.mode === 'warm-resume' && group.request.sessionId === thread &&
    formatExplain(group).includes('[Room update: reviewer joined. This room is now a group chat') &&
    group.request.prompt.includes('[[to: <recipients>]]') && group.request.prompt.includes('Unmentioned:'))
  const start = events.length
  const question = await bus.sendHumanMessage(id, 'introduce yourselves')
  assert(question)
  const replies = events.slice(start)
  check('Both wake once, reviewer stays silent and coder answers only the human',
    !question.to.length && replies.filter(e => e.type === 'turn').length === 2 &&
    replies.some(e => e.type === 'no_reply' && e.botId === 'reviewer') &&
    last().text === 'I write code.' && last().to.join() === 'human' &&
    session().session_id === thread && session().participants?.join() === 'human,reviewer')

  bot('editor', [])
  store.setRoster(id, ['editor', 'coder'])
  check('Group membership changes report both arrivals and departures',
    preview('next').request.prompt.startsWith('[Room update: editor joined, reviewer left. Current participants: human, editor.]'))
  store.setRoster(id, ['reviewer', 'coder'])
  check('Roster order alone does not repeat a room update', !preview('next').request.prompt.includes('[Room update:'))
  await bus.sendHumanMessage(id, '@coder delegate')
  const [task, review] = store.readHistory(id, { limit: 2 })
  check('Coder delegates to reviewer, who answers the human',
    task.from === 'coder' && task.to.join() === 'reviewer' && review.from === 'reviewer' &&
    review.to.join() === 'human' && review.text === 'Patch looks good.')

  roster('rm')
  const solo = preview('after removal')
  check('Warm explain announces reviewer leaving and restores 1-on-1',
    solo.mode === 'warm-resume' && solo.request.sessionId === thread &&
    formatExplain(solo).includes('[Room update: reviewer left. You are now chatting 1-on-1'))
  const before = events.length
  await bus.sendHumanMessage(id, 'after removal')
  const stream = events.slice(before).flatMap(e => e.type === 'delta' ? [e.chunk] : []).join('')
  check('Residual split header is absent from the stream and the log',
    stream === 'Plain again.' && last().text === stream && last().to.join() === 'human')
  check('Next solo prompt has no reminder or repeated room update',
    !/Room update|Unmentioned|NO_REPLY|to:/.test(preview('one more').request.prompt))
  await bus.sendHumanMessage(id, 'one more')
  check('Same session finishes with a plain human-directed reply',
    last().text === 'Back to 1-on-1.' && last().to.join() === 'human' &&
    session().participants?.join() === 'human' && session().session_id === thread)
}
