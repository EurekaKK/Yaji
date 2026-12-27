import { formatExplain } from '../../src/core/context.ts'
import type { Scene } from '../runner.ts'

export default async function routing({ bot, space, store, bus, events, log, check }: Scene) {
  log('setup', 'Fresh directory · @coder + @reviewer · no project')
  const id = space('work')
  bot('coder', [
    { match: 'Build', reply: 'I can implement it.' },
    { match: 'parser', reply: 'Parser ready (turn {turn}).' },
    { match: 'tests', reply: 'All tests pass.' },
  ])
  bot('reviewer', [{ match: 'recap', reply: 'Reviewed {history}' }])
  store.setRoster(id, ['coder', 'reviewer'])

  const cold = formatExplain(bus.preview(id, 'coder', 'Build a CLI'))
  check('Cold explain includes SOUL, history contract and unmentioned hint',
    ['cold-start', 'SOUL.md', 'yaji history --from A', 'Unmentioned:', 'NO_REPLY'].every(s => cold.includes(s)))
  await bus.sendHumanMessage(id, 'Build a CLI')
  check('Broadcast wakes both bots before the first reply',
    events.filter(e => e.type === 'turn' && e.plan.message.seq === 1).length === 2 &&
    events.findLastIndex(e => e.type === 'turn' && e.plan.message.seq === 1) <
    events.findIndex(e => e.type === 'message' && e.message.seq === 2))
  check('Reviewer stays silent and only the coder reply is logged',
    events.some(e => e.type === 'no_reply' && e.botId === 'reviewer') &&
    store.readHistory(id).map(m => m.from).join() === 'human,coder')

  // Without the fuse, unaddressed bot replies also wake the reviewer.
  const config = store.getConfig()
  log('config', 'max_auto_turns = 1 · pause cascades for two targeted exchanges')
  store.setConfig({ ...config, max_auto_turns: 1 })
  await bus.sendHumanMessage(id, '@coder implement the parser')
  await bus.sendHumanMessage(id, '@coder run tests')
  store.setConfig(config)
  log('config', 'Restore automatic replies')
  const rows = store.readHistory(id)
  check('Two targeted turns reuse state and leave the reviewer at #2',
    rows[3].text === 'Parser ready (turn 2).' && rows[5].text === 'All tests pass.' &&
    store.getSession(id, 'reviewer')?.last_seq === 2)
  const text = '@reviewer recap'
  const preview = bus.preview(id, 'reviewer', text)
  const explain = formatExplain(preview)
  check('Warm explain shows only the incoming frame and the #3..#6 gap',
    preview.sections.length === 0 && explain.includes('warm-resume') && explain.includes('yaji history --from 3 --to 6'))
  await bus.sendHumanMessage(id, text)
  const reply = store.readHistory(id, { from: 8, to: 8 })[0]
  check('Reviewer pulled the exact range via CLI and quoted the four missing lines',
    events.some(e => e.type === 'history' && e.botId === 'reviewer' && e.from === 3 && e.to === 6) &&
    reply.from === 'reviewer' && rows.slice(2).every(m => reply.text.includes(`#${m.seq} “${m.text}”`)))
  const history = store.readHistory(id)
  check('Quoted @coder triggers a real cascade with continuous #seq and no NO_REPLY records',
    history[8].from === 'coder' && history.every((m, i) => m.seq === i + 1 && m.text !== 'NO_REPLY'))
}
