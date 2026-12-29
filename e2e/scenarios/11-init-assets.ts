import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Bus } from '../../src/core/bus.ts'
import { spaceId, Store } from '../../src/core/store.ts'
import type { Scene } from '../runner.ts'

export default async function initAssets({ root, host, check, log }: Scene) {
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const bin = join(root, 'bin')
  const a = join(root, 'work A')
  const b = join(root, 'work B')
  for (const path of [bin, a, b]) mkdirSync(path)
  const first = spaceId(a)
  const second = spaceId(b)
  const marker = join(root, 'executed')
  const source = join(a, 'main.ts')
  writeFileSync(source, 'keep me')
  const fake = (name: string, mode = 0o755) =>
    writeFileSync(join(bin, name), `#!/bin/sh\necho ran >> "${marker}"\n`, { mode })
  function run(store: Store, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: b, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: bin, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  function snapshot(store: Store) {
    return readdirSync(store.home, { recursive: true }).sort().map(name => {
      const path = join(store.home, name.toString())
      const stat = statSync(path)
      return [name, stat.mtimeMs, stat.isFile() && readFileSync(path, 'utf8')]
    })
  }
  function init(name: string) {
    const store = new Store(join(root, name), { initialize: false })
    const summary = run(store, 'init', '--cwd', a)
    log(name, summary.trim())
    assert.equal(store.getUser().trim().split('\n').length, 3)
    assert.deepEqual(store.listSpaces(), [first])
    const before = snapshot(store)
    run(store, 'init', '--cwd', a)
    assert.deepEqual(snapshot(store), before)
    return { store, summary }
  }

  fake('pi', 0o644)
  mkdirSync(join(bin, 'agy'))
  const empty = init('empty')
  check('Non-executable files and directories are ignored, missing CLIs produce install guidance',
    empty.summary.includes('Install') && !empty.store.listBots().length && !empty.store.getRoster(first).length)
  chmodSync(join(bin, 'pi'), 0o755)
  const solo = init('solo').store
  assert.deepEqual({ ...solo.getHarness('coder') }, { adapter: 'pi', model: '', permission: 'full' })
  check('One CLI creates a solo room using the native default', solo.getRoster(first).join() === 'coder')
  const collision = new Store(join(root, 'collision'))
  collision.createBot('coder', { adapter: 'codex', model: 'keep' })
  run(collision, 'init')
  run(collision, 'init')
  check('A missing backend keeps the original bot and reuses the working alternative',
    collision.getHarness('coder').model === 'keep' && collision.getRoster(second).join() === 'coder-pi' &&
    collision.listBots().length === 2)
  fake('codex')
  const duo = init('duo').store
  check('Two CLIs create two different adapters', duo.getHarness('coder').adapter === 'codex' &&
    duo.getHarness('reviewer').adapter === 'pi')
  rmdirSync(join(bin, 'agy'))
  fake('agy')
  const { store, summary } = init('group')
  assert.deepEqual({ ...store.getHarness('reviewer') }, {
    adapter: 'acp', command: 'agy', model: '', extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'], permission: 'full',
  })
  check('Three CLIs select Codex and AGY ACP; repeated init preserves bytes and timestamps',
    store.getRoster(first).join() === 'coder,reviewer' && store.getHarness('coder').adapter === 'codex' &&
    summary.includes('Next: yaji --cwd ') && !existsSync(marker))
  run(store, 'bot', 'create', 'custom', '--adapter', 'codex')
  assert.equal(store.getHarness('custom').model, '')
  store.setUser('Personal notes')
  store.setBotFile('coder', 'SOUL.md', 'Existing soul')
  store.setHarness('coder', { adapter: 'codex', model: 'custom-model' })
  store.setRoster(first, ['custom'])
  writeFileSync(join(store.home, 'plugins', 'never.mjs'), 'throw Error("init ran a plugin")')
  run(store, 'init', '--cwd', a)
  check('Init skips plugins and preserves existing files, bot settings and nonempty roster',
    store.getUser() === 'Personal notes' && store.getBot('coder').soul === 'Existing soul' &&
    store.getHarness('coder').model === 'custom-model' && store.getRoster(first).join() === 'custom')
  run(store, 'init')
  assert.equal(store.getRoster(second).join(), 'coder,reviewer')

  store.createProject('shared', 'Shared project')
  store.setProjectFile('shared', 'memory/note.md', 'Keep until rm')
  for (const sid of [first, second]) {
    store.linkProject(sid, 'shared')
    store.setRoster(sid, ['custom', 'coder'])
    for (const id of ['custom', 'coder']) {
      store.setSession(sid, id, { ...store.getHarness(id), session_id: id + '-session', last_seq: 1,
        participants: ['human', id === 'coder' ? 'custom' : 'coder'], updated_at: new Date().toISOString() })
    }
    store.appendMessage(sid, { from: 'coder', to: ['human'], text: 'Keep history' })
  }
  store.resetSession(second, 'coder')
  store.recordDream('coder', new Date().toISOString(), 'summary', 1)
  run(store, 'bot', 'rm', 'coder')
  check('Removing a bot cleans both rosters, live and reset references, preserving peers and history',
    !existsSync(store.botDir('coder')) && !store.getDreams().bots.coder && [first, second].every(sid =>
      store.getRoster(sid).join() === 'custom' && !store.getSession(sid, 'coder') && !store.getSessions(sid).reset?.includes('coder') &&
      store.getSession(sid, 'custom')?.session_id === 'custom-session' && store.readHistory(sid)[0].text === 'Keep history'))
  const bus = new Bus(store, host)
  check('Surviving sessions receive the departure and switch to solo on warm resume', [first, second].every(sid => {
    const { mode, request } = bus.preview(sid, 'custom', 'next')
    return mode === 'warm-resume' && request.sessionId === 'custom-session' &&
      request.prompt.startsWith('[Room update: coder left. You are now chatting 1-on-1 with human.')
  }))
  run(store, 'project', 'unlink', '--cwd', a)
  check('Unlink affects one workspace and preserves the shared files',
    !store.getSpace(first).project && store.getSpace(second).project === 'shared' &&
    store.getProject('shared').memory['note.md'] === 'Keep until rm')
  store.linkProject(first, 'shared')
  run(store, 'project', 'remove', 'shared')
  check('Project removal unlinks every workspace', !existsSync(store.projectDir('shared')) &&
    !store.getSpace(first).project && !store.getSpace(second).project)
  run(store, 'space', 'rm', first)
  check('Explicit space ID removes managed files only', !existsSync(store.spaceDir(first)) &&
    existsSync(store.spaceDir(second)) && readFileSync(source, 'utf8') === 'keep me')
  store.ensureSpace(a)
  run(store, 'space', 'remove', '--cwd', a)
  assert.deepEqual(store.listSpaces(), [second])
  run(store, 'space', 'rm')
  check('Directory-based removal leaves both business directories and other bots intact',
    !store.listSpaces().length && existsSync(b) && readFileSync(source, 'utf8') === 'keep me' &&
    store.listBots().join() === 'custom,reviewer')
}
