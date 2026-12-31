import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TurnRequest } from '../../src/core/types.ts'
import type { Scene } from '../runner.ts'

export default async function router({ space, host, bus, store, bot, events, check, root }: Scene) {
  const room = space('team')
  const other = space('other')
  const solo = space('solo')
  bot('coder', [
    { match: 'hold', delayMs: 2000, reply: '[[to: human]]\nstale' },
    { match: 'Interrupted in-flight turn', reply: '[[to: human]]\nresumed' },
    { match: 'delegate', reply: '[[to: qa]]\ncheck it' },
    { match: '', reply: 'NO_REPLY' },
  ])
  bot('qa', [
    { match: 'hold', delayMs: 180, reply: '[[to: human]]\nQA done' },
    { match: '', reply: 'NO_REPLY' },
  ])
  for (const sid of [room, other]) store.setRoster(sid, ['coder', 'qa'])
  store.setRoster(solo, ['coder'])
  const send = (text: string, interrupt = false) => bus.sendHumanMessage(room, text, { interrupt })
  const calls: TurnRequest[] = []
  host.registerHarness({
    name: 'picker',
    async sendTurn(req) {
      calls.push(req)
      const input = req.prompt.split('\nNEW: ').at(-1)!
      if (input === 'error') throw new Error('offline')
      if (input === 'slow' || input === 'timeout') await delay(1000, undefined, { signal: req.signal })
      if (input === 'first') await delay(100, undefined, { signal: req.signal })
      const output: Record<string, string> = {
        second: 'qa', invalid: 'missing', both: 'coder, qa,coder,missing', everyone: 'qa,all', empty: '',
        tagged: ' @coder ', mixed: 'qa， @AlL', uppercase: 'coder,ALL',
        prose: 'I recommend coder', multiline: 'coder\nreason',
      }
      return { sessionId: 'ignored', text: output[input] ?? 'coder' }
    },
  })
  const disabled = send('default')
  check('Disabled router preserves immediate broadcast without status', store.readHistory(room)[0].to.length === 0 &&
    !events.some(e => e.type === 'routing'))
  await disabled
  const config = { enabled: true, adapter: 'picker', model: 'tiny', effort: 'low' }
  store.setConfig({ router: config })
  const count = store.readHistory(room).length
  await assert.rejects(send('@coderfix test'), /Missing space after @coder/)
  await assert.rejects(send('@codre test'), {
    message: 'Unknown @codre — did you mean @coder? (start without @ to auto-route, or use @all to broadcast)',
  })
  await assert.rejects(bus.sendHumanMessage(solo, '@codre test'), {
    message: 'Unknown @codre — did you mean @coder? (or omit @ in 1-on-1 chat)',
  })
  check('Missing space and typo guards respect smart routing and 1-on-1 hints before selection or append',
    !calls.length && store.readHistory(room).length === count)
  await send('@coder delegate')
  await send('@all everyone')
  await assert.rejects(bus.sendHumanMessage(solo, '@coderfix'), {
    message: 'Missing space after @coder (use "@coder ..." or omit @coder in 1-on-1 chat)',
  })
  await bus.sendHumanMessage(solo, 'solo')
  check('Single chat, @bot, @all and bot relays bypass routing', !calls.length &&
    store.readHistory(room).some(m => m.from === 'coder' && m.to.join() === 'qa') &&
    store.readHistory(room).at(-1)?.to.length === 0)
  const image = join(root, 'probe.png')
  writeFileSync(image, 'hidden payload')
  store.setBotFile('coder', 'SOUL.md', 'implement ' + '文'.repeat(900))
  store.setBotFile('qa', 'SOUL.md', 'test ' + '测'.repeat(900))
  const selected = await bus.sendHumanMessage(room, '修复'.repeat(130), { attachments: [image] })
  const [req] = calls
  check('Router sends only a bounded prompt, no file contents, tools, saved session or business cwd',
    !req.sessionId && req.cwd === join(store.home, 'runtime', 'router') && req.config.permission === 'default' &&
    req.config.model === 'tiny' && !req.attachments.length && Buffer.byteLength(req.prompt) < 2048 &&
    ['probe.png', 'implement', 'test', 'delegate', '修复'].every(s => req.prompt.includes(s)) &&
    !req.prompt.includes(root) && !req.prompt.includes('hidden payload'))
  const turn = events.findLast(e => e.type === 'turn')
  check('Recipient is persisted before dispatch without an unmentioned hint or router session',
    selected?.to.join() === 'coder' && store.readHistory(room).at(-1)?.to.join() === 'coder' &&
    turn?.type === 'turn' && !turn.plan.request.prompt.includes('Unmentioned:') && !store.getSession(room, 'router'))
  const first = send('first')
  const second = send('second')
  const direct = send('@qa direct')
  check('Direct messages bypass an active selector', bus.busy && store.readHistory(room).at(-1)?.text === 'direct')
  const [a, b] = await Promise.all([first, second, direct])
  check('Consecutive routed messages commit in order and later selection sees prior context',
    a && b && a.seq + 1 === b.seq && a.to.join() === 'coder' && b.to.join() === 'qa' &&
    calls.at(-1)?.prompt.includes('human -> coder: first'))
  const before = store.readHistory(room).length
  const media = join(store.spaceDir(room), 'media')
  const pending = [send('slow'), bus.sendHumanMessage(room, 'queued', { attachments: [image] })]
  const parallel = bus.sendHumanMessage(other, 'parallel')
  bus.interrupt(undefined, { spaceId: room })
  assert.deepEqual(await Promise.all(pending), [undefined, undefined])
  check('Stop cancels active and queued selection without staging media or affecting other spaces',
    (await parallel)?.to.join() === 'coder' && store.readHistory(room).length === before &&
    readdirSync(media).length === 1 && !bus.busy)
  check('Valid IDs are filtered and deduplicated', (await send('both'))?.to.join() === 'coder,qa')
  check('A leading @ still selects only the named bot', (await send('tagged'))?.to.join() === 'coder')
  check('ALL and @AlL override individual recipients',
    (await send('uppercase'))?.to.length === 0 && (await send('mixed'))?.to.length === 0)
  const hold = send('@coder @qa hold')
  await Promise.all([hold, send('urgent', true)])
  const history = store.readHistory(room)
  check('Unaddressed /now stops only the selected bot',
    events.flatMap(e => e.type === 'interrupted' ? [e.botId] : []).join() === 'coder' &&
    history.some(m => m.text === 'QA done') && history.some(m => m.text === 'resumed') && !history.some(m => m.text === 'stale'))
  store.setConfig({ router: { ...config, timeout_ms: 35 } })
  for (const text of ['everyone', 'empty', 'invalid', 'prose', 'multiline', 'error', 'timeout']) {
    const result = await send(text)
    assert.deepEqual(result?.to, [])
    assert(events.some(e => e.type === 'route' && e.spaceId === room && e.seq === result?.seq && e.targets.length === 2))
  }
  const statuses = events.filter(e => e.type === 'routing')
  check('All, empty, unknown names, errors and timeout broadcast and clear status',
    calls.at(-1)?.signal.aborted && !bus.busy && statuses.length > 0 &&
    statuses.filter(e => e.active).length === statuses.filter(e => !e.active).length)
  const doctor = () => spawnSync(process.execPath, [resolve(import.meta.dirname, '../../src/cli.ts'), 'doctor'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' },
  })
  const completed = statuses.filter(e => !e.active && e.spaceId === room)
  check('Debug events distinguish selection, broadcast, invalid replies, errors, timeout and cancellation',
    completed.every(e => e.ms !== undefined && e.ms >= 0) &&
    completed.some(e => e.targets?.join() === 'coder,qa' && !e.fallback) &&
    completed.some(e => e.targets?.length === 0 && !e.fallback) &&
    completed.some(e => e.fallback === 'Invalid recipients') &&
    completed.some(e => e.fallback === 'offline') && completed.at(-1)?.fallback === 'TimeoutError' &&
    completed.some(e => !e.targets && !e.fallback))
  const acp = { ...config, adapter: 'acp', command: process.execPath }
  store.createBot('local', acp)
  store.setConfig({ router: acp })
  const ok = doctor()
  store.setConfig({ router: { ...acp, command: 'missing-router-cli' } })
  const bad = doctor()
  store.setConfig({ router: { ...acp, enabled: false } })
  check('Doctor checks active router backend and ignores disabled router',
    ok.status === 0 && ok.stdout.includes('Router: on') && bad.status === 1 &&
    bad.stderr.includes('missing-router-cli') && doctor().stdout.includes('Router: off'))
  store.setConfig({ router: { ...config, timeout_ms: -1 } })
  assert.throws(() => store.getConfig(), /router.timeout_ms/)
}
