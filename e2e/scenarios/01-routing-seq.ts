import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { formatExplain } from '../../src/core/context.ts'
import { parseHumanAddress } from '../../src/core/bus.ts'
import type { Scene } from '../runner.ts'

export default async function routing({ bot, space, store, bus, events, log, check }: Scene) {
  log('setup', 'Fresh directory · coder + reviewer · no project')
  const id = space('work')
  bot('coder', [
    { match: 'Build', reply: 'I can implement it.' },
    { match: 'parser', reply: 'to: you\nParser ready (turn {turn}).', chunks: ['\nT', 'o: y', 'ou\r', '\nPar', 'ser ready (turn 2).'] },
    { match: 'tests', reply: 'to: USER\nI am coder, not @coder' },
    { match: 'delegate', reply: 'to: reviewer\nPlease review.' },
  ])
  bot('reviewer', [
    { match: 'recap', reply: 'to: human\nReviewed {history}' },
    { match: 'Please review.', reply: 'to: human\nLooks good.' },
    { match: '', reply: 'NO_REPLY', chunks: ['N', 'O_', 'REPLY\n'] },
  ])
  store.setRoster(id, ['coder', 'reviewer'])
  bot('editor', [])
  const names = ['arch', 'coder', '小雅', '小雅集']
  for (const [input, to, text] of [
    ['@arch插队', 'arch', '插队'], ['@arch@coder看看', 'arch,coder', '看看'],
    ['@all看看', '', '看看'], ['@小雅集看看', '小雅集', '看看'], ['@小雅OK', '小雅', 'OK'],
  ]) {
    const parsed = parseHumanAddress(input, names)
    assert.equal(parsed.to.join(), to)
    assert.equal(parsed.text, text)
  }
  check('Adjacent names and CJK text resolve longest-first without consuming packages or identifiers',
    ['@arch/pkg', '@archive', '@arch2', '@arch.ts', '@arch-dev', '@allowed'].every(input =>
      parseHumanAddress(input, names).text === input))
  const multi = bus.preview(id, 'coder', '@coder、@reviewer：一起检查').message
  check('Chinese separators address both bots and strip only the prefix',
    multi.to.join() === 'coder,reviewer' && multi.text === '一起检查')
  for (const [input, error] of [
    ['@codre: test', /Unknown @codre — did you mean @coder/],
    ['@editor test', /not in this room's roster.*\/roster add editor/],
    ['@editor看看', /not in this room/],
    ['@coder', /Missing message/], ['@coder, @reviewer： ', /Missing message/], ['@all', /Missing message/],
  ] as const) {
    assert.throws(() => bus.preview(id, 'coder', input), error)
    await assert.rejects(bus.sendHumanMessage(id, input), error)
  }
  check('Typos and absent bots neither post nor wake anyone', !events.length && !store.readHistory(id).length)
  check('Scoped packages and explicit broadcasts pass through',
    !bus.preview(id, 'coder', '@coder/a test').message.to.length &&
    bus.preview(id, 'coder', '@all @codre test').message.text === '@codre test')

  const cold = formatExplain(bus.preview(id, 'coder', 'Build a CLI'))
  check('Cold explain names participants and teaches the envelope protocol',
    ['cold-start', 'SOUL.md', 'You are coder in', 'Participants: human, reviewer.', 'to: human',
      'yaji history --from A', 'Unmentioned:', 'NO_REPLY'].every(s => cold.includes(s)))
  const body = 'Build a CLI. Note about @reviewer in text'
  const broadcast = await bus.sendHumanMessage(id, body)
  check('Mid-message names stay in the body of a broadcast', !broadcast.to.length && broadcast.text === body)
  check('Broadcast wakes both bots before the first reply',
    events.filter(e => e.type === 'turn' && e.plan.message.seq === 1).length === 2 &&
    events.findLastIndex(e => e.type === 'turn' && e.plan.message.seq === 1) <
    events.findIndex(e => e.type === 'message' && e.message.seq === 2))
  check('Reviewer stays silent and only the coder reply is logged',
    events.some(e => e.type === 'no_reply' && e.botId === 'reviewer') &&
    store.readHistory(id).map(m => m.from).join() === 'human,coder')

  check('Missing bot header broadcasts to the other bot only',
    !store.readHistory(id)[1].to.length && events.some(e => e.type === 'route' && e.seq === 2 && e.targets.join() === 'reviewer'))
  const targeted = await bus.sendHumanMessage(id, '@coder：implement the parser')
  check('Leading address is stripped from the body', targeted.to.join() === 'coder' && targeted.text === 'implement the parser')
  await bus.sendHumanMessage(id, '@coder: run tests')
  const rows = store.readHistory(id)
  check('Replies to you and USER wake nobody and leave reviewer at #2',
    rows[3].text === 'Parser ready (turn 2).' && rows[5].text === 'I am coder, not @coder' &&
    rows[3].to.join() === 'human' && rows[5].to.join() === 'human' &&
    !events.some(e => e.type === 'route' && [4, 6].includes(e.seq)) &&
    store.getSession(id, 'reviewer')?.last_seq === 2)
  const stream = events.flatMap(e => e.type === 'delta' ? [e.chunk] : []).join('')
  check('Split headers and silence markers never reach the stream',
    stream === 'I can implement it.Parser ready (turn 2).I am coder, not @coder')
  const text = '@reviewer recap'
  const preview = bus.preview(id, 'reviewer', text)
  const explain = formatExplain(preview)
  check('Warm explain shows only the incoming frame and the #3..#6 gap',
    preview.sections.length === 0 && explain.includes('warm-resume') && explain.includes('yaji history --from 3 --to 6'))
  await bus.sendHumanMessage(id, text)
  const reply = store.readHistory(id, { from: 8, to: 8 })[0]
  check('Reviewer resolved yaji on child PATH and quoted the four missing lines',
    existsSync(join(store.home, 'runtime/bin/yaji')) &&
    events.some(e => e.type === 'history' && e.botId === 'reviewer' && e.from === 3 && e.to === 6) &&
    reply.from === 'reviewer' && rows.slice(2).every(m => reply.text.includes(`#${m.seq} “${m.text}”`)))
  await bus.sendHumanMessage(id, '@coder delegate')
  const history = store.readHistory(id)
  check('Explicit bot envelope wakes only reviewer, with continuous #seq and clean bodies',
    events.some(e => e.type === 'route' && e.seq === 10 && e.targets.join() === 'reviewer') &&
    history[9].to.join() === 'reviewer' && history[10].text === 'Looks good.' && history.length === 11 &&
    history.every((m, i) => m.seq === i + 1 && m.text !== 'NO_REPLY' && !/^to:/i.test(m.text)))
}
