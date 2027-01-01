import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Scene } from '../runner.ts'

export default async function routeA({ bot, space, store, bus, root, events, check }: Scene) {
  const sid = space('work')
  const taste = join(store.botDir('coder'), 'taste.md')
  bot('coder', [
    { match: 'own write', write: { [taste]: 'own note' }, reply: 'done' },
    { match: 'slow', delayMs: 500, chunks: ['working'], reply: 'turn {turn}' },
    { match: 'fail here', fail: 'example failure' },
    { match: '', reply: 'turn {turn}' },
  ])
  store.setRoster(sid, ['coder'])
  store.createProject('old', 'A preexisting project')
  const send = (text: string) => bus.sendHumanMessage(sid, text)
  const preview = () => bus.preview(sid, 'coder', 'next').request.prompt
  await send('own write')
  const first = store.getSession(sid, 'coder')!
  check('A bot does not get notified about its own write', !preview().includes('updated:'))
  const sameMs = (Date.parse(first.updated_at) + 0.5) / 1000
  utimesSync(taste, sameMs, sameMs)
  check('Sub-millisecond precision does not flag a same-millisecond write', !preview().includes('[Context updated:'))
  await delay(10)
  store.setUser('private profile')
  store.setBotFile('coder', 'SOUL.md', 'private role')
  store.setBotFile('coder', 'taste.md', 'private taste')
  store.setBotFile('coder', 'skills/test/SKILL.md', '# Run tests\nprivate body')
  const external = join(root, 'linked.md')
  writeFileSync(external, '# Linked summary\nprivate body')
  symlinkSync(external, join(store.botDir('coder'), 'skills', 'link.md'))
  store.linkProject(sid, 'old')
  const hint = preview()
  check('Warm context names changed files, progressive skill summaries and newly linked old files',
    ['[Context updated: USER.md (', 'SOUL.md (', 'taste.md (', '[Skills updated:', 'Linked summary', 'Run tests',
      '[Project changed: none -> old', join(store.projectDir('old'), 'project.md')].every(s => hint.includes(s)) &&
      !hint.includes('private') && preview().split('\n').slice(1).join() === hint.split('\n').slice(1).join())
  await send('next')
  check('Hints are consumed once on success without changing session', !/updated:|Project changed:/.test(preview()) &&
    store.getSession(sid, 'coder')?.session_id === first.session_id)
  await delay(10)
  writeFileSync(external, '# New summary')
  store.linkProject(sid)
  await assert.rejects(send('fail here'), /example failure/)
  check('Symlink target edits and unlink survive failed turns', preview().includes('New summary') &&
    preview().includes('[Project changed: old -> none]'))
  await send('again')
  rmSync(external)
  store.setBotFile('coder', 'skills/test/SKILL.md', null)
  check('Removing nested and linked skills clears the stale index', preview().includes('[Skills updated: none]'))

  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const empty = join(root, 'empty')
  const cwd = store.getSpace(sid).cwd
  const env = { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' }
  function doctor(home: string) {
    return spawnSync(process.execPath, [cli, 'doctor', '--cwd', cwd], {
      cwd: root, env: { ...env, PATH: bin, YAJI_HOME: home }, encoding: 'utf8', timeout: 3000,
    })
  }
  check('Doctor fails without a CLI and creates no home', doctor(empty).status === 1 && !existsSync(empty))
  const marker = join(root, 'ran')
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 })
  const revId = store.createBot('reviewer', { adapter: 'acp', command: 'agy', model: '' })
  writeFileSync(join(store.home, 'plugins', 'bad.mjs'), 'throw new Error("loaded plugin")')
  const healthy = doctor(store.home)
  check('Doctor inspects the requested room, PATH and ACP without launching binaries or plugins',
    healthy.status === 0 && [sid, 'Roster: coder', 'acp/agy · OK', 'current:', 'prev:', 'YAJI_HOME='].every(s => healthy.stdout.includes(s)) &&
    !existsSync(marker))
  store.setHarness(revId, { adapter: 'acp', command: 'missing-cli', model: '' })
  const broken = doctor(store.home)
  check('Doctor reports missing backend outside current roster', broken.status === 1 && broken.stderr.includes('missing-cli'))
  const customAcp = join(root, 'custom-acp')
  writeFileSync(customAcp, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  store.setHarness(revId, { adapter: 'acp', command: customAcp, model: '' })
  const customOnly = spawnSync(process.execPath, [cli, 'doctor', '--cwd', cwd], {
    cwd: root, env: { ...env, PATH: join(root, 'empty-path'), YAJI_HOME: store.home }, encoding: 'utf8', timeout: 3000,
  })
  check('Doctor passes when a custom absolute-path ACP backend is configured without standard CLIs on PATH',
    customOnly.status === 0 && customOnly.stdout.includes(`acp/${customAcp} · OK`))
  rmSync(join(store.home, 'plugins', 'bad.mjs'))

  const room = space('race')
  store.setRoster(room, ['coder'])
  const path = join(store.spaceDir(room), '.turn-coder.lock')
  const options = { cwd: store.getSpace(room).cwd, env, timeout: 5000 }
  const terminated = spawn(process.execPath, [cli, 'send', 'slow'], options)
  const termClosed = once(terminated, 'close')
  try {
    const [chunk] = await once(terminated.stdout, 'data', { signal: AbortSignal.timeout(3000) })
    assert.match(chunk.toString(), /coder/)
    terminated.kill('SIGTERM')
    const [termCode] = await termClosed
    const leftover = readdirSync(store.spaceDir(room)).filter(name => name.startsWith('.turn-') || name.startsWith('.send-'))
    check('SIGTERM on yaji send exits 143 and cleans up turn lock and signal marker',
      termCode === 143 && !leftover.length)
  } finally {
    if (terminated.exitCode === null) terminated.kill('SIGKILL')
  }
  const child = spawn(process.execPath, [cli, 'send', 'slow'], options)
  const closed = once(child, 'close')
  try {
    const [chunk] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) })
    assert.match(chunk.toString(), /coder/)
    const owner = readFileSync(path, 'utf8')
    const waiting = bus.sendHumanMessage(room, 'cancel waiter')
    bus.interrupt(['coder'], { spaceId: room })
    await waiting
    check('Cancelling a waiter leaves the other process untouched', readFileSync(path, 'utf8') === owner &&
      events.at(-1)?.type === 'interrupted')
    const second = spawnSync(process.execPath, [cli, 'send', 'later'], { ...options, encoding: 'utf8' })
    assert.equal(second.status, 0, second.stderr)
    assert.equal((await closed)[0], 0)
    check('Two CLI processes share one session and re-read its pointer after waiting',
      store.readHistory(room).filter(m => m.from === 'coder').map(m => m.text).join() === 'turn 1,turn 2' &&
      !existsSync(path))
  } finally {
    if (child.exitCode === null) child.kill()
  }
  const record = (pid: number) => JSON.stringify({ pid, token: 'prior', ts: new Date().toISOString() })
  writeFileSync(path, record(process.pid))
  const blocked = bus.compact(room, 'coder')
  bus.interrupt(['coder'], { spaceId: room })
  check('Compact can be interrupted during lock contention', await blocked === 'coder interrupted' && !bus.busy)
  const compact = spawnSync(process.execPath, [cli, 'compact', '--bot', 'coder'], {
    ...options, env: { ...env, YAJI_LOCK_TIMEOUT_MS: '60' }, encoding: 'utf8',
  })
  check('Compact times out without touching the holder or original session',
    compact.status === 1 && compact.stderr.includes('Timed out waiting for coder') && !!store.getSession(room, 'coder') &&
    JSON.parse(readFileSync(path, 'utf8')).token === 'prior')
  writeFileSync(path, record(child.pid!))
  await bus.sendHumanMessage(room, 'recover')
  check('A dead owner is reclaimed and the original session continues',
    !existsSync(path) && store.readHistory(room).at(-1)?.text === 'turn 3')
  const running = bus.sendHumanMessage(room, 'final')
  const replacement = record(process.pid)
  writeFileSync(path, replacement)
  await running
  check('Release never unlinks a different owner’s token', readFileSync(path, 'utf8') === replacement)
  rmSync(path)
}
