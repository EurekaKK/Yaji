import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { formatExplain } from '../src/core/context.ts'
import { createRuntime } from '../src/core/runtime.ts'
import { runDream } from '../src/plugins/memory-dream.ts'

const bots = [
  { id: 'astra', adapter: 'codex', model: 'gpt-6.3-astra' },
  { id: 'flash', adapter: 'pi', model: 'deepseek/deepseek-flash' },
  { id: 'helium', adapter: 'agy', model: 'gemini-helium' },
]
const { values } = parseArgs({ options: {
  adapters: { type: 'string', default: 'codex,pi,agy' }, dream: { type: 'boolean' },
} })
const adapters = values.adapters.split(',')
for (const name of adapters) assert(bots.some(b => b.adapter === name), `Unknown adapter: ${name}`)
const selected = bots.filter(b => adapters.includes(b.adapter))
const start = performance.now()
const color = (n: number, text: string) => process.env.NO_COLOR === undefined ? `\x1b[${n}m${text}\x1b[0m` : text
function log(label: string, text: string, tint = 90) {
  const elapsed = ((performance.now() - start) / 1000).toFixed(1)
  console.log(`${elapsed.padStart(6)}s  ${color(tint, label.padEnd(12))} ${text}`)
}

async function live(root: string) {
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  process.env.YAJI_HOME = join(root, 'home')
  const runtime = await createRuntime()
  const { store, host, bus } = runtime
  const space = store.ensureSpace(cwd)
  console.log(color(36, `\n━━ 雅集  /  LIVE  ·  ${cwd} ━━\n`))
  for (const { id, adapter, model } of selected) {
    store.createBot(id, { adapter, model, effort: 'low', permission: 'full' },
      'Short smoke test. Follow the current room format with brief, literal answers. Group introductions concern you. Use no tools unless asked to edit a file.')
    log(id, `${adapter}/${model} · low`, 34)
  }
  const roster = selected.map(bot => bot.id)
  store.setRoster(space, adapters.includes('codex') ? ['astra'] : roster)
  const changes: string[] = []
  const streamed = new Map<string, string>()
  const turns: string[] = []
  host.onMessage(event => {
    if (event.type === 'delta') streamed.set(event.botId, (streamed.get(event.botId) ?? '') + event.chunk)
    if (event.type === 'message') {
      const { seq, from, to, text } = event.message
      log(`#${seq} ${from}`, `→ ${to.join(', ') || 'all'}  ${text}`, from === 'human' ? 36 : 35)
    }
    if (event.type === 'turn') {
      const { botId, message, mode, reason, roster, request } = event.plan
      turns.push(botId)
      log(botId, `${roster.length === 1 ? 'solo' : 'group'} · ${mode} · ${reason}`)
      if (request.prompt.startsWith('[Room update:')) log('room', request.prompt.split('\n')[0], 33)
      assert.equal(message.from, 'human', `Unexpected cascade from ${message.from} to ${botId}`)
    }
    if (event.type === 'memory_changed') {
      for (const file of event.files) {
        for (const line of file.lines) {
          log('memory', `${file.path}  ${color(line.startsWith('+') ? 32 : 31, line)}`)
          changes.push(`${event.botId} ${file.path} ${line}`)
        }
      }
    }
  })

  async function ask(bot: string, prompt: string, expected: string) {
    streamed.delete(bot)
    const solo = store.getRoster(space).length === 1
    const msg = await bus.sendHumanMessage(space, solo ? prompt : `@${bot} ${prompt}`)
    assert.deepEqual(msg.to, [bot])
    const reply = store.readHistory(space, { from: msg.seq + 1 })[0]
    assert.equal(reply?.from, bot, `${bot} did not reply`)
    assert.deepEqual(reply.to, ['human'])
    assert(streamed.get(bot), `${bot} emitted no deltas`)
    assert.doesNotMatch(streamed.get(bot)!, /^to:|^NO_REPLY$/im)
    assert.doesNotMatch(reply.text, /^to:|^NO_REPLY$/im)
    assert(reply.text.includes(expected), `Expected "${expected}", got "${reply.text}"`)
    const session = store.getSession(space, bot)
    assert(session?.session_id && session.adapter === store.getHarness(bot).adapter, 'Missing native session')
    log('✓ session', `${session.adapter} · ${session.session_id}`, 32)
    return session.session_id
  }

  async function introductions() {
    const start = turns.length
    const question = await bus.sendHumanMessage(space, '先分别介绍一下你们，每人用一句话。')
    const answers = store.readHistory(space, { from: question.seq + 1 })
    const names = store.getRoster(space).sort()
    assert.deepEqual(turns.slice(start).sort(), names)
    assert.deepEqual(answers.map(m => m.from).sort(), names)
    for (const answer of answers) assert.deepEqual(answer.to, ['human'])
    log('✓ group', `${answers.length} answers to human · 0 cascade turns`, 32)
  }

  const secret = 'JADE-' + randomBytes(4).toString('hex').toUpperCase()
  const recall = 'What was the secret code word from earlier? Give the exact code word.'
  let thread: string | undefined
  if (adapters.includes('codex')) {
    thread = await ask('astra', `Remember the secret code word ${secret}. Reply READY.`, 'READY')
    assert.deepEqual(store.getSession(space, 'astra')?.participants, ['human'])
    if (adapters.includes('pi')) {
      store.addToRoster(space, 'flash')
      await introductions()
      const group = store.getSession(space, 'astra')!
      assert.equal(group.session_id, thread)
      assert.deepEqual(group.participants, ['human', 'flash'])
      store.removeFromRoster(space, 'flash')
    }
    const warm = bus.preview(space, 'astra', recall)
    assert.equal(warm.mode, 'warm-resume')
    assert(!warm.request.systemContext && !warm.request.prompt.includes(secret))
    assert.equal(await ask('astra', recall, secret), thread, 'Codex changed threads during resume')
    assert.deepEqual(store.getSession(space, 'astra')?.participants, ['human'])
    if (adapters.includes('pi')) log('✓ same ID', `solo → group → solo · ${thread}`, 32)
    store.setRoster(space, roster)
  }
  if (adapters.includes('pi')) await ask('flash', 'Reply body: FLASH_OK.', 'FLASH_OK')
  if (adapters.includes('agy')) await ask('helium', 'Reply body: HELIUM_OK.', 'HELIUM_OK')
  if (thread && adapters.includes('agy')) {
    await introductions()
    store.setHarness('astra', store.getHarness('helium'))
    const plan = bus.preview(space, 'astra', '@astra ' + recall)
    const explain = formatExplain(plan)
    log('explain', explain.split('\n')[0], 33)
    assert.match(explain, /handoff.*harness drift: codex\/gpt-6.3-astra -> agy\/gemini-helium/)
    assert(plan.request.systemContext?.includes(secret) && !plan.request.sessionId)
    assert.notEqual(await ask('astra', recall, secret), thread)
  }

  const writer = adapters.includes('agy') ? 'helium' : selected[0].id
  const taste = join(store.botDir(writer), 'taste.md')
  const note = 'Prefer small, reversible changes.'
  await ask(writer, `Use a file tool to append this exact line to ${taste} now: "${note}" (without quotes). Reply body: SAVED.`, 'SAVED')
  assert.equal(readFileSync(taste, 'utf8').trim(), note)
  assert(changes.includes(`${writer} ${taste} + ${note}`), 'Missing notify diff')
  if (values.dream) {
    store.setConfig({ memory_mode: 'confirm' })
    store.setBotFile(writer, 'taste.md', `${note}\n${note}\n`)
    const files = [taste, store.chatPath(space), join(store.spaceDir(space), 'sessions.toml')]
    const before = files.map(file => readFileSync(file))
    const [dream] = await runDream(runtime, { botId: writer, force: true })
    assert(dream.summary && !dream.diff.length)
    assert(files.every((file, i) => readFileSync(file).equals(before[i])))
    log('✓ dream', `${writer} · confirm · ${dream.summary}`, 32)
  }
  if (adapters.includes('agy')) {
    const session = store.getSession(space, 'helium')!
    const result = await bus.compact(space, 'helium')
    assert.match(result, /native-compact/)
    assert.equal(store.getSession(space, 'helium')?.session_id, session.session_id)
    log('✓ compact', result, 32)
  }
  if (adapters.includes('pi')) {
    const result = await bus.compact(space, 'flash')
    assert.match(result, /handoff-reset/)
    assert.equal(bus.preview(space, 'flash', '@flash next').mode, 'handoff')
    log('✓ compact', result, 32)
  }
  log('PASS', `${adapters.join(' + ')} · ${store.readHistory(space).length} messages · memory verified`, 32)
}

const root = mkdtempSync(join(tmpdir(), 'yaji-live-'))
try {
  await live(root)
} finally {
  rmSync(root, { recursive: true, force: true })
}
