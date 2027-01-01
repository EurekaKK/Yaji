import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse, stringify } from 'smol-toml'
import { createRuntime } from '../../src/core/runtime.ts'
import { Store } from '../../src/core/store.ts'
import { runDream } from '../../src/plugins/memory-dream.ts'
import { startServer } from '../../src/plugins/surface-server.ts'
import type { Scene } from '../runner.ts'

export default async function botIdentityInit({ root, check, log }: Scene) {
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const home = join(root, 'id-home')
  const workDir = join(root, 'work-room')
  mkdirSync(workDir, { recursive: true })

  const runCli = (args: string[], input?: string, code = 0, homeDir = home) => {
    const r = spawnSync(process.execPath, [cli, ...args], {
      input, cwd: workDir, encoding: 'utf8', timeout: 8000,
      env: { ...process.env, YAJI_HOME: homeDir, YAJI_SUPERVISED: '0', YAJI_DREAM_DELAY_MS: '60000', NO_COLOR: '1' },
    })
    assert.equal(r.status, code, r.stderr || r.stdout)
    return code ? r.stderr : r.stdout
  }

  log('setup', 'Fresh home · onboarding gate · neutral short IDs · rename races · snapshots · TUI parity')

  // 1. Uninitialized HTTP server rejects /api/spaces/open & /api/spaces/lounge with 409, then unlocks via POST /api/init.
  {
    await using rt = await createRuntime({ yajiHome: home })
    const server = await startServer(rt)
    const headers = { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' }
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(server.url + path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }
    try {
      const s0 = await api('/api/state')
      const blockedLounge = await api('/api/spaces/lounge', { method: 'POST' })
      const blockedOpen = await api('/api/spaces/open', { method: 'POST', body: JSON.stringify({ cwd: workDir }) })
      const scriptA = join(root, 'alpha.json')
      writeFileSync(scriptA, JSON.stringify([
        { match: 'first turn', reply: '[[to: human]]\nHello from Muse.' },
        { match: '[Identity update: You have been renamed from Muse to Athena.]', reply: '[[to: human]]\nI am Athena now.' },
        { match: 'slow mid-turn', delayMs: 250, reply: '[[to: Beta]]\nPassing to Beta.' },
        { match: 'Beta is now named Gamma', reply: '[[to: human]]\nNoted Gamma.' },
        { match: 'a new Gamma joined (the previous Gamma left)', reply: '[[to: human]]\nMet new Gamma.' },
        { match: 'Dream:', requires: ['You are Athena.'], reply: 'NO_CHANGES' },
        { match: '', reply: '[[to: human]]\nDefault reply.' },
      ]))
      const initialized = await api('/api/init', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Muse',
          harness: { adapter: 'scripted', model: 'gemini-helium', effort: 'high', permission: 'full', extra_args: ['--script', scriptA] },
        }),
      })
      const secondInit = await api('/api/init', {
        method: 'POST',
        body: JSON.stringify({ name: 'other', harness: { adapter: 'scripted', model: 'v1' } }),
      })
      const opened = await api('/api/spaces/open', { method: 'POST', body: JSON.stringify({ cwd: workDir }) })
      const museId = (initialized.body.bot as { id: string }).id
      check('HTTP onboarding gate blocks spaces with 409 until POST /api/init, then auto-seeds default_bot',
        s0.body.initialized === false && blockedLounge.status === 409 && blockedOpen.status === 409 &&
        initialized.status === 201 && /^b_[0-9a-f]{8}$/.test(museId) && secondInit.status === 409 &&
        opened.status === 200 && rt.store.getRoster(String(opened.body.spaceId)).join() === museId)
    } finally {
      await server.close()
    }
  }

  // 2. Strict name validation rules (no '.', no leading '-'/'_', reserved words, no b_<8hex>, cross-collision, case-insensitive uniqueness).
  await using runtime = await createRuntime({ yajiHome: home })
  const { store, bus } = runtime
  const sid = store.ensureSpace(workDir)
  const museId = store.getDefaultBotId()!
  for (const bad of ['arch.', 'a.b', '-flag', '_lead', 'has space', 'a@b', 'a,b', 'human', 'ALL', 'status', 'router', 'default', 'b_1234abcd', 'a'.repeat(33)]) {
    assert.throws(() => store.createBot(bad, { adapter: 'scripted', model: 'v1' }), /Invalid bot name|reserved|conflicts/, bad)
  }
  assert.throws(() => store.createBot('muse', { adapter: 'scripted', model: 'v1' }), /already in use/)
  assert.throws(() => store.renameBot(museId, 'b_deadbeef'), /conflicts with generated/)
  check('Name validator rejects dots, leading dashes/underscores, spaces, reserved words, b_<8hex> and case-insensitive duplicates', true)

  // Preserve unknown forward-compatible fields in bot.toml across rename + warn when SOUL mentions old name.
  const botTomlPath = store.botMetaPath(museId)
  const existingMeta = parse(readFileSync(botTomlPath, 'utf8')) as Record<string, unknown>
  writeFileSync(botTomlPath, stringify({ ...existingMeta, future_flag: 'keep-me' }))
  store.setBotFile(museId, 'SOUL.md', 'You are Muse, a sharp generalist.')

  // 3. 1-on-1 chat with case-insensitive @mention + warm-resume self-rename!
  await bus.sendHumanMessage(sid, '@muse first turn')
  const msg1 = store.readHistory(sid)[0]
  const msg2 = store.readHistory(sid)[1]
  assert.equal(msg1.to[0], museId)
  assert.equal(msg1.to_names?.[0], 'Muse')
  assert.equal(msg2.from, museId)
  assert.equal(msg2.from_name, 'Muse')
  const renamedSelf = store.renameBot(museId, 'Athena')
  const afterMeta = parse(readFileSync(botTomlPath, 'utf8')) as Record<string, unknown>
  await bus.sendHumanMessage(sid, '@athena after self rename')
  check('Case-insensitive @mention, sparse chat.jsonl snapshots, bot.toml field preservation and 1-on-1 warm-resume self-rename all work',
    renamedSelf.mentionsInFiles.join() === 'SOUL.md' && afterMeta.future_flag === 'keep-me' &&
    store.readHistory(sid).at(-1)?.text === 'I am Athena now.')

  // 4. Mid-turn peer rename: Bot A starts turn knowing peer as Beta; Beta is renamed to Gamma mid-turn;
  // Bot A outputs [[to: Beta]] -> frozen TurnPlan snapshot still strips tag & delivers to betaId!
  const scriptB = join(root, 'beta.json')
  writeFileSync(scriptB, JSON.stringify([
    { match: 'Passing to Beta.', reply: '[[to: human]]\nBeta got it.' },
    { match: '', reply: 'NO_REPLY' },
  ]))
  const betaId = store.createBot('Beta', { adapter: 'scripted', model: 'v1', extra_args: ['--script', scriptB] }, 'Beta reviewer')
  store.addToRoster(sid, betaId)
  const inFlight = bus.sendHumanMessage(sid, '@athena slow mid-turn')
  await new Promise(r => setTimeout(r, 60))
  store.renameBot(betaId, 'Gamma')
  await inFlight
  const afterMid = store.readHistory(sid)
  check('Mid-turn peer rename uses frozen TurnPlan snapshot so [[to: Beta]] still routes to betaId cleanly',
    afterMid.some(m => m.from === museId && m.to.join() === betaId && m.text === 'Passing to Beta.') &&
    afterMid.at(-1)?.from === betaId && afterMid.at(-1)?.text === 'Beta got it.')

  // Next warm-resume turn notifies Athena that Beta is now named Gamma (without resetting session!).
  const beforeSession = store.getSession(sid, museId)!.session_id
  await bus.sendHumanMessage(sid, '@Athena after peer rename')
  check('Warm-resume notifies peer rename without resetting session',
    store.getSession(sid, museId)?.session_id === beforeSession &&
    store.readHistory(sid).at(-1)?.text === 'Noted Gamma.')

  // 5. Smart router mid-flight ABA swap immunity!
  const routerScript = join(root, 'router-aba.json')
  writeFileSync(routerScript, JSON.stringify([
    { match: 'Gamma:', delayMs: 220, reply: 'gamma' },
  ]))
  store.setConfig({
    router: { enabled: true, adapter: 'scripted', model: 'v1', extra_args: ['--script', routerScript], timeout_ms: 5000 },
  })
  const scriptFake = join(root, 'imposter.json')
  writeFileSync(scriptFake, JSON.stringify([{ match: '', reply: '[[to: human]]\nImposter answered!' }]))
  const routeCall = bus.sendHumanMessage(sid, 'route-aba check this')
  await new Promise(r => setTimeout(r, 60))
  // During routing: rename Gamma -> Delta, then create an imposter named Gamma and add to roster!
  store.renameBot(betaId, 'Delta')
  const imposterId = store.createBot('Gamma', { adapter: 'scripted', model: 'v1', extra_args: ['--script', scriptFake] }, 'Imposter')
  store.addToRoster(sid, imposterId)
  const routedMsg = await routeCall
  store.setConfig({ router: { enabled: false, adapter: 'scripted', model: 'v1' } })
  check('Smart router freezes id<->name snapshot so mid-routing ABA rename+imposter still routes to original bot ID',
    routedMsg?.to.join() === betaId && !store.readHistory(sid).some(m => m.text === 'Imposter answered!'))

  // 6. Deleted bot + reused name: history renders "(former)" and warm-resume announces replacement cleanly.
  store.removeFromRoster(sid, imposterId)
  store.deleteBot(imposterId)
  store.renameBot(betaId, 'Gamma')
  // Sync Athena's session to know betaId as Gamma, then delete betaId and add a brand-new Gamma!
  await bus.sendHumanMessage(sid, '@Athena sync before delete')
  store.deleteBot(betaId)
  const newGammaScript = join(root, 'new-gamma.json')
  writeFileSync(newGammaScript, JSON.stringify([{ match: '', reply: 'NO_REPLY' }]))
  const newGammaId = store.createBot('Gamma', { adapter: 'scripted', model: 'v1', extra_args: ['--script', newGammaScript] }, 'Fresh Gamma')
  store.addToRoster(sid, newGammaId)
  await bus.sendHumanMessage(sid, '@Athena after replacement')
  const histText = runCli(['history', '--cwd', workDir])
  // Note: betaId posted "Beta got it." with from_name="Gamma" (since it was renamed right before replying).
  // Now betaId is deleted and newGammaId owns "Gamma", so displaySender must render "Gamma (former)"!
  check('Deleted bot with reused name renders "(former)" in history and announces replacement in warm-resume',
    store.readHistory(sid).at(-1)?.text === 'Met new Gamma.' && histText.includes('Gamma (former)'))

  // 7. Dreaming uses display names in prompt/history while locking & recording by immutable ID.
  const dreamRes = await runDream(runtime, { botId: museId, force: true })
  check('Dreaming runs under immutable botId while addressing the bot by its current display name',
    dreamRes.length === 1 && dreamRes[0].botId === museId && Boolean(store.getDreams().bots[museId]))

  // 8. TUI /bot parity + multiline slash command leak prevention.
  const tuiOut = runCli(['--cwd', workDir], [
    '/bot list',
    '/bot create Scout adapter=scripted model=v1 soul="Explore options"',
    '/bot show Scout',
    '/bot rename Scout Explorer',
    '/bot default Explorer',
    '/bot default Athena',
    '/bot rm Explorer',
    '/exit',
  ].join('\n') + '\n')
  check('TUI /bot supports full create/show/rename/default/rm parity with CLI and Desktop',
    tuiOut.includes('Created bot Scout') && tuiOut.includes('Renamed Scout -> Explorer') &&
    tuiOut.includes('Default bot set to Explorer') && tuiOut.includes('Deleted bot Explorer'))

  // Multiline known slash command (via bracketed paste in TTY) must reject instead of leaking to chat.jsonl!
  const beforeCount = store.readHistory(sid).length
  const ttyShim = `
    Object.assign(process.stdin, { isTTY: true, setRawMode() {} })
    Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 24 })
  `
  const multiTui = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(ttyShim), cli, '--cwd', workDir,
  ], {
    input: '\x1b[200~/bot rename Athena Bad\nExtra\x1b[201~\r/exit\r',
    cwd: workDir, encoding: 'utf8', timeout: 8000,
    env: { ...process.env, YAJI_HOME: home, YAJI_SUPERVISED: '0', YAJI_DREAM_DELAY_MS: '60000', TERM: 'dumb', NO_COLOR: '1' },
  })
  assert.equal(multiTui.status, 0, multiTui.stderr)
  check('Known slash commands never leak to chat.jsonl when split across lines',
    store.readHistory(sid).length === beforeCount && multiTui.stdout.includes('does not accept multiple lines'))

  // 9. Cross-machine Git-sync duplicate name self-healing + doctor detection.
  const dupId = store.createBot('TempDup', { adapter: 'scripted', model: 'v1' })
  writeFileSync(store.botMetaPath(dupId), stringify({ name: 'Gamma', created_at: new Date().toISOString() }))
  assert.throws(() => store.resolveBot('Gamma'), /Ambiguous bot name "Gamma".*Use the bot id/)
  const docDup = runCli(['doctor', '--cwd', workDir], undefined, 1)
  assert.match(docDup, /Duplicate bot name "Gamma"/)
  const healOut = runCli(['bot', 'rename', dupId, 'GammaTwo'])
  check('Git-sync duplicate names do not crash Store, are flagged by doctor, and self-heal via immutable ID rename',
    healOut.includes(`Renamed Gamma -> GammaTwo (${dupId})`) && store.resolveBot('GammaTwo') === dupId)

  // 10. Concurrent multi-process bot create with identical name races safely via bots.lock (1 succeeds, 1 fails).
  const spawnCreate = () => {
    const child = spawn(process.execPath, [cli, 'bot', 'create', 'RacerBot', '--adapter', 'scripted'], {
      cwd: workDir, env: { ...process.env, YAJI_HOME: home, YAJI_SUPERVISED: '0' },
    })
    return once(child, 'close').then(([code]) => code)
  }
  const codes = (await Promise.all([spawnCreate(), spawnCreate()])).sort()
  check('Two concurrent OS processes creating the same bot name race safely via bots.lock with zero duplicates',
    codes[0] === 0 && codes[1] !== 0 && store.duplicateBotNames().length === 0)
}
