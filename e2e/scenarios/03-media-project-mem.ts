import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Scene } from '../runner.ts'

export default async function memory({ bot, space, root, store, bus, events, log, check }: Scene) {
  log('setup', 'Two directories · one project · PNG + MP4 · notify mode')
  const a = space('Dir-A')
  const b = space('Dir-B')
  const paths = ['tiny.png', 'tiny.mp4'].map(name => {
    const path = join(root, name)
    copyFileSync(new URL('../fixtures/' + name, import.meta.url), path)
    return path
  })
  const taste = join(store.botDir('coder'), 'taste.md')
  const arch = join(store.projectDir('studio'), 'memory', 'arch.md')
  const preference = 'Prefer semantic HTML.'
  const fact = 'Media lives outside the chat log.'
  bot('coder', [
    { match: 'inspect', reply: '[[to: human]]\nOpened {attachments}' },
    { match: 'remember', write: { [taste]: preference }, append: { [arch]: fact }, reply: '[[to: human]]\nSaved both notes.' },
    { match: 'recall', requires: [preference, fact], reply: '[[to: human]]\nSemantic HTML and external media.' },
  ])
  writeFileSync(taste, 'Prefer divs.\n')
  store.createProject('studio', 'Shared media tools')
  for (const id of [a, b]) {
    store.setRoster(id, ['coder'])
    store.linkProject(id, 'studio')
  }

  log('Dir A', 'Inspect the original media')
  const missing = join(root, 'missing.png')
  await assert.rejects(bus.sendHumanMessage(a, '@coder inspect', { attachments: [missing] }), {
    message: `Attachment not found: ${missing}`,
  })
  check('Missing file reports only the source path and leaves no chat entry', !store.readHistory(a).length)
  await bus.sendHumanMessage(a, '@coder inspect', { attachments: paths })
  const [request, response] = store.readHistory(a)
  const refs = request.attachments!
  const copies = refs.map(file => join(store.spaceDir(a), file.path))
  check('Real media copied byte-for-byte with correct names, sizes and MIME types',
    refs.length === 2 && refs.map(f => f.mime).join() === 'image/png,video/mp4' && refs.every((file, i) =>
      /^media\/0001-[a-f0-9]{8}\.(png|mp4)$/.test(file.path) && paths[i].endsWith(file.name) &&
      file.size === readFileSync(paths[i]).length && readFileSync(paths[i]).equals(readFileSync(copies[i]))))
  const line = readFileSync(store.chatPath(a), 'utf8').split('\n')[0]
  check('Only compact relative references are logged and the worker received absolute paths',
    line.length < 500 && !line.includes('base64') && copies.every(path => isAbsolute(path) && response.text.includes(path)))

  await bus.sendHumanMessage(a, '@coder remember')
  const change = events.find(e => e.type === 'memory_changed')
  check('Notify observed both direct writes, including the deleted line',
    change?.files.length === 2 && change.files.some(f => f.path === taste && f.lines.join() === `- Prefer divs.,+ ${preference}`) &&
    change.files.some(f => f.path === arch && f.lines[0] === '+ ' + fact))
  log('Dir B', 'First turn · shared bot and project memory')
  await bus.sendHumanMessage(b, '@coder recall')
  const plan = events.find(e => e.type === 'turn' && e.plan.spaceId === b)
  check('Independent cold session received both updates from the correct files',
    plan?.type === 'turn' && plan.plan.mode === 'cold-start' &&
    [taste, arch].every(path => plan.plan.sections.some(s => s.source === path)) &&
    store.readHistory(b)[1].text === 'Semantic HTML and external media.' &&
    store.getSession(a, 'coder')?.session_id !== store.getSession(b, 'coder')?.session_id)

  const session = store.getSession(b, 'coder')!
  const dir = store.projectDir('studio')
  const since = new Date(Date.now() - 5000)
  store.setSession(b, 'coder', { ...session, updated_at: since.toISOString() })
  utimesSync(arch, since, since)
  utimesSync(join(dir, 'project.md'), since, since)
  check('An unchanged warm session adds no project prompt at the mtime boundary',
    !bus.preview(b, 'coder', 'next').request.prompt.includes('Project memory updated'))
  store.setProjectFile('studio', 'project.md', 'Shared media tools v2')
  store.setProjectFile('studio', 'decisions/001.md', 'Private decision body')
  store.setProjectFile('studio', 'memory/new.md', 'Private memory body')
  writeFileSync(join(dir, 'memory/ignore.txt'), 'not Markdown')
  await bus.sendHumanMessage(b, 'next')
  const warm = events.findLast(e => e.type === 'turn')
  const hint = '[Project memory updated: decisions/001.md, memory/new.md, project.md]'
  check('Warm turns see one relative-path hint with no bodies, stale files or repeated notice',
    warm?.type === 'turn' && warm.plan.request.sessionId === session.session_id &&
    warm.plan.request.prompt.split('\n').filter(s => s.includes('Project memory updated')).join() === hint &&
    !warm.plan.request.systemContext && !warm.plan.request.prompt.includes('Private') &&
    !bus.preview(b, 'coder', 'later').request.prompt.includes('Project memory updated'))

  function inspect(args: string[], home = store.home) {
    return execFileSync(process.execPath, [resolve(import.meta.dirname, '../../src/cli.ts'), ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, YAJI_HOME: home },
    })
  }
  const blank = join(root, 'empty-home')
  check('Listing on a new machine creates no home or runtime',
    inspect(['space', 'list'], blank) === '' && !existsSync(blank))
  const spaces = inspect(['space', 'list'])
  const profile = inspect(['bot', 'show', 'coder'])
  const project = inspect(['project', 'show', 'studio'])
  check('Inspection shows both directories, roster, bot settings and linked project files without creating a space',
    [a, b].every(id => spaces.includes(id) && project.includes(store.getSpace(id).cwd)) &&
    spaces.includes('project=studio  bots=coder') && profile.includes('scripted') && profile.includes(preference) &&
    inspect(['project', 'list']).includes('studio') && project.includes('Shared media tools v2') &&
    project.includes('memory/new.md') && project.includes('decisions/001.md') && store.listSpaces().length === 2)
}
