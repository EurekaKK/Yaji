import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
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
    { match: 'inspect', reply: 'to: human\nOpened {attachments}' },
    { match: 'remember', write: { [taste]: preference }, append: { [arch]: fact }, reply: 'to: human\nSaved both notes.' },
    { match: 'recall', requires: [preference, fact], reply: 'to: human\nSemantic HTML and external media.' },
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
}
