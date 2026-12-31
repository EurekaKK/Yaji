import { formatExplain } from '../../src/core/context.ts'
import type { Scene } from '../runner.ts'

export default async function interrupt({ bot, space, store, bus, host, events, log, check }: Scene) {
  log('setup', 'One bot · stream → interrupt → switch model → reset')
  const id = space('work')
  bot('coder', [
    { match: 'start', reply: '[[to: human]]\nReady.' },
    { match: 'slow', chunks: ['[[to: human]]\nworker {pid}', 'too late'], delayMs: 2000, reply: '[[to: human]]\nIncomplete draft' },
    { match: 'priority', reply: '[[to: human]]\nPriority accepted (turn {turn}).' },
    { match: 'continue', requires: ['Priority accepted', 'Through #5'], reply: '[[to: human]]\nResumed the priority task.' },
    { match: 'reset', requires: ['Resumed the priority task.', 'Through #7'], reply: '[[to: human]]\nContext restored.' },
  ])
  store.setRoster(id, ['coder'])
  await bus.sendHumanMessage(id, '@coder start')
  const original = store.getSession(id, 'coder')!
  const first = Promise.withResolvers<string>()
  host.onMessage(event => {
    if (event.type === 'delta') first.resolve(event.chunk)
  })
  const slow = bus.sendHumanMessage(id, '@coder slow draft')
  const chunk = await Promise.race([first.promise, slow.then(() => { throw new Error('No streaming delta') })])
  log('stream', chunk + ' … interrupt now', 33)
  const priority = bus.sendHumanMessage(id, '@coder priority fix', { interrupt: true })
  await Promise.all([slow, priority])
  const pid = Number(chunk.split(' ')[1])
  let stopped = false
  try { process.kill(pid, 0) } catch (error) { stopped = (error as NodeJS.ErrnoException).code === 'ESRCH' }
  check('Streaming child exited and no partial result reached the log',
    stopped && events.some(e => e.type === 'interrupted') &&
    !events.some(e => e.type === 'delta' && e.chunk === 'too late') && !store.readHistory(id, { query: 'Incomplete' }).length)
  const rows = store.readHistory(id)
  check('Human gets the next #seq and the interrupted turn never advanced the session',
    rows[3].from === 'human' && rows[4].text === 'Priority accepted (turn 2).' &&
    store.getSession(id, 'coder')?.session_id === original.session_id)

  store.setHarness('coder', { ...store.getHarness('coder'), model: 'v2' })
  const explain = formatExplain(bus.preview(id, 'coder', '@coder continue'))
  check('Explain names the drift, anchored chat window and history command',
    ['handoff', 'scripted/v1 -> scripted/v2', 'Through #5', 'Recent chat', 'yaji history'].every(s => explain.includes(s)))
  await bus.sendHumanMessage(id, '@coder continue')
  const switched = store.getSession(id, 'coder')!
  check('New session actually read the previous priority task',
    switched.session_id !== original.session_id && store.readHistory(id, { limit: 1 })[0].text === 'Resumed the priority task.')

  store.resetSession(id, 'coder')
  check('Explicit reset clears the pointer and schedules a handoff',
    !store.getSession(id, 'coder') && bus.preview(id, 'coder', '@coder reset').mode === 'handoff')
  await bus.sendHumanMessage(id, '@coder reset')
  check('Fresh child continued from #7 after reset', store.getSession(id, 'coder')?.session_id !== switched.session_id &&
    store.readHistory(id, { limit: 1 })[0].text === 'Context restored.')
}
