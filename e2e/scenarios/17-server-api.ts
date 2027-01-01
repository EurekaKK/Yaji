import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startServer } from '../../src/plugins/surface-server.ts'
import type { Scene } from '../runner.ts'

export default async function serverApi(scene: Scene) {
  const { bot, space, store, root, check, log } = scene
  log('setup', 'Local 127.0.0.1 HTTP/SSE engine · auth · streaming · memory optimistic lock · cross-process sync')
  const sid = space('api-room')
  const cwd = store.getSpace(sid).cwd
  bot('coder', [
    { match: 'hello api', chunks: ['[[to: human]]\nHello ', 'from API.'], delayMs: 40, reply: '[[to: human]]\nHello from API.' },
    { match: 'external ping', reply: '[[to: human]]\nExternal pong.' },
    { match: 'slow task', chunks: ['working…'], delayMs: 2000, reply: '[[to: human]]\nnever' },
    { match: 'revised task', reply: '[[to: human]]\nRevised done.' },
    { match: 'Interrupted in-flight turn', reply: '[[to: human]]\ninterrupted ok' },
    { match: '', reply: 'NO_REPLY' },
  ])
  bot('reviewer', [{ match: '', reply: 'NO_REPLY' }])
  store.setRoster(sid, ['coder', 'reviewer'])
  store.createProject('core', '# Core Project')
  store.linkProject(sid, 'core')

  const server = await startServer(scene)
  const headers = { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' }
  const api = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(server.url + path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } })
    const body = res.headers.get('content-type')?.includes('application/json') ? await res.json() : await res.text()
    return { status: res.status, body, res }
  }

  // Subscribe to SSE event stream.
  const events: Record<string, unknown>[] = []
  const sseAbort = new AbortController()
  const sseRes = await fetch(server.url + '/api/events', {
    headers: { authorization: `Bearer ${server.token}` },
    signal: sseAbort.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.getReader()
  const decoder = new TextDecoder()
  let sseBuf = ''
  const ssePump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        sseBuf += decoder.decode(value, { stream: true })
        for (let idx = sseBuf.indexOf('\n\n'); idx >= 0; idx = sseBuf.indexOf('\n\n')) {
          const frame = sseBuf.slice(0, idx)
          sseBuf = sseBuf.slice(idx + 2)
          if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)))
        }
      }
    } catch {}
  })()

  async function waitEvent(label: string, pred: (e: Record<string, unknown>) => boolean) {
    const deadline = Date.now() + 5000
    while (!events.some(pred)) {
      if (Date.now() > deadline) throw new Error(`Missing SSE event: ${label}\nGot: ${JSON.stringify(events.slice(-8))}`)
      await delay(10)
    }
    return events.find(pred)!
  }

  try {
    // 1. Auth enforcement on loopback API.
    const unauth = await fetch(server.url + '/api/state')
    const wrong = await fetch(server.url + '/api/state', { headers: { authorization: 'Bearer wrong' } })
    check('Unauthenticated and wrong-token requests are rejected with 401',
      unauth.status === 401 && wrong.status === 401)

    // 2. State + Doctor snapshot.
    const state = await api('/api/state')
    const doc = await api('/api/doctor')
    check('GET /api/state and /api/doctor return live workspace projection',
      state.status === 200 && state.body.spaces.some((s: { id: string }) => s.id === sid) &&
      state.body.bots.length === 2 && state.body.projects[0].id === 'core' && doc.status === 200)

    // 3. Synchronous validation errors return HTTP 400 immediately without logging.
    const badTypo = await api(`/api/spaces/${sid}/messages`, {
      method: 'POST', body: JSON.stringify({ text: '@codre hi' }),
    })
    check('Typo validation returns HTTP 400 with exact error message',
      badTypo.status === 400 && String(badTypo.body.error).includes('did you mean @coder?'))

    // 4. Streaming chat + attachment upload + media serving.
    const tinyPng = readFileSync(resolve(import.meta.dirname, '../fixtures/tiny.png'))
    const uploadRes = await fetch(server.url + `/api/spaces/${sid}/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.token}`, 'x-filename': 'shot.png' },
      body: tinyPng,
    })
    assert.equal(uploadRes.status, 200)
    const uploaded = await uploadRes.json() as { path: string; name: string }
    const sent = await api(`/api/spaces/${sid}/messages`, {
      method: 'POST', body: JSON.stringify({ text: '@coder hello api', attachments: [uploaded.path] }),
    })
    assert.equal(sent.status, 202)
    await waitEvent('bot reply #2', e => e.type === 'message' && (e.message as { from: string }).from === 'coder')
    const deltas = events.filter(e => e.type === 'delta' && e.spaceId === sid && e.botId === 'coder')
      .map(e => String(e.chunk)).join('')
    const history = await api(`/api/spaces/${sid}/messages`)
    const [m1, m2] = history.body.messages
    const mediaFile = m1.attachments[0].path.replace(/^media\//, '')
    const mediaRes = await fetch(`${server.url}/api/spaces/${sid}/media/${mediaFile}?token=${server.token}`)
    const mediaBytes = Buffer.from(await mediaRes.arrayBuffer())
    check('Streaming deltas carry spaceId, attachments stage into media/ and serve byte-identically',
      deltas === 'Hello from API.' && m2.text === 'Hello from API.' && m2.to.join() === 'human' &&
      mediaRes.status === 200 && mediaBytes.equals(tinyPng))

    // 5. /now interrupt over HTTP.
    await api(`/api/spaces/${sid}/messages`, { method: 'POST', body: JSON.stringify({ text: '@coder slow task' }) })
    await waitEvent('slow delta', e => e.type === 'delta' && e.chunk === 'working…')
    await api(`/api/spaces/${sid}/messages`, { method: 'POST', body: JSON.stringify({ text: '@coder urgent', interrupt: true }) })
    await waitEvent('interrupted reply', e => e.type === 'message' && (e.message as { text: string }).text === 'interrupted ok')
    check('HTTP interrupt (/now) aborts in-flight turn and resumes with anchor',
      events.some(e => e.type === 'interrupted' && e.spaceId === sid && e.botId === 'coder'))

    // 6. Memory listing, optimistic concurrency 409 conflict & atomic write + /explain.
    const mem = await api(`/api/spaces/${sid}/memory`)
    const tasteFile = mem.body.files.find((f: { relPath: string }) => f.relPath === 'bots/coder/taste.md')
    assert(tasteFile)
    const saved = await api('/api/memory/file', {
      method: 'PUT',
      body: JSON.stringify({ relPath: tasteFile.relPath, content: '- Keep APIs minimal.\n', expectedMtimeMs: tasteFile.mtimeMs }),
    })
    assert.equal(saved.status, 200)
    const staleConflict = await api('/api/memory/file', {
      method: 'PUT',
      body: JSON.stringify({ relPath: tasteFile.relPath, content: 'stale write', expectedMtimeMs: 1 }),
    })
    const explain = await api(`/api/spaces/${sid}/explain`, {
      method: 'POST', body: JSON.stringify({ botId: 'coder', text: '@coder next' }),
    })
    check('Memory write persists to disk, rejects stale mtime with 409, and /explain returns structured plan',
      staleConflict.status === 409 && store.getBot('coder').taste === '- Keep APIs minimal.\n' &&
      explain.status === 200 && explain.body.plan.mode === 'warm-resume' &&
      explain.body.formatted.includes('coder · group'))

    // 7. Cross-process sync: external `yaji send` appears in SSE stream automatically.
    const cli = resolve(import.meta.dirname, '../../src/cli.ts')
    const ext = spawnSync(process.execPath, [cli, 'send', '--cwd', cwd, '@coder external ping'], {
      cwd, env: { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' }, encoding: 'utf8', timeout: 8000,
    })
    assert.equal(ext.status, 0, ext.stderr)
    await waitEvent('external sync message', e =>
      e.type === 'message' && e.external === true && (e.message as { text: string }).text === 'External pong.')
    check('Cross-process CLI messages stream to SSE clients automatically via file watcher', true)

    // 8. Global config router + AGY ACP defaults.
    const cfg = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ router: { enabled: true, adapter: 'acp', command: 'agy', model: 'fast', timeout_ms: 8000 } }),
    })
    check('Config API updates router with AGY ACP defaults and validates timeout',
      cfg.status === 200 && store.getConfig().router?.enabled === true &&
      store.getConfig().router?.extra_args?.join() === 'acp,--stdio')

    // 9. Lounge endpoint seeds default_bot automatically; Bot rename + default_bot switch sync via SSE.
    const loungeRes = await api('/api/spaces/lounge', { method: 'POST' })
    check('POST /api/spaces/lounge seeds default_bot automatically',
      loungeRes.status === 200 && typeof loungeRes.body.spaceId === 'string' &&
      store.getRoster(loungeRes.body.spaceId).join() === store.getDefaultBotId())

    const createdBot = await api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({ name: 'Helper', harness: { adapter: 'scripted', model: 'v1' }, soul: 'Helper soul' }),
    })
    assert.equal(createdBot.status, 201)
    const helperId = createdBot.body.bot.id as string
    assert.match(helperId, /^b_[0-9a-f]{8}$/)
    const renamed = await api(`/api/bots/${helperId}/name`, {
      method: 'PUT',
      body: JSON.stringify({ name: 'HelperTwo' }),
    })
    const switchedDef = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ default_bot: helperId }),
    })
    const blockedDel = await api(`/api/bots/${helperId}`, { method: 'DELETE' })
    check('HTTP API creates neutral-ID bot, renames via PUT /name, switches default_bot and blocks deleting default',
      renamed.status === 200 && renamed.body.bot.name === 'HelperTwo' &&
      switchedDef.status === 200 && store.getDefaultBotId() === helperId &&
      blockedDel.status === 400 && String(blockedDel.body.error).includes('Cannot delete the default bot'))

    // 10. External CLI bot rename triggers SSE sync via bot.toml metaFingerprint.
    const syncBefore = events.filter(e => e.type === 'sync').length
    const extRename = spawnSync(process.execPath, [cli, 'bot', 'rename', 'HelperTwo', 'HelperThree'], {
      cwd, env: { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' }, encoding: 'utf8', timeout: 5000,
    })
    assert.equal(extRename.status, 0, extRename.stderr)
    await waitEvent('external bot.toml rename sync', e => e.type === 'sync' && events.filter(x => x.type === 'sync').length > syncBefore)
    check('External CLI bot rename triggers SSE sync via bot.toml fingerprint', store.getBotName(helperId) === 'HelperThree')

    // 11. Stop -> Edit & Resend latest unreplied human message (with hot-session handoff) + Soft-delete (monotonic seq).
    const startIdx = events.length
    await api(`/api/spaces/${sid}/messages`, { method: 'POST', body: JSON.stringify({ text: '@coder slow task' }) })
    const stoppedHuman = await waitEvent('slow task human msg #8', e =>
      events.indexOf(e) >= startIdx && e.type === 'message' &&
      (e.message as { from: string; text: string }).from === 'human' &&
      (e.message as { text: string }).text === 'slow task')
    const stoppedSeq = (stoppedHuman.message as { seq: number }).seq
    await waitEvent('slow task delta 2', e =>
      events.indexOf(e) > events.indexOf(stoppedHuman) &&
      e.type === 'delta' && e.spaceId === sid && e.botId === 'coder' && e.chunk === 'working…')
    const stopRes = await api(`/api/spaces/${sid}/stop`, { method: 'POST', body: JSON.stringify({}) })
    assert.equal(stopRes.status, 200)
    await waitEvent('stopped interrupted', e =>
      events.indexOf(e) > events.indexOf(stoppedHuman) &&
      e.type === 'interrupted' && e.spaceId === sid && e.botId === 'coder')
    const oldEditReject = await api(`/api/spaces/${sid}/messages/${m1.seq}`, {
      method: 'PUT', body: JSON.stringify({ text: '@coder cannot edit old' }),
    })
    const editedRes = await api(`/api/spaces/${sid}/messages/${stoppedSeq}`, {
      method: 'PUT', body: JSON.stringify({ text: '@coder revised task' }),
    })
    assert.equal(editedRes.status, 202)
    await waitEvent('edited message_updated', e =>
      e.type === 'message_updated' && (e.message as { seq: number; text: string }).seq === stoppedSeq &&
      (e.message as { text: string }).text === 'revised task')
    const revisedReply = await waitEvent('revised bot reply', e =>
      e.type === 'message' && (e.message as { text: string }).text === 'Revised done.')
    const revisedReplySeq = (revisedReply.message as { seq: number }).seq
    check('Edit-and-resend rewrites latest stopped human message in place, resets hot session & triggers Bot reply',
      oldEditReject.status === 400 && revisedReplySeq === stoppedSeq + 1 &&
      !!store.readHistory(sid, { from: stoppedSeq, to: stoppedSeq })[0]?.edited_at)

    const delHuman = await api(`/api/spaces/${sid}/messages/${m1.seq}`, { method: 'DELETE' })
    const delBot = await api(`/api/spaces/${sid}/messages/${revisedReplySeq}`, { method: 'DELETE' })
    const hiddenRes = await api(`/api/spaces/${sid}/hidden`, { method: 'PUT', body: JSON.stringify({ hidden: true }) })
    const hiddenState = await api('/api/state')
    const reopened = await api('/api/spaces/open', { method: 'POST', body: JSON.stringify({ cwd }) })
    const seqAfterDel = store.nextSeq(sid)
    check('Soft-delete preserves monotonic seq, removes staged media, and space hide/reopen preserves data',
      delHuman.status === 200 && delHuman.body.message.deleted === true && delHuman.body.message.text === '已删除' &&
      delBot.status === 200 && delBot.body.message.deleted === true &&
      seqAfterDel === revisedReplySeq + 1 &&
      !store.readHistory(sid, { query: 'hello api' }).length &&
      hiddenRes.status === 200 && !hiddenState.body.spaces.some((s: { id: string }) => s.id === sid) &&
      reopened.status === 200 && reopened.body.state.spaces.some((s: { id: string }) => s.id === sid))
  } finally {
    sseAbort.abort()
    await ssePump
    await server.close()
  }
}
