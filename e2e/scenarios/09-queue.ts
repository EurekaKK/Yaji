import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Scene } from '../runner.ts'

export default async function queue({ store, bot, space, bus, events, check, log }: Scene) {
  log('setup', 'Parallel work · targeted human input · coalesced follow-up · cross-process interrupt')
  const id = space('work')
  bot('coder', [
    { match: 'parallel', delayMs: 180, reply: '[[to: reviewer]]\nstale relay' },
    { match: 'first note', reply: '[[to: human]]\nnotes received' },
    { match: 'draft', chunks: ['writing'], delayMs: 3000, reply: '[[to: human]]\nunfinished' },
    { match: 'Interrupted in-flight turn', reply: '[[to: human]]\nanchor received' },
    { match: 'later', reply: '[[to: human]]\nno anchor' },
  ])
  bot('qa', [
    { match: 'parallel', delayMs: 150, reply: '[[to: reviewer]]\nlive relay' },
    { match: 'draft', delayMs: 550, reply: '[[to: human]]\nQA finished' },
  ])
  bot('reviewer', [{ match: '', reply: '[[to: human]]\nreviewed' }])
  store.setRoster(id, ['coder', 'qa', 'reviewer'])
  const send = (s: string, interrupt = false) => bus.sendHumanMessage(id, s, { interrupt })
  const turns = (name: string) => events.flatMap(e => e.type === 'turn' && e.plan.botId === name ? [e.plan] : [])
  const parallel = send('@coder@qa parallel')
  const first = send('@coder first note')
  const second = bus.sendHumanMessage(id, '@coder second note', { attachments: [resolve(import.meta.dirname, '../fixtures/tiny.png')] })
  check('Human frames commit immediately while the first turn is busy',
    store.readHistory(id).length === 3 && turns('coder').length === 1)
  await Promise.all([parallel, first, second])
  const [, batch] = turns('coder')
  check('Two queued messages make one ordered prompt with attachments and clear the count',
    turns('coder').length === 2 && batch.request.attachments.length === 1 &&
    /#2 .*first note\n\[#3 .*second note\nAttachment: /.test(batch.request.prompt) &&
    !batch.request.prompt.includes('Gap:') && store.getSession(id, 'coder')?.last_seq === 3 &&
    events.flatMap(e => e.type === 'queue' && e.botId === 'coder' ? [e.count] : []).join() === '1,2,0')
  check('Stale sender still commits but only the unaffected QA relay reaches reviewer',
    store.readHistory(id).some(m => m.text === 'stale relay') && turns('reviewer').length === 1 &&
    turns('reviewer')[0].message.text === 'live relay')

  const draft = send('@coder@qa draft')
  const old = turns('coder').at(-1)!
  const now = send('@coder改方向', true)
  await Promise.all([draft, now])
  const priority = turns('coder').at(-1)!
  check('Targeted interrupt keeps the session and injects exactly the interrupted sequence',
    priority.request.prompt.startsWith(`[Interrupted in-flight turn on #${old.message.seq} by human.`) &&
    priority.request.sessionId === batch.request.sessionId && store.readHistory(id).some(m => m.text === 'QA finished') &&
    !store.readHistory(id).some(m => m.text === 'unfinished') &&
    events.flatMap(e => e.type === 'interrupted' ? [e.botId] : []).join() === 'coder')
  await send('@coder later')
  assert.equal(store.readHistory(id).at(-1)?.text, 'no anchor')
  const stopped = [send('@coder draft'), send('@coder later')]
  const count = turns('coder').length
  bus.interrupt(['coder'])
  await Promise.all(stopped)
  check('Stop cancels the backlog and leaves no busy session', !bus.busy && turns('coder').length === count)
  await send('@coder later')
  check('A new request after /stop has no resume hint', store.readHistory(id).at(-1)?.text === 'no anchor')
  const cancelled = send('@coder draft')
  bus.interrupt()
  await cancelled
  await send('@coder later')
  check('A new request after Ctrl+C has no resume hint', store.readHistory(id).at(-1)?.text === 'no anchor')

  const broadcast = space('broadcast')
  store.setRoster(broadcast, ['coder', 'qa', 'reviewer'])
  const both = bus.sendHumanMessage(broadcast, '@coder@qa draft')
  const all = bus.sendHumanMessage(broadcast, '改方向', { interrupt: true })
  await Promise.all([both, all])
  check('Room-wide /now anchors both active bots and leaves the idle recipient unmarked',
    ['coder', 'qa', 'reviewer'].every(name =>
      turns(name).at(-1)!.request.prompt.startsWith('[Interrupted in-flight turn on #1') === (name !== 'reviewer')))

  const other = space('cli')
  store.setRoster(other, ['coder', 'qa'])
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const options = { cwd: store.getSpace(other).cwd, env: { ...process.env, YAJI_HOME: store.home }, timeout: 8000 }
  function start(...args: string[]) {
    const child = spawn(process.execPath, [cli, 'send', ...args], options)
    const closed = once(child, 'close')
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => { output += data })
    return { child, closed, output: () => output }
  }
  const oldCli = start('@coder@qa draft')
  try {
    const deadline = Date.now() + 4000
    while (!oldCli.output().includes('writing') || !oldCli.output().includes('QA finished')) {
      if (Date.now() > deadline) throw new Error(oldCli.output())
      await delay(5)
    }
    const urgent = start('--interrupt', '@coder插队')
    const results = await Promise.all([oldCli.closed, urgent.closed])
    check('Separate send --interrupt processes hand off only coder and remove temporary signals',
      results.every(([code]) => code === 0) && oldCli.output().includes('coder interrupted') &&
      urgent.output().includes('anchor received') && store.readHistory(other).some(m => m.text === 'QA finished') &&
      !readdirSync(store.spaceDir(other)).some(name => name.startsWith('.send-')))
  } finally {
    if (oldCli.child.exitCode === null) oldCli.child.kill()
  }
}
