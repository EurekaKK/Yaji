import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { deflateSync } from 'node:zlib'
import { formatExplain } from '../src/core/context.ts'
import { createRuntime } from '../src/core/runtime.ts'
import { spaceId, Store } from '../src/core/store.ts'
import { runDream } from '../src/plugins/memory-dream.ts'

const { values } = parseArgs({ options: {
  adapters: { type: 'string', default: 'codex,pi,agy' },
  dream: { type: 'boolean' },
  'codex-model': { type: 'string' },
  'pi-model': { type: 'string' },
  'agy-model': { type: 'string' },
  'acp-model': { type: 'string' },
} })

const bots = [
  { id: 'astra', adapter: 'codex', model: values['codex-model'] ?? process.env.YAJI_LIVE_CODEX_MODEL ?? '' },
  { id: 'flash', adapter: 'pi', model: values['pi-model'] ?? process.env.YAJI_LIVE_PI_MODEL ?? '' },
  { id: 'helium', adapter: 'agy', model: values['agy-model'] ?? process.env.YAJI_LIVE_AGY_MODEL ?? 'gemini-helium' },
  { id: 'acpbot', adapter: 'acp', model: values['acp-model'] ?? process.env.YAJI_LIVE_ACP_MODEL ?? 'gemini-helium' },
]

const adapters = values.adapters.split(',')
for (const name of adapters) assert(bots.some(b => b.adapter === name), `Unknown adapter: ${name}`)
const selected = bots.filter(b => adapters.includes(b.adapter))
const start = performance.now()
const color = (n: number, text: string) => process.env.NO_COLOR === undefined ? `\x1b[${n}m${text}\x1b[0m` : text
function log(label: string, text: string, tint = 90) {
  const elapsed = ((performance.now() - start) / 1000).toFixed(1)
  console.log(`${elapsed.padStart(6)}s  ${color(tint, label.padEnd(12))} ${text}`)
}

