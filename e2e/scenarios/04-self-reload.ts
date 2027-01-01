import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { releaseTarget, selfReload } from '../../src/core/reload.ts'
import type { Scene } from '../runner.ts'

export default async function reload({ root, bot, space, store, log, check }: Scene) {
  log('setup', 'Isolated checkout · real supervisor + chat · syntax preflight')
  const repo = join(root, 'repo')
  const source = resolve(import.meta.dirname, '../..')
  mkdirSync(repo)
  for (const name of ['src', 'e2e', 'package.json', 'tsconfig.json']) {
    cpSync(join(source, name), join(repo, name), { recursive: true })
  }
  symlinkSync(join(source, 'node_modules'), join(repo, 'node_modules'))
  const cli = join(repo, 'src/cli.ts')
  const original = readFileSync(cli, 'utf8')
  const supervisor = join(repo, 'src/supervisor.ts')
  const sid = space('workspace')
  const cwd = store.getSpace(sid).cwd
  const home = store.home
  const preflightCmd = 'node --check src/cli.ts'
  const env = { ...process.env, YAJI_HOME: home, YAJI_PREFLIGHT_CMD: preflightCmd, YAJI_CRASH_WINDOW_MS: '1500' }
  const options = { cwd, env, timeout: 5000, encoding: 'utf8' } as const
  const current = () => releaseTarget(home, 'current')!
  function publish(version: string) {
    writeFileSync(cli, original + `\nconsole.log("release ${version}")\n`)
    const id = selfReload({ home, fromDir: repo, preflightCmd })
    log('publish', `${version} → ${id}`, 34)
    return current()
  }
  function rejectSyntax() {
    writeFileSync(cli, 'const broken = ;')
    const before = [current(), releaseTarget(home, 'prev')]
    const result = spawnSync(process.execPath, [supervisor, 'self-reload', '--from', repo], options)
    check('Syntax failure surfaces diagnostics and preserves both pointers', result.status === 1 &&
      result.stderr.includes('broken') && current() === before[0] && releaseTarget(home, 'prev') === before[1])
  }

  const v1 = publish('v1')
  rejectSyntax()
  bot('coder', [
    { match: 'slow', delayMs: 350, reply: '[[to: human]]\nFinished v1 work.' },
    { match: 'resume', reply: '[[to: human]]\nContinued on turn {turn}.' },
  ])
  store.setConfig({ dream_interval_hours: 0 })
  store.setRoster(sid, ['coder'])
  const chat = spawn(process.execPath, [supervisor], { cwd, env })
  let output = ''
  chat.stdout.setEncoding('utf8').on('data', data => { output += data })
  chat.stderr.setEncoding('utf8').on('data', data => { output += data })
  async function waitFor(text: string) {
    const deadline = Date.now() + 5000
    while (!output.includes(text)) {
      if (chat.exitCode !== null || Date.now() > deadline) throw new Error(`Missing ${text}\n${output}`)
      await delay(10)
    }
  }
  try {
    await waitFor('(/help)')
    check('Supervisor boots immutable v1 despite a broken checkout', output.includes('release v1'))
    chat.stdin.write('@coder slow\n')
    await waitFor('you  #1')
    const v2 = publish('v2')
    await waitFor('release v2')
    check('Active reply drains before exit 75 and v2 starts in the same terminal',
      output.indexOf('Finished v1 work.') >= 0 && output.indexOf('Finished v1 work.') < output.indexOf('Reloading') &&
      output.indexOf('Reloading') < output.indexOf('release v2') && releaseTarget(home, 'prev') === v1)
    const before = readFileSync(store.chatPath(sid))
    for (const args of [['unknown-cmd'], ['bot', 'show', 'typo'], ['--typo'], ['bot', 'set-harness', 'coder', '--extra-args', '[']]) {
      const result = spawnSync(process.execPath, [supervisor, ...args], options)
      check(`${args.join(' ')} exits 1 without rollback or chat writes`,
        result.status === 1 && result.stderr.includes('yaji:') && !result.stderr.includes('rollback') &&
        current() === v2 && releaseTarget(home, 'prev') === v1 && readFileSync(store.chatPath(sid)).equals(before))
    }
    chat.stdin.write('@coder resume\n')
    await waitFor('Continued on turn 2.')
    const closed = once(chat, 'close', { signal: AbortSignal.timeout(5000) })
    chat.stdin.write('/quit\n')
    check('Same session continues on v2 and /quit exits without waiting for pipe EOF',
      (await closed)[0] === 0 && store.readHistory(sid).length === 4)
    check('Reload prints a fresh header without replaying old messages',
      output.split('(/help)').length === 3 && output.split('Finished v1 work.').length === 2)
    rejectSyntax()

    writeFileSync(cli, 'console.error("boom: bad startup"); process.exit(1)')
    const bad = selfReload({ home, fromDir: repo, preflightCmd: 'true' })
    log('crash', `${bad} → exit 1 · boom: bad startup`, 33)
    const recovered = spawnSync(process.execPath, [supervisor, '--help'], options)
    check(`Automatic rollback to ${basename(v2)} respawns stable CLI`, recovered.status === 0 &&
      recovered.stderr.includes('rollback') && recovered.stdout.includes('release v2') && current() === v2)
    const [notice] = store.readHistory(sid, { limit: 1 })
    check('Existing space receives a system notice with code and stderr', notice.from === 'system' &&
      notice.text.includes('exit 1') && notice.text.includes('boom: bad startup'))

    const loungeDir = join(home, 'lounge')
    mkdirSync(loungeDir)
    const lounge = store.ensureSpace(loungeDir)
    store.setRoster(lounge, ['coder'])
    selfReload({ home, fromDir: repo, preflightCmd: 'true' })
    const retry = spawnSync(process.execPath, [supervisor, 'chat'], { ...options, input: '/exit\n' })
    check('Lounge rollback writes only to the lounge, not the launch directory',
      retry.status === 0 && retry.stdout.includes('· lounge') && store.readHistory(lounge)[0]?.from === 'system' &&
      store.readHistory(sid).at(-1)?.seq === notice.seq)

    const fakeHome = join(root, 'fake-home')
    mkdirSync(fakeHome)
    const devEnv = { ...process.env, HOME: fakeHome, YAJI_HOME: '', YAJI_CHANNEL: '', YAJI_PREFLIGHT_CMD: 'true' }
    writeFileSync(cli, original)
    const devInstall = spawnSync(process.execPath, [cli, 'install-bin', '--dev'], { cwd: repo, env: devEnv, encoding: 'utf8' })
    const devBin = join(fakeHome, '.yaji-dev/bin/yaji-dev')
    const devInit = spawnSync(devBin, ['init', '--adapter', 'scripted', '--model', 'v1'], { cwd, env: devEnv, encoding: 'utf8' })
    const devChat = spawnSync(devBin, [], { cwd, env: devEnv, input: '/exit\n', encoding: 'utf8' })
    const flagChat = spawnSync(process.execPath, [supervisor, '--dev'], { ...options, env: devEnv, input: '/exit\n' })
    check('Dev install stays under ~/.yaji-dev and never touches ~/.local/bin or ~/.yaji',
      devInstall.status === 0 && devInit.status === 0 && existsSync(devBin) && !existsSync(join(fakeHome, '.local/bin')) &&
      !existsSync(join(fakeHome, '.yaji')) && devChat.status === 0 && devChat.stdout.includes('雅集 [dev]') &&
      flagChat.status === 0 && flagChat.stdout.includes('雅集 [dev]') && !flagChat.stdout.includes('Reloading'))
  } finally {
    if (chat.exitCode === null) chat.kill()
  }
}
