import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runDream } from '../../src/plugins/memory-dream.ts'
import type { Scene } from '../runner.ts'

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
    { match: 'Cover the parser', reply: 'to: human\nAdded a regression test.' },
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
  const profile = execFileSync(process.execPath, [resolve(import.meta.dirname, '../../src/cli.ts'), 'bot', 'show', 'coder'],
    { env: { ...process.env, YAJI_HOME: store.home }, encoding: 'utf8' })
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
}
