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
  check('Bare yaji uses the physical cwd or --cwd and honors --dev',
    run(store, []).includes('雅集 · ' + cwd) &&
    run(store, ['--cwd', store.getSpace(b).cwd, '--dev']).includes('雅集 [dev] · ' + store.getSpace(b).cwd) &&
    !existsSync(join(store.home, 'lounge')))
  const guide = run(home, ['chat'])
  check('No executable gives guidance without entering an empty lounge',
    guide.includes('Install') && !guide.includes('雅集') && !home.listBots().length && home.getUser().trim().split('\n').length === 3)
  for (const name of ['pi', 'codex', 'agy']) {
    fake(name)
    const s = blank('with-' + name)
    const output = run(s, ['chat'])
    const lounge = physicalPath(join(s.home, 'lounge'))
    assert.deepEqual(s.listSpaces(), [spaceId(lounge)])
    assert.deepEqual(s.getRoster(spaceId(lounge)), ['muse'])
    const { harness, soul } = s.getBot('muse')
    assert.deepEqual({ ...harness }, {
      ...(name === 'agy' ? { adapter: 'acp', command: 'agy', extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'] }
        : { adapter: name }), model: '', effort: 'low', permission: 'full',
    })
    check('Lounge selects ' + name + ' offline with a conversational muse and concise banner',
      output.includes('雅集 · lounge') && output.includes('muse · 1-on-1') && !output.includes(lounge) &&
      !output.includes(cwd) && !!soul && s.getUser().trim().split('\n').length === 3 && !existsSync(marker))
  }
  const shared = blank('with-agy')
  const sid = spaceId(join(shared.home, 'lounge'))
  shared.setUser('My profile')
  shared.setBotFile('muse', 'SOUL.md', 'Personal companion')
  shared.setHarness('muse', { adapter: 'pi', model: 'keep' })
  const snapshot = () => readdirSync(shared.home, { recursive: true }).sort().map(name => {
    const path = join(shared.home, String(name))
    const stat = statSync(path)
    return [name, stat.mtimeMs, stat.isFile() && readFileSync(path, 'utf8')]
  })
  const before = snapshot()
  run(shared, ['chat'], '/exit\n', store.getSpace(b).cwd)
  assert.deepEqual(snapshot(), before)
  shared.setRoster(sid, [])
  run(shared, ['chat'])
  check('Returning from another directory preserves the profile and model and reuses muse',
    shared.getRoster(sid).join() === 'muse' && shared.getHarness('muse').model === 'keep' && shared.listSpaces().length === 1)
  shared.createBot('custom', { adapter: 'scripted', model: '' })
  shared.setRoster(sid, ['custom'])
  const custom = snapshot()
  assert.match(run(shared, ['chat']), /custom · 1-on-1/)
  assert.deepEqual(snapshot(), custom)
  shared.setRoster(sid, [])
  shared.setHarness('muse', { adapter: 'acp', command: 'unavailable', model: 'original' })
  run(shared, ['chat'])
  check('Unavailable muse falls back to a usable bot without changing the original',
    shared.getRoster(sid).join() === 'custom' && shared.getHarness('muse').model === 'original' && !existsSync(marker))
  shared.deleteBot('custom')
  assert.match(run(shared, ['chat']), /Install/)

  bot('one', [
    { match: 'fail now', fail: 'cannot complete' },
    { match: 'hold', delayMs: 2000, reply: 'stale' },
    { match: '', reply: '[[to: human]]\nreply {turn}' },
  ])
  bot('two', [{ match: '', reply: '[[to: human]]\nok' }])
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
