import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Scene } from '../runner.ts'

export default async function acp({ bus, host, store, space, root, events, check, dispose }: Scene) {
  const sid = space('acp')
  const worker = resolve(import.meta.dirname, '../fixtures/acp-worker.ts')
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve(import.meta.dirname, '../../src/cli.ts'), ...args],
    { cwd: store.getSpace(sid).cwd, env: { ...process.env, YAJI_HOME: store.home }, timeout: 5000, encoding: 'utf8' })
  const audit = () => readFileSync(join(store.home, 'acp.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const calls = (method: string) => audit().filter(e => e.method === method)
  const send = (msg: string) => bus.sendHumanMessage(sid, msg)
  const last = () => store.readHistory(sid).at(-1)!
  const args = ['bot', 'create', 'one', '--adapter', 'acp', '--model', 'pro']
  assert.match(cli(...args).stderr, /--command/)
  assert.equal(cli(...args, '--command', process.execPath, '--extra-args', JSON.stringify([worker]), '--effort', 'low', '--permission', 'full').status, 0)
  const oneId = store.resolveBot('one')
  const config = store.getHarness(oneId)
  const twoId = store.createBot('two', { ...config, permission: 'default' })
  store.setRoster(sid, [oneId, twoId])
  await send('hello')
  const one = store.getSession(sid, oneId)!
  const two = store.getSession(sid, twoId)!
  const pid = audit()[0].pid
  const rows = store.readHistory(sid)
  check('One ACP child multiplexes two sessions, including per-session permission decisions',
    calls('initialize').length === 1 && one.session_id !== two.session_id && one.command === process.execPath &&
    rows.some(m => m.from === oneId && m.from_name === 'one' && m.text === `${one.session_id} · yes`) &&
    rows.some(m => m.from === twoId && m.from_name === 'two' && m.text === `${two.session_id} · cancelled`))
  check('Model, effort, activity and split envelopes work end to end',
    calls('session/set_config_option').map(e => e.params.configId + '=' + e.params.value).sort().join() ===
      'engine=pro,engine=pro,thought_level=low,thought_level=low' &&
    events.some(e => e.type === 'activity' && e.text === 'running cat probe.txt') &&
    events.some(e => e.type === 'activity' && e.text === 'thinking…') &&
    events.flatMap(e => e.type === 'delta' && e.botId === oneId ? [e.chunk] : []).join('') === `${one.session_id} · yes`)

  const mpStart = events.length
  await send('@one MULTIPART')
  const mpDeltas = events.slice(mpStart).flatMap(e => e.type === 'delta' && e.botId === oneId ? [e.chunk] : []).join('')
  check('ACP inserts a paragraph break after tool calls and strips late [[to: ...]] tags cleanly',
    last().from === oneId && last().to.join() === 'human' &&
    last().text === 'Checking file.\n\nChecked ok.' && mpDeltas === last().text)

  const image = resolve(import.meta.dirname, '../fixtures/tiny.png')
  const audio = join(root, 'sound.wav')
  writeFileSync(audio, 'test audio')
  await bus.sendHumanMessage(sid, '@one media', { attachments: [image, audio] })
  const blocks = calls('session/prompt').at(-1).params.prompt
  check('Native media blocks stay out of the log and warm turns skip setup',
    blocks[1].type === 'image' && blocks[1].data === readFileSync(image, 'base64') &&
    blocks[2].type === 'audio' && blocks[2].data === readFileSync(audio, 'base64') &&
    !readFileSync(store.chatPath(sid), 'utf8').includes(blocks[1].data) &&
    calls('session/new').length === 2 && !calls('session/resume').length)

  let started = Promise.withResolvers<void>()
  host.onMessage(e => { if (e.type === 'activity' && e.botId === oneId) started.resolve() })
  const hold = send('@one HOLD')
  await Promise.race([started.promise, hold.then(() => { throw new Error('Expected a pending ACP prompt') })])
  await Promise.all([hold, bus.sendHumanMessage(sid, '@one urgent', { interrupt: true })])
  const [cancel] = calls('session/cancel')
  check('Native cancel is a notification and /now reuses the same process and session',
    cancel.id === undefined && cancel.params.sessionId === one.session_id && audit().every(e => e.pid === pid) &&
    calls('session/prompt').at(-1).params.prompt[0].text.includes('Interrupted in-flight turn') &&
    last().text === `${one.session_id} · yes`)
  started = Promise.withResolvers<void>()
  const pending = send('@one HOLD')
  await Promise.race([started.promise, pending.then(() => { throw new Error('Expected a pending ACP prompt') })])
  const results = await Promise.allSettled([pending, send('@two CRASH')])
  assert(results.every(r => r.status === 'rejected'))
  await send('@one reconnect')
  const [resume] = calls('session/resume')
  check('Crash rejects all inflight requests, then reconnects with resume and ignores replay',
    resume.pid !== pid && resume.params.sessionId === one.session_id && last().text === `${one.session_id} · yes`)
  store.setHarness(oneId, { ...config, extra_args: [worker, '--load'] })
  await send('@one load')
  check('A load-only server uses set_model without leaking replayed history',
    calls('session/load').length === 1 && calls('session/set_model')[0].params.modelId === 'pro' &&
    !events.some(e => e.type === 'delta' && e.chunk.includes('HISTORY')))
  await dispose()
  function gone(pid: number) {
    try { process.kill(pid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
  }
  check('dispose reaps every ACP child', calls('initialize').every(e => gone(e.pid)))
  const sent = cli('send', '@one standalone')
  assert.equal(sent.status, 0, sent.stderr)
  check('CLI exits cleanly after a standalone ACP send', gone(audit().at(-1).pid))
  assert.equal(cli('bot', 'set-harness', 'one', '--command', 'node').status, 0)
  check('Changing the command triggers an anchored handoff', bus.preview(sid, oneId, 'next').mode === 'handoff')
}
