import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { formatExplain } from '../../src/core/context.ts'
import { envelopeReader, parseBotEnvelope, parseHumanAddress } from '../../src/core/bus.ts'
import { runCli } from '../../src/plugins/cli-harness.ts'
import type { Scene } from '../runner.ts'

export default async function routing({ bot, space, store, bus, events, log, check }: Scene) {
  log('setup', 'Fresh directory · coder + reviewer · no project')
  const id = space('work')
  bot('coder', [
    { match: 'multi-part', reply: '[[to: human]]\nWorking\n\n[[to: human, reviewer]]\n\nFinished',
      chunks: ['[[to: human]]\nWork', 'ing\n\n[', '[to: human, rev', 'iewer]]\n\nFinished'] },
    { match: 'late-only', reply: 'Working\n[[TO: @user, @reviewer, coder, reviewer]]\nFinished' },
    { match: 'trailing-tag', reply: 'Working[[to: human, reviewer]]\nFinished',
      chunks: ['Work', 'ing[[t', 'o: human, rev', 'iewer]]\nFinished'] },
    { match: 'Build', reply: 'I can implement it.' },
    { match: 'parser', reply: '[[to: you]]\nParser ready (turn {turn}).', chunks: ['\n[[T', 'o: y', 'ou]]\r', '\nPar', 'ser ready (turn 2).'] },
    { match: 'tests', reply: '[[to: USER]]\nI am coder, not @coder' },
    { match: 'delegate', reply: '[[to: reviewer]]\nPlease review.' },
  ])
  bot('reviewer', [
    { match: 'Finished', reply: '[[to: human]]\nReviewed final report' },
    { match: 'recap', reply: '[[to: human]]\nReviewed {history}' },
    { match: 'Please review.', reply: '[[to: human]]\nLooks good.' },
    { match: '', reply: 'NO_REPLY', chunks: ['N', 'O_', 'REPLY\n'] },
  ])
  store.setRoster(id, ['coder', 'reviewer'])
  bot('editor', [])
  const names = ['arch', 'coder', '小雅', '小雅集']
  for (const [input, to, text] of [
    ['@arch插队', 'arch', '插队'], ['@arch@coder看看', 'arch,coder', '看看'],
    ['@all看看', '', '看看'], ['@小雅集看看', '小雅集', '看看'], ['@小雅OK', '小雅', 'OK'],
  ]) {
    const parsed = parseHumanAddress(input, names)
    assert.equal(parsed.to.join(), to)
    assert.equal(parsed.text, text)
  }
  check('Adjacent names and CJK text resolve longest-first without consuming packages or identifiers',
    ['@arch/pkg', '@archive', '@arch2', '@arch.ts', '@arch-dev', '@allowed'].every(input =>
      parseHumanAddress(input, names).text === input))
  const multi = bus.preview(id, 'coder', '@coder、@reviewer：一起检查').message
  check('Chinese separators address both bots and strip only the prefix',
    multi.to.join() === 'coder,reviewer' && multi.text === '一起检查')
  for (const [input, error] of [
    ['@codre: test', /Unknown @codre — did you mean @coder/],
    ['@coderfix test', /Missing space after @coder.*@all/],
    ['@coder2 test', /Missing space after @coder/],
    ['@editor test', /not in this room's roster.*\/roster add editor/],
    ['@editor看看', /not in this room/],
    ['@coder', /Missing message/], ['@coder, @reviewer： ', /Missing message/], ['@all', /Missing message/],
  ] as const) {
    assert.throws(() => bus.preview(id, 'coder', input), error)
    await assert.rejects(bus.sendHumanMessage(id, input), error)
  }
  check('Typos, missing spaces and absent bots neither post nor wake anyone', !events.length && !store.readHistory(id).length)
  for (const input of ['@coder/a test', '@coder.ts', '@coder-dev', '@coder_2', '@allowed', '@all @codre test', '@all @coderfix test']) {
    const message = bus.preview(id, 'coder', input).message
    assert.deepEqual(message.to, [])
    assert.equal(message.text, input.replace(/^@all /, ''))
  }

  const cold = formatExplain(bus.preview(id, 'coder', 'Build a CLI'))
  check('Cold explain names participants and teaches the envelope protocol',
    ['cold-start', 'SOUL.md', 'You are coder in', 'Participants: human, reviewer.', '[[to: human]]',
      'yaji history --from A', 'Unmentioned:', 'NO_REPLY'].every(s => cold.includes(s)))
  const body = 'Build a CLI. Note about @reviewer in text'
  const broadcast = await bus.sendHumanMessage(id, body)
  assert(broadcast)
  check('Mid-message names stay in the body of a broadcast', !broadcast.to.length && broadcast.text === body)
  check('Broadcast wakes both bots before the first reply',
    events.filter(e => e.type === 'turn' && e.plan.message.seq === 1).length === 2 &&
    events.findLastIndex(e => e.type === 'turn' && e.plan.message.seq === 1) <
    events.findIndex(e => e.type === 'message' && e.message.seq === 2))
  check('Reviewer stays silent and only the coder reply is logged',
    events.some(e => e.type === 'no_reply' && e.botId === 'reviewer') &&
    store.readHistory(id).map(m => m.from).join() === 'human,coder')

  check('Missing bot header broadcasts to the other bot only',
    !store.readHistory(id)[1].to.length && events.some(e => e.type === 'route' && e.seq === 2 && e.targets.join() === 'reviewer'))
  const targeted = await bus.sendHumanMessage(id, '@coder：implement the parser')
  assert(targeted)
  check('Leading address is stripped from the body', targeted.to.join() === 'coder' && targeted.text === 'implement the parser')
  await bus.sendHumanMessage(id, '@coder: run tests')
  const rows = store.readHistory(id)
  check('Replies to you and USER wake nobody and leave reviewer at #2',
    rows[3].text === 'Parser ready (turn 2).' && rows[5].text === 'I am coder, not @coder' &&
    rows[3].to.join() === 'human' && rows[5].to.join() === 'human' &&
    !events.some(e => e.type === 'route' && [4, 6].includes(e.seq)) &&
    store.getSession(id, 'reviewer')?.last_seq === 2)
  const stream = events.flatMap(e => e.type === 'delta' ? [e.chunk] : []).join('')
  check('Split headers and silence markers never reach the stream',
    stream === 'I can implement it.Parser ready (turn 2).I am coder, not @coder')
  const text = '@reviewer recap'
  const preview = bus.preview(id, 'reviewer', text)
  const explain = formatExplain(preview)
  check('Warm explain shows only the incoming frame and the #3..#6 gap',
    preview.sections.length === 0 && explain.includes('warm-resume') && explain.includes('yaji history --from 3 --to 6'))
  await bus.sendHumanMessage(id, text)
  const reply = store.readHistory(id, { from: 8, to: 8 })[0]
  check('Reviewer resolved yaji on child PATH and quoted the four missing lines',
    existsSync(join(store.home, 'runtime/bin/yaji')) &&
    events.some(e => e.type === 'history' && e.botId === 'reviewer' && e.from === 3 && e.to === 6) &&
    reply.from === 'reviewer' && rows.slice(2).every(m => reply.text.includes(`#${m.seq} “${m.text}”`)))
  await bus.sendHumanMessage(id, '@coder delegate')
  const history = store.readHistory(id)
  check('Explicit bot envelope wakes only reviewer, with continuous #seq and clean bodies',
    events.some(e => e.type === 'route' && e.seq === 10 && e.targets.join() === 'reviewer') &&
    history[9].to.join() === 'reviewer' && history[10].text === 'Looks good.' && history.length === 11 &&
    history.every((m, i) => m.seq === i + 1 && m.text !== 'NO_REPLY' && !/\[\[to:/i.test(m.text)))

  for (const [input, expected] of [
    ['multi-part', 'Working\n\nFinished'],
    ['late-only', 'Working\nFinished'],
    ['trailing-tag', 'Working\nFinished'],
  ]) {
    const start = events.length
    const sent = await bus.sendHumanMessage(id, '@coder ' + input)
    assert(sent)
    const [report, review] = store.readHistory(id, { from: sent.seq + 1 })
    const deltas = events.slice(start).flatMap(e => e.type === 'delta' && e.botId === 'coder' ? [e.chunk] : [])
    check(input + ' uses the last valid envelope for delivery and strips it from stream and history',
      report.to.join() === 'human,reviewer' && report.text === expected && deltas.join('') === expected &&
      review?.from === 'reviewer' && review.text === 'Reviewed final report')
  }
  const code = [
    'To: all',
    'To: user',
    'To: fix something',
    'Use `[[to: reviewer]]` and ``[[to: all]]`` inline.',
    '~~~~md', '~~~', '[[to: reviewer]]', '~~~~',
    '```js', '[[to: reviewer]]', '', '', '```',
    '[[to: reviewer, unknown]]',
    '[[to: <recipients>]]',
  ].join('\n')
  const parse = (text: string) => parseBotEnvelope(text, 'coder', ['coder', 'reviewer'])
  assert.deepEqual(parse('[[to: human]]\n' + code), { to: ['human'], text: code })
  assert.deepEqual(parse(code + '\n\n[[to: human]]'), { to: ['human'], text: code })
  assert.deepEqual(parse('To: fix the bug\nDetails here.'), { to: [], text: 'To: fix the bug\nDetails here.' })
  assert.deepEqual(parse('[[to: human]]\nNO_REPLY\nmeans silence'), { to: ['human'], text: 'NO_REPLY\nmeans silence' })
  assert.deepEqual(parse('[[to: human]]\nA\n[[to: reviewer]]\nB\n[[to: all]]\nC'), { to: [], text: 'A\nB\nC' })
  assert.deepEqual(parse('Working [[to: reviewer]] Finished'), { to: ['reviewer'], text: 'Working Finished' })
  assert.deepEqual(parse('Done. [[to: human]]'), { to: ['human'], text: 'Done.' })
  assert.deepEqual(parse('[[to: all]]\nNO_REPLY'), { noReply: true })
  assert.deepEqual(parse('[[to: coder]]\nTalking to myself'), { to: ['human'], text: 'Talking to myself' })
  // Verify runCli accumulates multi-step tool-call segments and keeps onDelta byte-identical to result.text.
  const cliScript = [
    'console.log(JSON.stringify({ t: "s", id: "sess-1" }))',
    'console.log(JSON.stringify({ t: "d", s: "[[to: human]]\\nChecking." }))',
    'console.log(JSON.stringify({ t: "a", s: "reading file" }))',
    'console.log(JSON.stringify({ t: "c", s: "[[to: human]]\\nChecking." }))',
    'console.log(JSON.stringify({ t: "d", s: "Done." }))',
    'console.log(JSON.stringify({ t: "c", s: "Done." }))',
    'console.log(JSON.stringify({ t: "f", s: "Checking.\\nDone." }))',
  ].join(';')
  let cliStream = ''
  const cliRes = await runCli<{ t: string; id?: string; s?: string }>({
    cwd: store.getSpace(id).cwd, botId: 'coder', prompt: '', attachments: [],
    config: { adapter: 'pi', model: '' }, signal: new AbortController().signal,
    onDelta: c => { cliStream += c },
  }, process.execPath, ['-e', cliScript], (ev, reply) => {
    if (ev.t === 's') reply.sessionId = ev.id
    if (ev.t === 'd' && ev.s) reply.delta(ev.s)
    if (ev.t === 'a' && ev.s) reply.activity(ev.s)
    if (ev.t === 'c' && ev.s) reply.complete(ev.s)
    if (ev.t === 'f' && ev.s) reply.finish?.(ev.s)
  })
  assert.equal(cliRes.text, '[[to: human]]\nChecking.\n\nDone.')
  assert.equal(cliStream, cliRes.text)
  assert.deepEqual(parse(cliRes.text), { to: ['human'], text: 'Checking.\n\nDone.' })
  // Byte/char-by-char streaming must produce identical text and recipients to full-string parsing.
  for (const sample of [
    '[[to: human]]\n' + code,
    code + '\n\n[[to: human]]',
    'To: fix the bug\nDetails here.',
    '[[to: human]]\nA\n[[to: reviewer]]\nB\n[[to: all]]\nC',
    'Working [[to: reviewer]] Finished',
    'Working[[to: human, reviewer]]\nFinished',
    'Done. [[to: human]]',
    '[[to: human]]\nNO_REPLY\nmeans silence',
    '[[to: all]]\nNO_REPLY',
  ]) {
    let streamed = ''
    const reader = envelopeReader(['coder', 'reviewer'], 'coder', chunk => { streamed += chunk })
    let to: string[] = []
    for (const ch of sample) to = reader(ch, false)
    to = reader('', true)
    const whole = parse(sample)
    if ('noReply' in whole) assert.equal(streamed.trim(), '', sample)
    else assert.deepEqual({ to, text: streamed }, whole, sample)
  }
  log('✓', 'Bare prose To:, fenced/inline code and invalid tags stay literal; valid [[to: ...]] works anywhere (1-char parity)', 32)
}
