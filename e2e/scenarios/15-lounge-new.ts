import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { physicalPath, spaceId, Store } from '../../src/core/store.ts'
import type { Scene } from '../runner.ts'

export default async function loungeNew({ space, bot, root, store, bus, check, events }: Scene) {
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const a = space('work A')
  const b = space('work B')
  const cwd = store.getSpace(a).cwd
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const marker = join(root, 'launched')
  const fake = (name: string) =>
    writeFileSync(join(bin, name), '#!/bin/sh\necho ran >> "' + marker + '"\n', { mode: 0o755 })
  const blank = (name: string) => new Store(join(root, name), { initialize: false })
  const run = (s: Store, args: string[], input = '/exit\n', dir = cwd, code = 0) => {
    const r = spawnSync(process.execPath, [cli, ...args], {
      input, cwd: dir, timeout: 5000, encoding: 'utf8',
      env: { ...process.env, PATH: bin, YAJI_HOME: s.home, YAJI_CHANNEL: 'prod', YAJI_RELOADED: '0',
        YAJI_SUPERVISED: '0', YAJI_DREAM_DELAY_MS: '60000', NO_COLOR: '1' },
    })
    assert.equal(r.status, code, r.stderr || r.stdout)
    return code ? r.stderr : r.stdout
  }
  const home = blank('empty')
  check('Help and rejected chat --cwd do not create a home',
    run(home, ['-h']).includes('yaji chat') && run(home, ['--help']).includes('--fresh') &&
    run(home, ['chat', '--cwd', cwd], '', cwd, 1).includes('use "yaji --cwd <dir>"') && !existsSync(home.home))

  // Onboarding gate: uninitialized home cannot enter chat or bare yaji in non-TTY mode.
  const uninitChat = run(home, ['chat'], '', cwd, 1)
  const uninitDir = run(home, ['--cwd', cwd], '', cwd, 1)
  check('Uninitialized home blocks both yaji chat and bare yaji until yaji init is completed',
    uninitChat.includes('yaji init') && uninitDir.includes('yaji init') && !home.listSpaces().length)

  // Initialize via yaji init for each CLI and verify lounge & new directory spaces seed default_bot.
  for (const name of ['pi', 'codex', 'agy']) {
    fake(name)
    const s = blank('with-' + name)
    run(s, ['init'])
    const defId = s.getDefaultBotId()!
    assert.match(defId, /^b_[0-9a-f]{8}$/)
    const output = run(s, ['chat'])
    const lounge = physicalPath(join(s.home, 'lounge'))
    assert.deepEqual(s.listSpaces(), [spaceId(lounge)])
    assert.deepEqual(s.getRoster(spaceId(lounge)), [defId])
    const { harness, soul, name: botName } = s.getBot(defId)
    assert.equal(botName, 'muse')
    assert.deepEqual({ ...harness }, {
      ...(name === 'agy' ? { adapter: 'acp', command: 'agy', extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'] }
        : { adapter: name }), model: '', permission: 'full',
    })
    check('After init (' + name + '), lounge seeds default bot muse with concise banner and no binary execution',
      output.includes('雅集 · lounge') && output.includes('muse · 1-on-1') && !output.includes(lounge) &&
      !output.includes(cwd) && !!soul && s.getUser().trim().split('\n').length === 3 && !existsSync(marker))
  }

  const shared = blank('with-agy')
  const museId = shared.getDefaultBotId()!
  const sid = spaceId(join(shared.home, 'lounge'))
  shared.setUser('My profile')
  shared.setBotFile(museId, 'SOUL.md', 'Personal companion')
  shared.setHarness(museId, { adapter: 'pi', model: 'keep' })
  const snapshot = () => readdirSync(shared.home, { recursive: true }).sort().map(name => {
    const path = join(shared.home, String(name))
    const stat = statSync(path)
    return [name, stat.mtimeMs, stat.isFile() && readFileSync(path, 'utf8')]
  })
  const before = snapshot()
  run(shared, ['chat'], '/exit\n', store.getSpace(b).cwd)
  assert.deepEqual(snapshot(), before)
  // Opening a brand-new directory space also seeds default_bot automatically!
  const freshDir = join(root, 'fresh-dir')
  mkdirSync(freshDir)
  const dirOut = run(shared, ['--cwd', freshDir])
  check('Returning to lounge preserves files; opening a brand-new directory auto-seeds default_bot',
    dirOut.includes('雅集 · ' + physicalPath(freshDir)) && dirOut.includes('muse · 1-on-1') &&
    shared.getRoster(spaceId(freshDir)).join() === museId && shared.getHarness(museId).model === 'keep')

  // Explicit empty roster stays empty (no ghost resurrection).
  shared.setRoster(sid, [])
  const emptyLoungeOut = run(shared, ['chat'])
  check('Explicitly cleared lounge roster stays empty on reopen',
    emptyLoungeOut.includes('[empty]') && shared.getRoster(sid).length === 0)

  const customId = shared.createBot('custom', { adapter: 'scripted', model: '' })
  shared.setRoster(sid, [customId])
  const custom = snapshot()
  assert.match(run(shared, ['chat']), /custom · 1-on-1/)
  assert.deepEqual(snapshot(), custom)

  bot('one', [
    { match: 'fail now', fail: 'cannot complete' },
    { match: 'hold', delayMs: 2000, reply: 'stale' },
    { match: '', reply: '[[to: human]]\nreply {turn}' },
  ])
  bot('two', [{ match: '', reply: '[[to: human]]\nok' }])
  check('Bare yaji uses physical cwd or --cwd and honors --dev when initialized',
    run(store, []).includes('雅集 · ' + cwd) &&
    run(store, ['--cwd', store.getSpace(b).cwd, '--dev']).includes('雅集 [dev] · ' + store.getSpace(b).cwd) &&
    !existsSync(join(store.home, 'lounge')))
  store.setRoster(a, ['one', 'two'])
  store.setUser('Retain my profile')
  const send = (text: string) => bus.sendHumanMessage(a, '@one ' + text)
  const preview = () => bus.preview(a, 'one', 'next')
  await send('old topic sentinel')
  const old = store.getSession(a, 'one')!
  const history = readFileSync(store.chatPath(a))
  const fresh = run(store, [], '/new @one\n/explain one\n/history\n/exit\n')
  check('Chat /new preserves history, suppresses it in explain and retains long-term memory',
    fresh.includes('New topic for one') && fresh.includes('cold-start · new topic after #2') &&
    fresh.includes('Retain my profile') && !fresh.includes('Recent chat') && fresh.includes('old topic sentinel') &&
    history.equals(readFileSync(store.chatPath(a))) && !store.getSession(a, 'one'))
  await assert.rejects(send('fail now'), /cannot complete/)
  const hold = send('hold')
  bus.interrupt(['one'], { spaceId: a })
  await hold
  check('Failure and interruption preserve the boundary and only newer messages enter context',
    store.getSessions(a).fresh?.one === 2 && preview().reason === 'new topic after #2' &&
    preview().request.systemContext?.includes('fail now') && !preview().request.systemContext?.includes('old topic sentinel') &&
    events.some(e => e.type === 'interrupted'))
  await send('resume new topic')
  const next = store.getSession(a, 'one')!
  check('Only a successful new session consumes the anchor', !store.getSessions(a).fresh &&
    next.session_id !== old.session_id && preview().mode === 'warm-resume' && preview().request.sessionId === next.session_id)
  run(store, ['reset', '--fresh'])
  const anchor = store.nextSeq(a) - 1
  assert.deepEqual({ ...store.getSessions(a).fresh }, { one: anchor, two: anchor })
  await send('second fresh')
  check('First turn after reset --fresh gets no prior chat and leaves peer anchor intact',
    !events.findLast(e => e.type === 'turn')?.plan.sections.some(s => s.name === 'Recent chat') &&
    store.getSessions(a).fresh?.two === anchor && !store.getSessions(a).fresh?.one)
  run(store, ['reset', '--fresh', '--bot', 'one'])
  run(store, [], '/reset one\n/exit\n')
  check('Ordinary /reset restores anchored handoff including the old topic',
    preview().mode === 'handoff' && preview().request.systemContext?.includes('old topic sentinel') &&
    store.getSessions(a).fresh?.two === anchor)
  run(store, ['bot', 'rm', 'two'])
  check('Bot removal cleans the last fresh marker without deleting history',
    !store.getSessions(a).fresh && store.readHistory(a)[0].text === 'old topic sentinel')

  // A separate CLI cannot abort the other process's local AbortController.
  store.setRoster(b, ['one'])
  const inFlight = bus.sendHumanMessage(b, 'old in-flight topic')
  run(store, ['reset', '--fresh', '--cwd', store.getSpace(b).cwd])
  await inFlight
  check('A late completion cannot publish an old reply or overwrite an external fresh reset',
    store.readHistory(b).length === 1 && bus.preview(b, 'one', 'next').reason === 'new topic after #1')
}