// Pure-Node solid-color PNG generator (zero external dependencies) for live multimodal checks.
function solidPng(width: number, height: number, rgb: [number, number, number]) {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body), 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const raw = Buffer.alloc((1 + width * 3) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3)
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = rgb[0]
      raw[row + 2 + x * 3] = rgb[1]
      raw[row + 3 + x * 3] = rgb[2]
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function live(root: string) {
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  process.env.YAJI_HOME = join(root, 'home')
  await using runtime = await createRuntime()
  const { store, host, bus } = runtime
  const space = store.ensureSpace(cwd)
  console.log(color(36, `\n━━ 雅集  /  LIVE  ·  ${cwd} ━━\n`))
  for (const { id, adapter, model } of selected) {
    const acp = adapter === 'acp' ? { command: 'agy', extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'] } : {}
    store.createBot(id, { adapter, model, effort: 'low', permission: 'full', ...acp },
      'Short smoke test. Follow the current room format with brief, literal answers. Group introductions concern you. Use no tools unless asked to read, edit, or run a command.', '', { id })
    log(id, `${adapter}/${model || 'default'} · low`, 34)
  }
  const roster = selected.map(bot => bot.id)
  store.setRoster(space, adapters.includes('codex') ? ['astra'] : roster)
  const changes: string[] = []
  const streamed = new Map<string, string>()
  const turns: string[] = []
  const noReplies: string[] = []
  let allowCascade = false
  host.onMessage(event => {
    if (event.type === 'delta') streamed.set(event.botId, (streamed.get(event.botId) ?? '') + event.chunk)
    if (event.type === 'no_reply') noReplies.push(event.botId)
    if (event.type === 'message') {
      const { seq, from, to, text } = event.message
      log(`#${seq} ${from}`, `→ ${to.join(', ') || 'all'}  ${text.slice(0, 300)}`, from === 'human' ? 36 : 35)
    }
    if (event.type === 'turn') {
      const { botId, message, mode, reason, roster, request } = event.plan
      turns.push(botId)
      log(botId, `${roster.length === 1 ? 'solo' : 'group'} · ${mode} · ${reason}`)
      if (request.prompt.startsWith('[Room update:')) log('room', request.prompt.split('\n')[0], 33)
      if (!allowCascade) assert.equal(message.from, 'human', `Unexpected cascade from ${message.from} to ${botId}`)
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

  async function ask(bot: string, prompt: string, expected: string, attachments?: string[]) {
    streamed.delete(bot)
    const solo = store.getRoster(space).length === 1
    const msg = await bus.sendHumanMessage(space, solo ? prompt : `@${bot} ${prompt}`, { attachments })
    assert(msg)
    assert.deepEqual(msg.to, [bot])
    const reply = store.readHistory(space, { from: msg.seq + 1 })[0]
    assert.equal(reply?.from, bot, `${bot} did not reply`)
    assert.deepEqual(reply.to, ['human'])
    assert(streamed.get(bot), `${bot} emitted no deltas`)
    assert.doesNotMatch(streamed.get(bot)!, /\[\[to:|^NO_REPLY$/im)
    assert.doesNotMatch(reply.text, /\[\[to:|^NO_REPLY$/im)
    assert(reply.text.toUpperCase().includes(expected.toUpperCase()), `Expected "${expected}", got "${reply.text}"`)
    const session = store.getSession(space, bot)
    assert(session?.session_id && session.adapter === store.getHarness(bot).adapter, 'Missing native session')
    log('✓ session', `${session.adapter} · ${session.session_id}`, 32)
    return session.session_id
  }

  async function introductions() {
    const start = turns.length
    const question = await bus.sendHumanMessage(space, '请房间里每一位成员都分别用一句话介绍一下自己。')
    assert(question)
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
    assert.match(explain, /handoff.*harness drift: codex\/.* -> agy\/.*/)
    assert(plan.request.systemContext?.includes(secret) && !plan.request.sessionId)
    assert.notEqual(await ask('astra', recall, secret), thread)
  }

  // Real #seq gap self-retrieval via `yaji history --from A --to B`.
  const writer = adapters.includes('agy') ? 'helium' : selected[0].id
  const peer = selected.find(b => b.id !== writer)?.id
  if (peer) {
    const gapCode = 'GAP-' + randomBytes(4).toString('hex').toUpperCase()
    const gapMsg = await bus.sendHumanMessage(space, `@${peer} Side note with secret ${gapCode}. Reply GAP_ACK to human.`)
    assert(gapMsg)
    const gapPreview = bus.preview(space, writer, `@${writer} Check missed messages.`)
    assert(gapPreview.request.prompt.includes('Gap: #'), `Expected Gap hint in prompt:\n${gapPreview.request.prompt}`)
    await ask(writer,
      `You missed messages in the Gap hint above. Run the exact "yaji history --from ..." command from the Gap hint using your shell tool, then reply with the exact GAP-xxxx code word you find.`,
      gapCode)
    log('✓ #seq gap', `${writer} pulled ${gapCode} via yaji history`, 32)
  }

  // Real bot-to-bot relay (`[[to: <peer>]]`) + uninvolved bot NO_REPLY convergence.
  if (peer) {
    const relayCode = 'RELAY-' + randomBytes(4).toString('hex').toUpperCase()
    const turnStart = turns.length
    allowCascade = true
    try {
      const m = await bus.sendHumanMessage(space,
        `@${writer} Send a message addressed ONLY to ${peer} (include exactly "[[to: ${peer}]]") asking ${peer} to reply to human with the exact code ${relayCode}.`)
      assert(m)
      const seqs = store.readHistory(space, { from: m.seq + 1 })
      const firstReply = seqs.find(r => r.from === writer)
      const peerReply = seqs.find(r => r.from === peer)
      assert(firstReply && firstReply.to.includes(peer), `Expected ${writer} to address ${peer}, got ${JSON.stringify(firstReply)}`)
      assert(peerReply && peerReply.text.includes(relayCode), `Expected ${peer} relay reply with ${relayCode}, got ${JSON.stringify(peerReply)}`)
      const extraBots = turns.slice(turnStart).filter(id => id !== writer && id !== peer)
      assert.equal(extraBots.length, 0, `Unexpected wake of bystanders: ${extraBots.join(', ')}`)
      log('✓ relay', `${writer} → ${peer} → human · ${relayCode}`, 32)
    } finally { allowCascade = false }

    const noReplyStart = noReplies.length
    const broadcast = await bus.sendHumanMessage(space,
      `This message is strictly for ${writer} only (reply ONLY_OK to human). Every other bot is uninvolved and MUST reply with only NO_REPLY.`)
    assert(broadcast)
    const replies = store.readHistory(space, { from: broadcast.seq + 1 })
    assert(replies.some(r => r.from === writer && r.text.includes('ONLY_OK')), JSON.stringify(replies))
    assert(noReplies.slice(noReplyStart).length >= 1, 'Expected at least one uninvolved bot to emit NO_REPLY')
    log('✓ NO_REPLY', `${writer} answered · silent: ${noReplies.slice(noReplyStart).join(', ')}`, 32)
  }

  // Real Bot taste.md write + notify diff.
  const taste = join(store.botDir(writer), 'taste.md')
  const note = 'Prefer small, reversible changes.'
  await ask(writer, `Use a file tool to append this exact line to ${taste} now: "${note}" (without quotes). Reply body: SAVED.`, 'SAVED')
  assert.equal(readFileSync(taste, 'utf8').trim(), note)
  assert(changes.includes(`${writer} ${taste} + ${note}`), 'Missing notify diff')

  // Real Project memory + warm-session change propagation across bots.
  if (peer) {
    store.createProject('liveproj', 'Live verification project')
    store.linkProject(space, 'liveproj')
    const projFile = join(store.projectDir('liveproj'), 'memory', 'facts.md')
    const projCode = 'PROJ-' + randomBytes(4).toString('hex').toUpperCase()
    await ask(writer, `Use a file tool to write "${projCode}" into ${projFile} now. Reply body: PROJ_SAVED.`, 'PROJ_SAVED')
    assert(readFileSync(projFile, 'utf8').includes(projCode))
    const peerHint = bus.preview(space, peer, `@${peer} Read project facts.`).request.prompt
    assert(peerHint.includes('liveproj') || peerHint.includes('facts.md'), `Missing project hint: ${peerHint}`)
    await ask(peer, `Read ${projFile} with a file tool and reply with the exact PROJ-xxxx code inside it.`, projCode)
    log('✓ project', `${writer} → ${projFile} → ${peer} (${projCode})`, 32)
  }

  // Progressive bot skill disclosure: only summary+path in context; bot reads SKILL.md on demand.
  const skillToken = 'SKILL-' + randomBytes(4).toString('hex').toUpperCase()
  store.setBotFile(writer, 'skills/handshake/SKILL.md', [
    '---',
    'name: handshake',
    'description: Read this skill when asked for the handshake token.',
    '---',
    `The exact handshake token is ${skillToken}.`,
  ].join('\n'))
  const skillPlan = bus.preview(space, writer, `@${writer} Give the handshake token.`)
  assert(!skillPlan.request.prompt.includes(skillToken) && !(skillPlan.request.systemContext ?? '').includes(skillToken))
  await ask(writer, 'Consult your handshake skill file using a file tool and reply with the exact handshake token.', skillToken)
  log('✓ skill', `${writer} · progressive SKILL.md · ${skillToken}`, 32)

  // Real multimodal image attachment (solid red PNG).
  const redPng = join(root, 'red-square.png')
  writeFileSync(redPng, solidPng(64, 64, [230, 20, 20]))
  const visionBot = adapters.includes('acp') ? 'acpbot' : adapters.includes('codex') ? 'astra' : writer
  await ask(visionBot, 'Look at the attached image and reply with the single dominant color word in English (e.g. RED, BLUE, GREEN).', 'RED', [redPng])
  log('✓ media', `${visionBot} identified red-square.png as RED`, 32)

  // /new topic boundary: suppresses old topic chat while retaining USER.md long-term memory.
  const userTag = 'ORION-' + randomBytes(4).toString('hex').toUpperCase()
  store.setUser(`Owner callsign: ${userTag}.`)
  const freshBot = adapters.includes('pi') ? 'flash' : writer
  const oldTopic = 'OLD-' + randomBytes(4).toString('hex').toUpperCase()
  await ask(freshBot, `Temporary topic word for this chat only (do not write to any files): ${oldTopic}. Reply NOTED.`, 'NOTED')
  store.resetSession(space, freshBot, { fresh: true })
  const freshPlan = bus.preview(space, freshBot, `@${freshBot} Report owner callsign.`)
  assert.equal(freshPlan.mode, 'cold-start')
  assert.match(freshPlan.reason, /^new topic after #\d+$/)
  assert(!freshPlan.sections.some(s => s.name === 'Recent chat'))
  assert(freshPlan.request.systemContext?.includes(userTag) && !freshPlan.request.systemContext?.includes(oldTopic))
  await ask(freshBot, 'What is the owner callsign from USER.md? Reply with the exact callsign only.', userTag)
  log('✓ /new', `${freshBot} · ${freshPlan.reason} · retained ${userTag}`, 32)

  // Smart router: real model selects the matching specialist for an unaddressed group message.
  if (roster.length >= 2) {
    const routerBot = selected.find(b => b.adapter === 'acp') ?? selected.find(b => b.adapter === 'agy') ?? selected[0]
    const specialtyTarget = selected.find(b => b.id !== routerBot.id) ?? selected[0]
    const savedSouls = new Map(selected.map(({ id }) => [id, store.getBot(id).soul]))
    const routerAcp = routerBot.adapter === 'acp' ? { command: 'agy', extra_args: ['acp', '--stdio'] } : {}
    try {
      for (const { id } of selected) {
        store.setBotFile(id, 'SOUL.md', id === specialtyTarget.id
          ? 'Database SQL specialist. Only handle SQL and database schema questions. Reply briefly to human.'
          : 'Frontend CSS specialist. Only handle CSS layout questions. Reply briefly to human.')
      }
      store.setConfig({
        router: { enabled: true, adapter: routerBot.adapter, model: routerBot.model, effort: 'low', timeout_ms: 30_000, ...routerAcp },
      })
      const routedEvents: string[][] = []
      host.onMessage(e => { if (e.type === 'routing' && !e.active && e.targets) routedEvents.push(e.targets) })
      const q = await bus.sendHumanMessage(space, 'Quick PostgreSQL SQL index question: reply to human with SQL_OK.')
      assert(q)
      assert.deepEqual(q.to, [specialtyTarget.id], `Expected router to pick [${specialtyTarget.id}], got ${JSON.stringify(q.to)}`)
      assert(routedEvents.some(t => t.length === 1 && t[0] === specialtyTarget.id))
      const routedReply = store.readHistory(space, { from: q.seq + 1 })
      assert.equal(routedReply.length, 1)
      assert.equal(routedReply[0].from, specialtyTarget.id)
      log('✓ router', `${routerBot.adapter}/${routerBot.model || 'default'} → [${specialtyTarget.id}]`, 32)
    } finally {
      store.setConfig({ router: { enabled: false, adapter: routerBot.adapter, model: routerBot.model, effort: 'low', ...routerAcp } })
      for (const [id, soul] of savedSouls) store.setBotFile(id, 'SOUL.md', soul)
    }
  }

  // Real Dreaming: BOTH confirm (read-only proposal) AND notify (actual taste.md edit + diff + lock cleanup).
  if (values.dream) {
    store.setConfig({ memory_mode: 'confirm' })
    store.setBotFile(writer, 'taste.md', `${note}\n${note}\n`)
    const files = [taste, store.chatPath(space), join(store.spaceDir(space), 'sessions.toml')]
    const before = files.map(file => readFileSync(file))
    const [proposal] = await runDream(runtime, { botId: writer, force: true })
    assert(proposal.summary && !proposal.diff.length)
    assert(files.every((file, i) => readFileSync(file).equals(before[i])))
    assert(!existsSync(join(store.botDir(writer), '.dream.lock')))
    log('✓ dream', `${writer} · confirm · ${proposal.summary.slice(0, 120)}`, 32)

    store.setConfig({ memory_mode: 'notify' })
    store.setBotFile(writer, 'taste.md', `${note}\n${note}\n${note}\nTemporary port 49999 in ${cwd}.\n`)
    const [applied] = await runDream(runtime, { botId: writer, force: true })
    assert(applied.diff.length > 0, `Expected real notify dream to edit messy taste.md; summary=${applied.summary}`)
    assert(!existsSync(join(store.botDir(writer), '.dream.lock')))
    assert((store.getDreams().bots[writer]?.last_changed ?? 0) === applied.diff.length)
    log('✓ dream', `${writer} · notify · ${applied.diff.length} lines changed · ${applied.summary.slice(0, 120)}`, 32)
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

  if (adapters.includes('acp')) {
    await runtime.dispose()
    const processes: ChildProcess[] = []
    const capture = (event: unknown) => {
      const { process: child } = event as { process: ChildProcess }
      child.once('spawn', () => { if (child.spawnargs.includes('acp')) processes.push(child) })
    }
    const children = channel('child_process')
    children.subscribe(capture)
    const actions: string[] = []
    host.onMessage(e => {
      if (e.type === 'activity' && e.botId === 'acpbot') actions.push(e.text)
    })
    const marker = 'MOSS-' + randomBytes(5).toString('hex')
    writeFileSync(join(cwd, 'marker.txt'), marker)
    try {
      const sid = await ask('acpbot', 'Use a file tool to read marker.txt now. Reply with its exact contents.', marker)
      assert(actions.some(action => action.includes('marker.txt')), actions.join('\n'))
      const remember = 'Repeat the MOSS marker from the earlier file read. Do not use tools.'
      assert.equal(await ask('acpbot', remember, marker), sid)
      assert.equal(processes.length, 1)
      log('✓ ACP PID', `${processes[0].pid} · warm · ${actions.join(', ')}`, 32)
      const first = 'A-' + randomBytes(4).toString('hex')
      const last = 'B-' + randomBytes(4).toString('hex')
      const large = `First marker ${first}. Ignore the filler.\n` + ('x'.repeat(990) + '\n').repeat(225) +
        `Last marker ${last}. Reply with both exact markers in order.`
      assert.equal(await ask('acpbot', large, last), sid)
      assert(store.readHistory(space, { limit: 1 })[0].text.includes(first))
      log('✓ ACP long', `${Buffer.byteLength(large)} bytes · both markers`, 32)
      await runtime.dispose()
      assert(processes[0].exitCode !== null || processes[0].signalCode)
      execFileSync(process.execPath, [resolve(import.meta.dirname, '../src/cli.ts'), 'send', '@acpbot ' + remember],
        { cwd, timeout: 90_000 })
      assert.equal(store.getSession(space, 'acpbot')?.session_id, sid)
      assert(store.readHistory(space, { limit: 1 })[0].text.includes(marker))
      log('✓ ACP resume', `fresh CLI · ${sid}`, 32)
    } finally { children.unsubscribe(capture) }
  }

  // Real doctor + real live conversation in global lounge (yaji chat -> muse -> /new -> /exit).
  const cli = resolve(import.meta.dirname, '../src/cli.ts')
  const doc = spawnSync(process.execPath, [cli, 'doctor', '--cwd', cwd], {
    cwd, env: { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' }, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(doc.status, 0, doc.stderr || doc.stdout)
  log('✓ doctor', 'live home & PATH OK', 32)

  const loungeHome = join(root, 'lounge-home')
  const loungeProc = spawn(process.execPath, [cli, 'chat'], {
    cwd, env: { ...process.env, YAJI_HOME: loungeHome, YAJI_CHANNEL: 'prod', YAJI_SUPERVISED: '0', YAJI_RELOADED: '0', NO_COLOR: '1' },
  })
  const loungeClosed = once(loungeProc, 'close')
  let loungeOut = ''
  loungeProc.stdout.setEncoding('utf8').on('data', chunk => { loungeOut += chunk })
  loungeProc.stderr.setEncoding('utf8').on('data', chunk => { loungeOut += chunk })
  try {
    const waitLounge = async (needle: string, timeoutMs = 60_000) => {
      const deadline = Date.now() + timeoutMs
      while (!loungeOut.includes(needle)) {
        if (loungeProc.exitCode !== null || Date.now() > deadline) throw new Error(`Missing ${needle} in lounge:\n${loungeOut}`)
        await delay(50)
      }
    }
    await waitLounge('雅集 · lounge', 10_000)
    assert(loungeOut.includes('muse · 1-on-1'))
    loungeProc.stdin.write('Reply with exactly LOUNGE_OK.\n')
    await waitLounge('muse  #2', 60_000)
    loungeProc.stdin.write('/new\n')
    await waitLounge('New topic for all', 5000)
    loungeProc.stdin.end('/exit\n')
    assert.equal((await loungeClosed)[0], 0, loungeOut)
    const loungeStore = new Store(loungeHome, { initialize: false })
    const loungeSid = spaceId(join(loungeHome, 'lounge'))
    assert.deepEqual(loungeStore.getRoster(loungeSid), ['muse'])
    assert(loungeStore.readHistory(loungeSid).some(m => m.from === 'muse' && m.text.includes('LOUNGE_OK')))
    log('✓ lounge', `muse (${loungeStore.getHarness('muse').adapter}) live chat + /new OK`, 32)
  } finally {
    if (loungeProc.exitCode === null) loungeProc.kill('SIGKILL')
  }

  log('PASS', `${adapters.join(' + ')} · ${store.readHistory(space).length} messages · full live suite verified`, 32)
}

const root = mkdtempSync(join(tmpdir(), 'yaji-live-'))
try {
  await live(root)
} finally {
  rmSync(root, { recursive: true, force: true })
}
