import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runDream, scheduleDreams } from '../../src/plugins/memory-dream.ts'
import type { Scene } from '../runner.ts'

const terminal = `
  Object.assign(process.stdin, { isTTY: true, setRawMode() {} })
  Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 })
`

async function waitUntil(label: string, ready: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await delay(10)
  }
}

export default async function dreaming(scene: Scene) {
  const { bot, space, store, bus, check, log } = scene
  log('setup', 'Two spaces · one global taste file · isolated dream turn')
  const a = space('alpha')
  const b = space('beta')
  const path = join(store.botDir('coder'), 'taste.md')
  const polished = 'Prefer focused regression tests that reproduce the bug.'
  const messy = 'Add tests.\nAdd tests.\nAlpha uses port 3111.\n'
  bot('coder', [
    {
      match: 'Dream:', requires: [
        'Keep answers short.', 'You are coder.', 'Testing skill', messy,
        '[alpha #1 | human -> coder] Cover the parser', '[beta #1 | human -> coder] Reproduce the bug',
      ],
      write: { [path]: polished }, reply: 'Merged duplicate guidance and removed the local port.',
    },
    { match: 'Cover the parser', reply: '[[to: human]]\nAdded a regression test.' },
  ])
  store.setUser('Keep answers short.')
  store.setBotFile('coder', 'skills/testing.md', 'Testing skill')
  store.setBotFile('coder', 'taste.md', messy)
  store.setRoster(a, ['coder'])
  store.setRoster(b, ['coder'])
  check('No background dream or bookmark on an empty room',
    !(await runDream(scene, { scheduled: true })).length && !store.getDreams().bots.coder)
  await bus.sendHumanMessage(a, '@coder Cover the parser')
  await bus.sendHumanMessage(b, 'Reproduce the bug')
  check('Space A has an active session', store.getSession(a, 'coder')?.session_id)
  const files = [a, b].flatMap(id => [store.chatPath(id), join(store.spaceDir(id), 'sessions.toml')])
  const before = files.map(file => readFileSync(file))
  const [event] = await runDream(scene, { botId: 'coder', force: true })
  check('Worker recognized both histories, profile, skill and messy taste', store.getBot('coder').taste === polished + '\n')
  check('Notify diff captures duplicate removal, project pruning and the replacement',
    event.mode === 'notify' && event.diff.filter(line => line === '- Add tests.').length === 2 &&
    event.diff.includes('- Alpha uses port 3111.') && event.diff.includes('+ ' + polished))
  check('Both chat logs and session files remain byte-identical',
    files.every((file, i) => readFileSync(file).equals(before[i])))
  const at = store.getDreams().bots.coder.last_dream_at
  const { last_summary, last_changed } = store.getDreams().bots.coder
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const env = { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0', YAJI_RELOADED: '0' }
  const profile = execFileSync(process.execPath, [cli, 'bot', 'show', 'coder'], { env, encoding: 'utf8' })
  check('Dream status persists the actual summary and diff count for bot show',
    last_summary === event.summary && last_changed === event.diff.length &&
    profile.includes(`${last_changed} lines changed · ${last_summary}`))
  log('bookmark', `runtime/dreams.toml · ${at}`)
  check('Timestamp persisted and the next due check skips coder',
    Date.parse(at) > 0 && !(await runDream(scene)).length && store.getDreams().bots.coder.last_dream_at === at)
  store.setConfig({ dream_interval_hours: 1e-10 })
  check('Even when overdue, no new relevant history means no new dream',
    !(await runDream(scene, { scheduled: true })).length && store.getDreams().bots.coder.last_dream_at === at)

  store.setConfig({ memory_mode: 'confirm', dream_interval_hours: 0 })
  bot('editor', [{ match: 'Do not edit files.', reply: 'Propose a single example per rule.' }])
  check('Disabled interval skips even a new bot', !(await runDream(scene, { botId: 'editor' })).length)
  const [proposal] = await runDream(scene, { botId: 'editor', force: true })
  check('Forced confirm dream proposes changes and leaves empty taste untouched',
    proposal.summary.includes('single example') && !proposal.diff.length && !store.getBot('editor').taste)

  // 1. Cross-process dream mutex, post-lock double-check, stale lock reclaim, token safety and SIGTERM cleanup.
  store.setConfig({ memory_mode: 'notify', dream_interval_hours: 24 })
  const raceTaste = join(store.botDir('racer'), 'taste.md')
  bot('racer', [
    { match: 'Dream:', delayMs: 450, write: { [raceTaste]: 'Rule from winner' }, reply: 'Winner updated taste.' },
  ])
  const raceSpace = space('race')
  store.setRoster(raceSpace, ['racer'])
  store.appendMessage(raceSpace, { from: 'human', to: ['racer'], text: 'Remember this rule' })
  const lockPath = join(store.botDir('racer'), '.dream.lock')
  const first = spawn(process.execPath, [cli, 'dream', '--bot', 'racer'], { cwd: store.getSpace(raceSpace).cwd, env })
  const firstClosed = once(first, 'close')
  try {
    await waitUntil('cross-process .dream.lock', () => existsSync(lockPath))
    check('Scheduled dream skips while another process holds .dream.lock',
      !(await runDream(scene, { botId: 'racer', scheduled: true })).length)
    await assert.rejects(runDream(scene, { botId: 'racer', force: true }), /racer is already dreaming/)
    const second = spawnSync(process.execPath, [cli, 'dream', '--bot', 'racer'], {
      cwd: store.getSpace(raceSpace).cwd, env, encoding: 'utf8',
    })
    check('Concurrent CLI dream fails fast without touching taste or dreams.toml',
      second.status === 1 && second.stderr.includes('racer is already dreaming'))
    assert.equal((await firstClosed)[0], 0)
  } finally {
    if (first.exitCode === null) first.kill('SIGKILL')
  }
  const winnerRecord = store.getDreams().bots.racer
  check('Winner released lock, persisted taste and recorded exact diff without overwrite',
    !existsSync(lockPath) && store.getBot('racer').taste === 'Rule from winner\n' &&
    winnerRecord?.last_summary === 'Winner updated taste.' && winnerRecord?.last_changed === 1)
  check('Post-lock due check skips after winner finishes',
    !(await runDream(scene, { botId: 'racer', scheduled: true })).length &&
    store.getDreams().bots.racer.last_dream_at === winnerRecord.last_dream_at)

  // Stale lock from a dead PID is automatically reclaimed; foreign lock token is never unlinked.
  writeFileSync(lockPath, JSON.stringify({ pid: first.pid!, token: 'stale', ts: new Date().toISOString() }))
  const [reclaimed] = await runDream(scene, { botId: 'racer', force: true })
  check('Dead PID dream lock is reclaimed cleanly',
    reclaimed?.summary === 'Winner updated taste.' && !existsSync(lockPath))

  const running = runDream(scene, { botId: 'racer', force: true })
  await waitUntil('racer lock for token check', () => existsSync(lockPath))
  const replacement = JSON.stringify({ pid: process.pid, token: 'other-owner', ts: new Date().toISOString() })
  writeFileSync(lockPath, replacement)
  await running
  check('Dream lock disposal never unlinks a different owner token', readFileSync(lockPath, 'utf8') === replacement)
  rmSync(lockPath)

  // SIGTERM on CLI yaji dream cleans up lock and does not advance dreams.toml.
  const priorAt = store.getDreams().bots.racer.last_dream_at
  const doomed = spawn(process.execPath, [cli, 'dream', '--bot', 'racer', '--force'], {
    cwd: store.getSpace(raceSpace).cwd, env,
  })
  const doomedClosed = once(doomed, 'close')
  try {
    await waitUntil('doomed dream lock', () => existsSync(lockPath))
    doomed.kill('SIGTERM')
    const [code] = await doomedClosed
    check('SIGTERM on yaji dream exits 143, releases lock and leaves bookmark untouched',
      code === 143 && !existsSync(lockPath) && store.getDreams().bots.racer.last_dream_at === priorAt)
  } finally {
    if (doomed.exitCode === null) doomed.kill('SIGKILL')
  }

  // 2. FAILED: and empty responses never advance the 24h dream timer, and scheduled retries back off.
  bot('flaky', [{ match: 'Dream:', reply: 'FAILED: edit_file target mismatch' }])
  const flakySpace = space('flaky-room')
  store.setRoster(flakySpace, ['flaky'])
  store.appendMessage(flakySpace, { from: 'human', to: ['flaky'], text: 'Note to keep' })
  await assert.rejects(runDream(scene, { botId: 'flaky', force: true }), /edit_file target mismatch/)
  check('FAILED: response rejects without advancing last_dream_at', !store.getDreams().bots.flaky)

  bot('blank', [{ match: 'Dream:', reply: '   ' }])
  await assert.rejects(runDream(scene, { botId: 'blank', force: true }), /empty dream response/)
  check('Empty dream response rejects without advancing last_dream_at', !store.getDreams().bots.blank)

  const reports: string[] = []
  const savedDelay = process.env.YAJI_DREAM_DELAY_MS
  const savedInterval = process.env.YAJI_DREAM_INTERVAL_MS
  const savedRetry = process.env.YAJI_DREAM_RETRY_MS
  process.env.YAJI_DREAM_DELAY_MS = '10'
  process.env.YAJI_DREAM_INTERVAL_MS = '30'
  process.env.YAJI_DREAM_RETRY_MS = '250'
  const stopFlaky = scheduleDreams(scene, flakySpace, msg => reports.push(msg))
  try {
    await waitUntil('first scheduled failure report', () => reports.length === 1)
    await delay(100)
    check('Scheduled failure backs off instead of spamming every interval tick',
      reports.length === 1 && reports[0].includes('edit_file target mismatch') && !store.getDreams().bots.flaky)
    writeFileSync(store.getHarness('flaky').extra_args![1], JSON.stringify([{ match: 'Dream:', reply: 'NO_CHANGES' }]))
    await waitUntil('retry succeeds after backoff', () => !!store.getDreams().bots.flaky)
    check('Scheduled dream recovers automatically once backoff expires',
      store.getDreams().bots.flaky.last_summary === 'NO_CHANGES' && reports.length === 1)
  } finally {
    await stopFlaky()
    if (savedDelay === undefined) delete process.env.YAJI_DREAM_DELAY_MS
    else process.env.YAJI_DREAM_DELAY_MS = savedDelay
    if (savedInterval === undefined) delete process.env.YAJI_DREAM_INTERVAL_MS
    else process.env.YAJI_DREAM_INTERVAL_MS = savedInterval
    if (savedRetry === undefined) delete process.env.YAJI_DREAM_RETRY_MS
    else process.env.YAJI_DREAM_RETRY_MS = savedRetry
  }

  // 3. Human highest priority in interactive chat: Ctrl+C, /stop and human message yielding.
  const ttySpace = space('tty-dream')
  bot('dreamer', [
    { match: 'Dream:', delayMs: 2500, reply: 'NO_CHANGES' },
    { match: 'hello dreamer', reply: '[[to: human]]\nhi human' },
  ])
  store.setRoster(ttySpace, ['dreamer'])
  store.appendMessage(ttySpace, { from: 'human', to: ['dreamer'], text: 'Seed history for auto dream' })
  const dreamerLock = join(store.botDir('dreamer'), '.dream.lock')
  const chat = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(terminal), cli], {
    cwd: store.getSpace(ttySpace).cwd,
    env: { ...env, TERM: 'xterm-256color', NO_COLOR: '1', YAJI_DREAM_DELAY_MS: '20', YAJI_DREAM_INTERVAL_MS: '60' },
  })
  const chatClosed = once(chat, 'close')
  let out = ''
  chat.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
  chat.stderr.setEncoding('utf8').on('data', chunk => { out += chunk })
  try {
    await waitUntil('auto dream start', () => out.includes('· dreamer dreaming…') && existsSync(dreamerLock))
    chat.stdin.write('\x03')
    await waitUntil('Ctrl+C interrupts auto dream', () => out.includes('Interrupting…') && !existsSync(dreamerLock))
    await delay(30)
    check('Idle Ctrl+C interrupts automatic dream without closing chat',
      chat.exitCode === null && !store.getDreams().bots.dreamer)

    const afterCtrlC = out.length
    await waitUntil('scheduler resumes after Ctrl+C', () => out.slice(afterCtrlC).includes('· dreamer dreaming…') && existsSync(dreamerLock))
    chat.stdin.write('/stop dreamer\r')
    await waitUntil('/stop interrupts auto dream', () => out.includes('· dreamer dream interrupted') && !existsSync(dreamerLock))
    check('/stop cancels an active automatic dream and keeps timer healthy',
      chat.exitCode === null && !store.getDreams().bots.dreamer)

    const afterStop = out.length
    await waitUntil('auto dream restarts before human message', () => out.slice(afterStop).includes('· dreamer dreaming…') && existsSync(dreamerLock))
    chat.stdin.write('hello dreamer\r')
    await waitUntil('human reply arrives', () => out.includes('hi human') && !existsSync(dreamerLock))
    check('Human message makes automatic dream yield immediately without recording bookmark',
      !store.getDreams().bots.dreamer && store.readHistory(ttySpace).at(-1)?.text === 'hi human')

    const beforeManual = out.length
    chat.stdin.write('/dream dreamer\r')
    await waitUntil('manual dream starts', () => out.slice(beforeManual).includes('· dreamer dreaming…') && existsSync(dreamerLock))
    chat.stdin.write('/stop\r')
    await waitUntil('manual dream stopped', () => out.slice(beforeManual).includes('· dreamer dream interrupted') && !existsSync(dreamerLock))
    check('/stop also cancels a manual /dream cleanly', chat.exitCode === null && !store.getDreams().bots.dreamer)

    chat.stdin.end('/quit\r')
    check('Chat exits cleanly after dream interrupts', (await chatClosed)[0] === 0)
  } finally {
    if (chat.exitCode === null) chat.kill('SIGKILL')
  }
}
