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
  function run(store: Store, args: string[], code = 0) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: b, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: bin, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' },
    })
    assert.equal(result.status, code, result.stderr || result.stdout)
    return code ? result.stderr : result.stdout
  }
  function snapshot(store: Store) {
    return readdirSync(store.home, { recursive: true }).sort().map(name => {
      const path = join(store.home, name.toString())
      const stat = statSync(path)
      return [name, stat.mtimeMs, stat.isFile() && readFileSync(path, 'utf8')]
    })
  }
  function init(name: string, extraArgs: string[] = []) {
    const store = new Store(join(root, name), { initialize: false })
    const summary = run(store, ['init', ...extraArgs])
    log(name, summary.trim())
    assert.equal(store.getUser().trim().split('\n').length, 3)
    assert.deepEqual(store.listSpaces(), [])
    const before = snapshot(store)
    run(store, ['init'])
    assert.deepEqual(snapshot(store), before)
    return { store, summary }
  }

  // Non-executable files and directories are ignored; init without CLI fails clearly.
  fake('pi', 0o644)
  mkdirSync(join(bin, 'agy'))
  const emptyStore = new Store(join(root, 'empty'), { initialize: false })
  const emptyErr = run(emptyStore, ['init'], 1)
  check('Non-executable files and directories are ignored; missing CLIs fail init with guidance',
    emptyErr.includes('Install') && !emptyStore.listBots().length)

  // Explicit --adapter init works even without CLIs in PATH (e.g. custom ACP).
  const customInit = init('custom-acp', ['--adapter', 'acp', '--command', 'agy', '--model', 'gemini-helium', '--effort', 'high'])
  const customDef = customInit.store.getDefaultBotId()!
  assert.match(customDef, /^b_[0-9a-f]{8}$/)
  assert.equal(customInit.store.getBotName(customDef), 'muse')
  assert.deepEqual({ ...customInit.store.getHarness(customDef) }, {
    adapter: 'acp', command: 'agy', model: 'gemini-helium', effort: 'high',
    extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'], permission: 'full',
  })
  check('Explicit yaji init configures single default bot with neutral short ID and custom model/effort',
    customInit.store.listBots().length === 1 && customInit.store.getConfig().default_bot === customDef)

  // Auto-detect order: agy -> codex -> pi (only 1 default bot, no coder/reviewer).
  chmodSync(join(bin, 'pi'), 0o755)
  const solo = init('solo').store
  const soloDef = solo.getDefaultBotId()!
  assert.deepEqual({ ...solo.getHarness(soloDef) }, { adapter: 'pi', model: '', permission: 'full' })
  check('One CLI creates only the single global default bot muse', solo.listBots().length === 1 && solo.getBotName(soloDef) === 'muse')

  fake('codex')
  rmdirSync(join(bin, 'agy'))
  fake('agy')
  const { store } = init('group')
  const museId = store.getDefaultBotId()!
  assert.deepEqual({ ...store.getHarness(museId) }, {
    adapter: 'acp', command: 'agy', model: '', extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'], permission: 'full',
  })
  check('Init creates single AGY ACP default bot and repeated init preserves bytes and timestamps without executing binaries',
    store.listBots().length === 1 && store.getBotName(museId) === 'muse' && !existsSync(marker))

  // Project link before first open leaves roster.toml absent, so first interactive open seeds default_bot.
  store.createProject('shared', 'Shared project')
  store.setProjectFile('shared', 'memory/note.md', 'Keep until rm')
  run(store, ['project', 'link', 'shared', '--cwd', a])
  assert(!store.hasRosterFile(first) && !store.getRoster(first).length)
  store.openSpace(a)
  check('Linking a project before first open still seeds default_bot on first interactive open',
    store.getRoster(first).join() === museId)

  // Explicit removal to empty roster does NOT ghost-resurrect default_bot on reopen.
  run(store, ['roster', 'rm', 'muse', '--cwd', a])
  assert(store.hasRosterFile(first) && !store.getRoster(first).length)
  store.openSpace(a)
  check('Explicitly emptying a space roster does not ghost-resurrect default_bot on reopen',
    store.getRoster(first).length === 0)

  // Create extra bots via CLI, verify init skips plugins and preserves everything.
  run(store, ['bot', 'create', 'custom', '--adapter', 'codex'])
  const customId = store.resolveBot('custom')
  assert.match(customId, /^b_[0-9a-f]{8}$/)
  assert.equal(store.getHarness(customId).model, '')
  store.setUser('Personal notes')
  store.setBotFile(museId, 'SOUL.md', 'Existing soul')
  store.setHarness(museId, { adapter: 'codex', model: 'custom-model' })
  store.setRoster(first, [customId])
  writeFileSync(join(store.home, 'plugins', 'never.mjs'), 'throw Error("init ran a plugin")')
  run(store, ['init'])
  check('Init skips plugins and preserves existing user, bot settings and space roster',
    store.getUser() === 'Personal notes' && store.getBot(museId).soul === 'Existing soul' &&
    store.getHarness(museId).model === 'custom-model' && store.getRoster(first).join() === customId)

  // Default bot cannot be deleted until another bot is set as default.
  const blockedDel = run(store, ['bot', 'rm', 'muse'], 1)
  check('Cannot delete active default_bot without switching default first',
    blockedDel.includes('Cannot delete the default bot') && store.hasBot(museId))

  // Switch default to custom, then verify removing muse cleans all spaces, sessions, reset markers and dreams.
  run(store, ['bot', 'default', 'custom'])
  assert.equal(store.getDefaultBotId(), customId)
  store.ensureSpace(b)
  for (const sid of [first, second]) {
    store.linkProject(sid, 'shared')
    store.setRoster(sid, [customId, museId])
    for (const id of [customId, museId]) {
      const peer = id === museId ? customId : museId
      store.setSession(sid, id, {
        ...store.getHarness(id), session_id: id + '-session', last_seq: 1,
        self_name: store.getBotName(id),
        participants: ['human', peer],
        participant_names: { [peer]: store.getBotName(peer) },
        updated_at: new Date().toISOString(),
      })
    }
    store.appendMessage(sid, { from: museId, to: ['human'], text: 'Keep history' })
  }
  store.resetSession(second, museId)
  store.recordDream(museId, new Date().toISOString(), 'summary', 1)
  run(store, ['bot', 'rm', 'muse'])
  check('Removing a non-default bot cleans rosters, live/reset sessions and dreams, preserving peers and history snapshots',
    !existsSync(store.botDir(museId)) && !store.getDreams().bots[museId] && [first, second].every(sid =>
      store.getRoster(sid).join() === customId && !store.getSession(sid, museId) &&
      !store.getSessions(sid).reset?.includes(museId) &&
      store.getSession(sid, customId)?.session_id === customId + '-session' &&
      store.readHistory(sid)[0].from === museId && store.readHistory(sid)[0].from_name === 'muse'))

  const bus = new Bus(store, host)
  check('Surviving sessions receive departure with last-known name (not raw ID) and switch to solo on warm resume', [first, second].every(sid => {
    const { mode, request } = bus.preview(sid, customId, 'next')
    return mode === 'warm-resume' && request.sessionId === customId + '-session' &&
      request.prompt.startsWith('[Room update: muse left. You are now chatting 1-on-1 with human.')
  }))

  run(store, ['project', 'unlink', '--cwd', a])
  check('Unlink affects one workspace and preserves the shared files',
    !store.getSpace(first).project && store.getSpace(second).project === 'shared' &&
    store.getProject('shared').memory['note.md'] === 'Keep until rm')
  store.linkProject(first, 'shared')
  run(store, ['project', 'remove', 'shared'])
  check('Project removal unlinks every workspace', !existsSync(store.projectDir('shared')) &&
    !store.getSpace(first).project && !store.getSpace(second).project)
  run(store, ['space', 'rm', first])
  check('Explicit space ID removes managed files only', !existsSync(store.spaceDir(first)) &&
    existsSync(store.spaceDir(second)) && readFileSync(source, 'utf8') === 'keep me')
  store.ensureSpace(a)
  run(store, ['space', 'remove', '--cwd', a])
  assert.deepEqual(store.listSpaces(), [second])
  run(store, ['space', 'rm'])
  check('Directory-based removal leaves both business directories and remaining bot intact',
    !store.listSpaces().length && existsSync(b) && readFileSync(source, 'utf8') === 'keep me' &&
    store.listBots().join() === customId)
}
