import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { identifyCliPreset, stripManagedArgs } from '../../src/core/cli-catalog.ts'
import { availableBackend, defaultHarness, executable, initDefaultBot, resolveExecutable, spawnTarget } from '../../src/core/proc.ts'
import { createRuntime } from '../../src/core/runtime.ts'
import { spaceId, Store } from '../../src/core/store.ts'
import { acpArgs } from '../../src/plugins/harness-acp.ts'
import type { Scene } from '../runner.ts'

export default async function fullCoverage({ bot, space, store, bus, root, events, check, log }: Scene) {
  log('setup', 'Unicode/symlink spaces · validation · >130KB reverseLog · fuse · memory modes · external plugins · race · real OS PTY')
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const env = { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0', YAJI_RELOADED: '0', YAJI_DREAM_DELAY_MS: '60000' }

  // 1. Unicode, spaces, parentheses and symlink deduplication for Spaces.
  const cjkDir = join(root, '项目 (space 1)')
  const linkDir = join(root, 'symlink-space')
  mkdirSync(cjkDir)
  symlinkSync(cjkDir, linkDir)
  const sidReal = store.ensureSpace(cjkDir)
  const sidLink = store.ensureSpace(linkDir)
  check('Symlink and CJK/space directory resolve to the exact same space',
    sidReal === sidLink && store.listSpaces().filter(id => id === sidReal).length === 1)

  // 2. ID traversal security, config validation and /new /reset typo rejection.
  const runCli = (args: string[], home = store.home, cwd = cjkDir) => spawnSync(process.execPath, [cli, ...args], {
    cwd, env: { ...env, YAJI_HOME: home }, encoding: 'utf8', timeout: 5000,
  })
  for (const badArgs of [
    ['bot', 'create', '../escape', '--adapter', 'scripted'],
    ['bot', 'create', 'human', '--adapter', 'scripted'],
    ['project', 'create', '../escape'],
    ['space', 'rm', '../escape'],
    ['reset', '--fresh', '--bot', 'ghost'],
    ['reset', '--bot', 'ghost'],
  ]) {
    const r = runCli(badArgs)
    check(`${badArgs.join(' ')} rejects invalid/unknown target safely`, r.status === 1)
  }
  check('Rejected /new ghost leaves no ghost anchor in sessions.toml', !store.getSessions(sidReal).fresh)

  // Read-only, existing-space and invalid-target CLI commands must never create phantom empty spaces or bootstrap YAJI_HOME.
  const unregistered = join(root, 'unregistered-dir')
  mkdirSync(unregistered)
  const spacesBefore = store.listSpaces()
  for (const args of [
    ['history'], ['history', '--json'], ['roster'], ['roster', 'list'], ['roster', 'set'],
    ['roster', 'rm', 'ghost'], ['reset'], ['compact'], ['explain', '--bot', 'ghost'], ['send', 'hello'],
  ]) {
    const r = runCli(args, store.home, unregistered)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.stderr, /No chat space for .*--cwd/, args.join(' '))
  }
  for (const args of [
    ['roster', 'set', 'ghost'], ['roster', 'add', 'ghost'], ['project', 'link', 'ghost'],
  ]) {
    const r = runCli(args, store.home, unregistered)
    assert.equal(r.status, 1, args.join(' '))
  }
  const crossDirHist = runCli(['history', '--cwd', cjkDir, '--json'], store.home, unregistered)
  const blankHome = join(root, 'history-blank-home')
  const blankHist = runCli(['history'], blankHome, unregistered)
  check('Read-only & invalid-target CLI commands leave no phantom spaces or home, while --cwd queries registered spaces',
    store.listSpaces().join() === spacesBefore.join() &&
    crossDirHist.status === 0 && crossDirHist.stdout.trim() === '[]' &&
    blankHist.status === 1 && /No chat space for/.test(blankHist.stderr) && !existsSync(blankHome))

  // Cross-platform Windows PATHEXT, backslash paths, spawnTarget, acpArgs and lounge self-healing.
  const winRoot = join(root, 'win-sim')
  const winBin = join(winRoot, 'bin with space')
  const winTools = join(winRoot, 'tools')
  mkdirSync(winBin, { recursive: true })
  mkdirSync(winTools, { recursive: true })
  writeFileSync(join(winBin, 'agy.exe'), 'MZ')
  writeFileSync(join(winBin, 'codex.cmd'), '@echo off\r\n')
  writeFileSync(join(winBin, 'pi'), '#!/bin/sh\n')
  writeFileSync(join(winTools, 'qodercli.exe'), 'MZ')
  const winOpts = {
    platform: 'win32' as const,
    cwd: winRoot,
    env: { Path: `"${winBin}";${winTools}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
  }
  const winHome = join(root, 'win-lounge-home')
  const winStore = new Store(winHome)
  assert.throws(() => winStore.openLounge(), /not initialized/)
  const winInit = initDefaultBot(winStore, { harness: defaultHarness('agy') })
  const openedLounge = winStore.openLounge()
  const agyWinArgs = acpArgs('D:\\Users\\demo\\bin\\agy.exe', ['acp', '--stdio'], winHome)
  const agyFullArgs = acpArgs('agy', ['acp', '--stdio'], winHome, 'full')
  const agyPlanArgs = acpArgs('agy', ['acp', '--stdio', '--dangerously-skip-permissions', '--sandbox'], winHome, 'plan')
  check('Windows PATHEXT, backslash paths, .cmd shell handling, acpArgs permissions, lounge seeding and CLI preset helpers work cleanly',
    resolveExecutable('agy', winOpts)?.endsWith('agy.exe') === true &&
    resolveExecutable('codex', winOpts)?.endsWith('codex.cmd') === true &&
    !executable('pi', winOpts) &&
    availableBackend({ adapter: 'acp', command: '.\\tools\\qodercli', model: '' }, winRoot, winOpts) === '.\\tools\\qodercli' &&
    availableBackend({ adapter: 'qoder', command: 'qodercli', model: '' }, winRoot, winOpts) === 'qodercli' &&
    spawnTarget('agy', ['acp'], winOpts).shell === false &&
    spawnTarget('codex', ['exec'], winOpts).shell === true &&
    openedLounge.seeded === winInit.botId && winStore.getRoster(openedLounge.spaceId).join() === winInit.botId &&
    agyWinArgs.includes('--include-default-customizations=false') && agyWinArgs.includes('--gemini-dir') &&
    agyFullArgs.includes('--dangerously-skip-permissions') &&
    !agyPlanArgs.includes('--dangerously-skip-permissions') && agyPlanArgs.includes('--sandbox') &&
    identifyCliPreset({ adapter: 'acp', command: 'D:\\bin\\agy.exe' }) === 'agy' &&
    stripManagedArgs('agy', ['acp', '--stdio', '--dangerously-skip-permissions', '--sandbox']).join(',') === '--sandbox')

  const badHome = join(root, 'bad-config')
  const badStore = new Store(badHome)
  for (const [label, toml] of [
    ['negative max_auto_turns', 'memory_mode = "notify"\nmax_auto_turns = -1\ndream_interval_hours = 24\n'],
    ['invalid memory_mode', 'memory_mode = "bogus"\nmax_auto_turns = 50\ndream_interval_hours = 24\n'],
    ['zero router.timeout_ms', 'memory_mode = "notify"\nmax_auto_turns = 50\ndream_interval_hours = 24\n[router]\nenabled = true\nadapter = "scripted"\nmodel = ""\ntimeout_ms = 0\n'],
  ]) {
    writeFileSync(badStore.configPath, toml)
    assert.throws(() => badStore.getConfig(), /max_auto_turns|memory_mode|timeout_ms/, label)
  }
  check('Invalid config.toml values are rejected explicitly', true)

  // 3. Large multi-page (>130 KB) UTF-8/CJK chat.jsonl reverseLog and history filters.
  const big = space('big-log')
  const payload = '这是一段跨越64KB分页边界的中文与🚀测试消息。'.repeat(25)
  for (let i = 1; i <= 160; i++) {
    store.appendMessage(big, {
      from: i % 2 ? 'human' : 'alpha', to: ['alpha'],
      text: i === 25 ? `第25条 NEEDLE_CJK_探针 ${payload}` : `第${i}条 ${payload}`,
    })
  }
  const logBytes = readFileSync(store.chatPath(big)).byteLength
  const tail = store.readHistory(big, { limit: 5 })
  const mid = store.readHistory(big, { from: 24, to: 26 })
  const found = store.readHistory(big, { query: 'needle_cjk_探针' })
  const jsonOut = runCli(['history', '--cwd', store.getSpace(big).cwd, '--from', '25', '--to', '25', '--json'])
  assert.equal(jsonOut.status, 0, jsonOut.stderr)
  const parsed = JSON.parse(jsonOut.stdout)
  check('Multi-page >130KB CJK reverseLog preserves UTF-8 boundaries, ranges and case-insensitive search',
    logBytes > 130_000 && tail.map(m => m.seq).join() === '156,157,158,159,160' &&
    mid.map(m => m.seq).join() === '24,25,26' && found.length === 1 && found[0].seq === 25 &&
    parsed.length === 1 && parsed[0].text.includes('🚀'))

  // 4. max_auto_turns fuse stops bot-to-bot ping-pong cleanly.
  const fuse = space('fuse')
  bot('ping', [{ match: '', reply: '[[to: pong]]\nping back' }])
  bot('pong', [{ match: '', reply: '[[to: ping]]\npong back' }])
  store.setRoster(fuse, ['ping', 'pong'])
  store.setConfig({ max_auto_turns: 3 })
  await bus.sendHumanMessage(fuse, '@ping start loop')
  const fuseHistory = store.readHistory(fuse)
  check('max_auto_turns fuse halts bot ping-pong at the configured limit and emits limit event',
    fuseHistory.length === 4 && events.some(e => e.type === 'limit' && e.max === 3))
  store.setConfig({ max_auto_turns: 50 })

  // 5. All three memory_mode behaviors: silent & confirm emit no memory_changed diff.
  const memSpace = space('mem-modes')
  const memTaste = join(store.botDir('mem'), 'taste.md')
  bot('mem', [
    { match: 'silent write', requires: ['Memory (silent):'], write: { [memTaste]: 'Silent rule' }, reply: 'saved silently' },
    { match: 'confirm prompt', requires: ['Ask the human before editing long-term memory.'], reply: 'shall I save?' },
  ])
  store.setRoster(memSpace, ['mem'])
  const beforeMemEvents = events.length
  store.setConfig({ memory_mode: 'silent' })
  await bus.sendHumanMessage(memSpace, 'silent write')
  check('Silent memory_mode allows direct taste write without emitting memory_changed',
    store.getBot('mem').taste === 'Silent rule\n' &&
    !events.slice(beforeMemEvents).some(e => e.type === 'memory_changed'))
  store.resetSession(memSpace, 'mem')
  store.setConfig({ memory_mode: 'confirm' })
  await bus.sendHumanMessage(memSpace, 'confirm prompt')
  check('Confirm memory_mode injects ask-first guidance without emitting memory_changed',
    store.readHistory(memSpace).at(-1)?.text === 'shall I save?' &&
    !events.slice(beforeMemEvents).some(e => e.type === 'memory_changed'))
  store.setConfig({ memory_mode: 'notify' })

  // 6. External plugin auto-loading from $YAJI_HOME/plugins/*.mjs.
  const pluginHome = join(root, 'plugin-home')
  const pluginOut = join(root, 'plugin-events.txt')
  mkdirSync(join(pluginHome, 'plugins'), { recursive: true })
  writeFileSync(join(pluginHome, 'plugins', 'custom.mjs'), `
    import { appendFileSync } from 'node:fs'
    export default {
      name: 'custom-ext',
      setup(host) {
        host.onBeforeContext(() => [{ name: 'Custom', source: 'custom.mjs', text: 'EXT_PLUGIN_MARKER' }])
        host.onMessage(e => { if (e.type === 'message') appendFileSync(${JSON.stringify(pluginOut)}, e.message.from + ':' + e.message.seq + '\\n') })
      },
    }
  `)
  await using ext = await createRuntime({ yajiHome: pluginHome })
  const extScript = join(root, 'ext.json')
  writeFileSync(extScript, JSON.stringify([{ match: '', requires: ['EXT_PLUGIN_MARKER'], reply: 'plugin seen' }]))
  const extId = ext.store.createBot('extbot', { adapter: 'scripted', model: 'v1', extra_args: ['--script', extScript] })
  const extSpace = ext.store.ensureSpace(cjkDir)
  ext.store.setRoster(extSpace, [extId])
  await ext.bus.sendHumanMessage(extSpace, 'hello plugin')
  check('External ~/.yaji/plugins/*.mjs loads automatically, injects context and observes events',
    ext.store.readHistory(extSpace).at(-1)?.text === 'plugin seen' &&
    readFileSync(pluginOut, 'utf8').trim() === `human:1\n${extId}:2`)

  // 7. Concurrent first-open yaji chat lounge race across two OS processes.
  const raceHome = join(root, 'lounge-race')
  const fakeBin = join(root, 'fake-bin')
  mkdirSync(fakeBin)
  writeFileSync(join(fakeBin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const raceEnv = { ...env, PATH: fakeBin, YAJI_HOME: raceHome, YAJI_CHANNEL: 'prod', NO_COLOR: '1' }
  const initRace = spawnSync(process.execPath, [cli, 'init'], { cwd: root, env: raceEnv, encoding: 'utf8' })
  assert.equal(initRace.status, 0, initRace.stderr)
  const openLounge = () => {
    const child = spawn(process.execPath, [cli, 'chat'], { cwd: root, env: raceEnv })
    child.stdin.end('/exit\n')
    return once(child, 'close')
  }
  const [[c1], [c2]] = await Promise.all([openLounge(), openLounge()])
  const raceStore = new Store(raceHome, { initialize: false })
  const loungeSid = spaceId(join(raceHome, 'lounge'))
  const raceDefault = raceStore.getDefaultBotId()!
  check('Two simultaneous first-time yaji chat processes race safely and seed the single default bot once',
    c1 === 0 && c2 === 0 && raceStore.listBots().join() === raceDefault &&
    raceStore.getBotName(raceDefault) === 'muse' &&
    raceStore.getRoster(loungeSid).join() === raceDefault && raceStore.listSpaces().length === 1)

  // 8. Genuine macOS/POSIX OS PTY end-to-end test (OSC 8, color, bracketed paste, Ctrl+L, /new, /memory, /quit).
  const hasPython = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0
  if (hasPython) {
    const ptySpace = space('real-pty')
    const linkTarget = join(store.getSpace(ptySpace).cwd, 'demo.ts')
    bot('ptybot', [
      { match: 'render osc8', reply: `See [demo.ts](file://${linkTarget}#L7) and **bold**.` },
      { match: 'after new', reply: 'fresh pty reply' },
    ])
    store.setRoster(ptySpace, ['ptybot'])
    const ptyDriver = `
import os, pty, select, signal, subprocess, sys, time, termios, fcntl, struct
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
env = os.environ.copy()
env.pop('NO_COLOR', None)
env['TERM'] = 'xterm-256color'
proc = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
buf = bytearray()
def wait_for(needle, timeout=4.0):
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 65536)
                if not chunk: break
                buf.extend(chunk)
            except OSError:
                break
        if needle.encode() in buf:
            return
    raise RuntimeError(f'Missing {needle!r} in {buf[-600:]!r}')
wait_for('you > ')
os.write(master, b'\\x1b[200~render osc8\\x1b[201~\\r')
wait_for('demo.ts')
wait_for('bold')
os.write(master, b'/memory\\r')
wait_for('Chat')
os.write(master, b'/new\\r')
wait_for('New topic for all')
os.write(master, b'after new\\r')
wait_for('fresh pty reply')
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 70, 0, 0))
os.kill(proc.pid, signal.SIGWINCH)
wait_for('\\x1b[1;20r')
os.write(master, b'/quit\\r')
end = time.time() + 4.0
while time.time() < end:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 65536)
            if not chunk: break
            buf.extend(chunk)
        except OSError:
            break
    elif proc.poll() is not None:
        break
rc = proc.wait(timeout=4)
os.close(master)
sys.stdout.buffer.write(buf)
sys.exit(rc)
`
    const ptyRes = spawnSync('python3', ['-c', ptyDriver, process.execPath, cli, '--cwd', store.getSpace(ptySpace).cwd], {
      cwd: store.getSpace(ptySpace).cwd, env, encoding: 'utf8', timeout: 15_000,
    })
    assert.equal(ptyRes.status, 0, ptyRes.stderr)
    check('Genuine OS PTY renders colored OSC 8 hyperlink, pinned footer without alt-screen, handles resize, bracketed paste, /memory, /new and restores terminal mode',
      ptyRes.stdout.includes(`\x1b]8;;file://${linkTarget}#L7\x1b\\`) &&
      ptyRes.stdout.includes('\x1b[1;26r') && ptyRes.stdout.includes('\x1b[1;20r') &&
      !ptyRes.stdout.includes('\x1b[?1049h') && ptyRes.stdout.includes('\x1b[r\x1b[24;1H') &&
      ptyRes.stdout.includes('\x1b[?2004h\x1b[>1u') && ptyRes.stdout.includes('\x1b[<u\x1b[?2004l') &&
      store.readHistory(ptySpace).at(-1)?.text === 'fresh pty reply')
  }
}
