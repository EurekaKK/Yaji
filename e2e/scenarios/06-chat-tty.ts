import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { Scene } from '../runner.ts'

// Run the real CLI and readline with terminal geometry on pipes, without a PTY dependency.
const terminal = `
  Object.assign(process.stdin, { isTTY: true, setRawMode() {} })
  Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 })
`

export default async function tty({ bot, space, store, check, log, root }: Scene) {
  log('setup', '100 × 30 terminal · asynchronous reply during a two-row Chinese draft')
  const id = space('room')
  bot('astra', [
    { match: 'Dream:', reply: 'NO_CHANGES', delayMs: 150 },
    { match: 'test', chunks: ['[[to: human]]\nfirst\nline'], delayMs: 250, reply: '[[to: human]]\nfirst\nmiddle\nlast' },
    { match: '粘贴', activities: ['reading a.ts', 'running pnpm e2e'], delayMs: 180,
      chunks: ['[[to: human]]\npreview'], reply: '[[to: human]]\n## 结果\n**通过**' },
    { match: 'manual', reply: '[[to: human]]\ncontinued' },
    { match: 'long job', reply: '[[to: human]]\nabandoned', chunks: ['working hard'], delayMs: 3000 },
    { match: 'Interrupted in-flight turn on #8', reply: '[[to: human]]\nresuming #8' },
    { match: '截图', reply: '[[to: human]]\nreceived {attachments}' },
  ])
  store.setRoster(id, ['astra'])
  store.appendMessage(id, { from: 'human', to: [], text: 'Earlier chat' })
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const start = () => spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(terminal), cli], {
    cwd: store.getSpace(id).cwd,
    env: { ...process.env, TERM: 'xterm-256color', NO_COLOR: '1', YAJI_HOME: store.home,
      YAJI_SUPERVISED: '0', YAJI_RELOADED: '0', YAJI_DREAM_DELAY_MS: '10' },
  })
  let child = start()
  const closed = once(child, 'close')
  let output = ''
  child.stdout.setEncoding('utf8').on('data', data => { output += data })
  child.stderr.setEncoding('utf8').on('data', data => { output += data })
  async function waitFor(text: string, ready = () => stripVTControlCharacters(output).includes(text)) {
    const deadline = Date.now() + 4000
    while (!ready()) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Missing ${text}\n${output.slice(-800)}`)
      await delay(5)
    }
  }
  const latestFrame = () => {
    const start = output.lastIndexOf('\x1b[?2026h')
    return start >= 0 ? output.slice(start) : output
  }
  const rowText = (frame: string, row: number) => {
    const match = frame.match(new RegExp(`\\x1b\\[${row};1H\\x1b\\[2K([^\\x1b]*)`))
    return match?.[1] ?? ''
  }
  try {
    await waitFor('you > ')
    check('Pinned TUI sets DECSTBM scroll region and avoids alternate screen to preserve native scrollback & copy',
      output.includes('\x1b[1;26r') && !output.includes('\x1b[?1049h'))
    await waitFor('scheduled dream', () => !!store.getDreams().bots.astra)
    check('Scheduled dream displayed progress before the silent result', output.includes('· astra dreaming…'))
    child.stdin.write('@astra：test\r')
    await waitFor('astra thinking…')
    const draft = '未提交的中文草稿'.repeat(8)
    child.stdin.write(draft + '\x1b[D') // Leave the cursor one CJK character before the end.
    await waitFor('draft parked on row 29 col 33', () => latestFrame().includes('\x1b[29;33H'))
    const draftBeforeReply = latestFrame()
    const reply = 'astra  #3\n  first\n  middle\n  last'
    await waitFor(reply, () => stripVTControlCharacters(output).includes(reply) &&
      output.slice(output.lastIndexOf('last')).includes('\x1b[29;33H'))
    const finalFrame = latestFrame()
    check('Solo banner and direct messages omit redundant arrows', output.includes('[astra · 1-on-1]') &&
      output.includes('you  #2') && output.includes('you → all  #1'))
    check('Pinned input stays anchored at rows 28-29 and col 33 across activity, preview and committed reply',
      draftBeforeReply.includes('\x1b[28;1H\x1b[2Kyou > ') && finalFrame.includes('\x1b[28;1H\x1b[2Kyou > ') &&
      finalFrame.includes('\x1b[29;33H') && store.readHistory(id).length === 3 &&
      (rowText(finalFrame, 28) + rowText(finalFrame, 29)) === 'you > ' + draft)
    check('Stable bottom status bar stays pinned on row 30 with room, roster and /help',
      rowText(finalFrame, 30).includes('astra · 1-on-1') && rowText(finalFrame, 30).endsWith('(/help)'))
    check('Scheduled NO_CHANGES stayed off screen', !output.includes('NO_CHANGES'))
    check('Single-line preview hides the envelope, stays above separator and clears on completion',
      output.includes('astra: first line') && !output.includes('[[to: human]]') &&
      rowText(finalFrame, 26) === '' && rowText(finalFrame, 27).startsWith('────'))
    const manual = output.length
    child.stdin.write('\x05\x15/dream astra\r')
    await waitFor('astra dreaming…', () => output.slice(manual).includes('astra dreaming…'))
    child.stdin.write('/dream astra\r')
    await waitFor('astra is already dreaming')
    await waitFor('dream · astra · NO_CHANGES')
    check('Manual dream has live status, duplicate feedback and one result', output.split('NO_CHANGES').length === 2)
    child.stdin.write('/dream status\r')
    await waitFor('0 lines changed · NO_CHANGES')
    check('Dream result never redraws a stale status', !output.slice(output.indexOf('dream · astra · NO_CHANGES')).includes('astra dreaming…'))
    check('Dream status is read-only', store.readHistory(id).length === 3)
    bot('neon', [{ match: '粘贴', activities: ['checking'], delayMs: 90, fail: 'offline' }])
    child.stdin.write('/roster add @neon\r/history 2 3\r/roster remove neon\r')
    await waitFor('Switched to 1-on-1 with astra')
    check('Roster switches announce both modes and group history shows recipients',
      output.includes('Switched to group chat (2 bots · broadcast)') && output.includes('you → astra  #2') &&
      output.includes('astra → you  #3') && store.getRoster(id).join() === 'astra')
    child.stdin.write('/roster add neon\r\x1b[20')
    await delay(20)
    child.stdin.write('0~粘贴\r\n/quit\n\t**日志**\r尾行\x1b[201~')
    await waitFor('尾行')
    check('Bracketed paste stays editable until Enter', store.readHistory(id).length === 3)
    child.stdin.write('\r')
    await waitFor('· astra: reading a.ts')
    await waitFor('· neon: offline')
    await waitFor('· astra: running pnpm e2e')
    await waitFor('· astra: preview')
    await waitFor('astra → you  #5\n  结果\n  通过')
    const afterError = output.slice(output.indexOf('· neon: offline') + '· neon: offline'.length)
    check('Only the failed bot disappears, its error prints once and the survivor streams then commits',
      !afterError.includes('· neon:') && !afterError.includes('· neon thinking') &&
      afterError.includes('· astra: running pnpm e2e') &&
      afterError.includes('· astra: preview') && !afterError.includes('offline'))
    const history = store.readHistory(id, { from: 4 })
    const plain = () => stripVTControlCharacters(output)
    check('Unfenced human input retains literal Markdown and indentation in the committed echo',
      plain().includes('you → all  #4\n  粘贴\n  /quit\n  \t**日志**\n  尾行'))
    check('Exactly one multiline human message and one raw Markdown reply reach chat.jsonl',
      history.length === 2 && history[0].text === '粘贴\n/quit\n\t**日志**\n尾行' &&
      history[1].from === 'astra' && history[1].text === '## 结果\n**通过**')
    check('NO_COLOR omits ANSI styling even on a terminal', !/\x1b\[[\d;]*m/.test(output))
    check('Group status bar shows roster and broadcast mode',
      rowText(latestFrame(), 30).includes('astra · neon') && rowText(latestFrame(), 30).includes('broadcast'))
    child.stdin.write('@al\t')
    await waitFor('completed @all with space', () => rowText(latestFrame(), 29) === 'you > @all ')
    child.stdin.write('\x15@a\t')
    await waitFor('ambiguous @a', () => rowText(latestFrame(), 29) === 'you > @a' && rowText(latestFrame(), 27).includes('@all'))
    child.stdin.write('s\t')
    await waitFor('completed @astra with space', () => rowText(latestFrame(), 29) === 'you > @astra ')
    child.stdin.write('manual\\\rsecond\r')
    await waitFor('astra → you  #7')
    check('Roster completion and explicit continuation submit a single addressed message',
      store.readHistory(id, { from: 6 })[0].text === 'manual\nsecond')
    const paste = (s: string) => child.stdin.write(`\x1b[200~${s}\x1b[201~\r`)
    child.stdin.write('@astra long job\r')
    await waitFor('· astra: working hard')
    child.stdin.write('@astra补充\r@astra再补充\r')
    await waitFor('(2 queued)')
    paste('/now @astra先处理\n多行插队')
    await waitFor('astra → you  #12\n  resuming #8')
    check('Targeted multiline /now interrupts the busy turn and preserves the new body',
      output.includes('· astra interrupted') && store.readHistory(id, { from: 11 })[0].text === '先处理\n多行插队')
    const stop = output.length
    child.stdin.write('@astra long job\r')
    await waitFor('· astra: working hard', () => output.slice(stop).includes('· astra: working hard'))
    child.stdin.write('/stop @astra\r')
    await waitFor('· astra interrupted', () => output.slice(stop).includes('· astra interrupted'))
    check('Targeted /stop creates no message', store.readHistory(id).length === 13)

    const image = resolve(import.meta.dirname, '../fixtures/tiny.png')
    const dir = join(root, 'otty-paste')
    mkdirSync(dir)
    const paths = ['image-1.png', 'screen shot.jpg', 'drag file.webp', 'code.ts'].map(name => join(dir, name))
    for (const path of paths) copyFileSync(image, path)
    paste(`@astra截图${paths[0]}对不对 "${paths[1]}" ${paths[2].replaceAll(' ', '\\ ')}\n${paths[3]} ${dir}/missing.png`)
    await waitFor('astra → you  #15')
    const [media, response] = store.readHistory(id, { from: 14 })
    check('CJK-adjacent, quoted and escaped media are copied and delivered, missing and code paths survive',
      media.attachments?.length === 3 && media.text.startsWith('截图对不对') && media.text.includes(paths[3]) && media.text.includes('missing.png') &&
      media.attachments.every((file, i) => !media.text.includes(paths[i]) && response.text.includes(file.path) &&
        readFileSync(join(store.spaceDir(id), file.path)).equals(readFileSync(paths[i]))))
    paste(`/attach "${paths[1]}" @astra截图\n  第二行`)
    await waitFor('astra → you  #17')
    const attached = store.readHistory(id, { from: 16 })[0]
    check('Explicit attachment supports a directed multiline caption',
      attached.attachments?.length === 1 && attached.to.join() === 'astra' && attached.text === '截图\n  第二行')
    paste(`@astra截图 (${paths[0]}) [${paths[0]}]`)
    await waitFor('astra → you  #19')
    const bracketed = store.readHistory(id, { from: 18 })[0]
    check('Parentheses and brackets remain outside media paths',
      bracketed.attachments?.length === 2 && bracketed.text === '截图 () []')

    store.setUser('Profile')
    store.setBotFile('astra', 'skills/review.md', 'Review')
    store.createProject('studio', 'Studio')
    store.setProjectFile('studio', 'memory/facts.md', 'Facts')
    store.setProjectFile('studio', 'decisions/001.md', 'Decision')
    store.linkProject(id, 'studio')
    const startReport = output.length
    child.stdin.write('/mem\t')
    await waitFor('/memory')
    child.stdin.write('\r')
    await waitFor(`spaces/${id}/chat.jsonl ·`)
    const report = output.slice(startReport)
    check('Tab-completed /memory reads live paths, bytes and timestamps without logging a message',
      ['User', 'Bots', 'Project', 'Chat · 19 messages', 'bots/astra/SOUL.md', 'bots/neon/taste.md',
        'bots/astra/skills/review.md', 'projects/studio/project.md', 'projects/studio/memory/facts.md',
        'projects/studio/decisions/001.md'].every(s => report.includes(s)) &&
      /USER\.md · 7 B · \d{4}-\d\d-\d\dT/.test(report) && !report.includes(store.home) &&
      store.readHistory(id).length === 19)
    const original = store.getSession(id, 'astra')!
    child.stdin.write('/explain astra\r@astra manual\r')
    await waitFor('astra → you  #21\n  continued')
    check('Linking an existing project refreshes the live session', output.includes('[Project changed: none -> studio') &&
      store.getSession(id, 'astra')?.session_id === original.session_id)
    child.stdin.write('/pro\t')
    await waitFor('/project', () => rowText(latestFrame(), 29) === 'you > /project')
    child.stdin.write('\r/project list\r/project unlink\r/explain astra\r')
    await waitFor('[Project changed: studio -> none]')
    check('Project inspection and unlink use current space metadata', output.includes('Project · studio (3 files)') &&
      !store.getSpace(id).project && store.getSession(id, 'astra')?.session_id === original.session_id)
    const link = output.length
    child.stdin.write('/project link studio\r')
    await waitFor('linked', () => output.slice(link).includes('Project · studio (3 files)'))
    check('Status bar updates live with linked project', rowText(latestFrame(), 30).includes('proj:studio'))
    child.stdin.write('/har\t')
    await waitFor('/harness', () => rowText(latestFrame(), 29) === 'you > /harness')
    child.stdin.write('\r/harness astra adapter=acp\r/harness @ model=invalid\r/harness astra bogus=value\r')
    await waitFor('got bogus=value')
    await waitFor('ACP requires command=<bin>')
    check('Harness listing and rejected edits leave the global configuration intact',
      output.includes('astra · adapter=scripted') && store.getHarness('astra').adapter === 'scripted' &&
      store.getRoster(id).every(name => store.getHarness(name).model === 'v1') &&
      store.getSpace(id).project === 'studio')
    child.stdin.write('/harness @astra model=v2 effort=high\r/explain astra\r@astra manual\r')
    await waitFor('astra → you  #23\n  continued')
    check('Global harness edit triggers an anchored handoff on the next actual turn',
      output.includes('harness drift:') && store.getHarness('astra').effort === 'high' &&
      store.getSession(id, 'astra')?.session_id !== original.session_id && store.getSession(id, 'astra')?.model === 'v2')
    child.stdin.write('/harness astra model= effort= permission= command=\r/harness astra\r')
    await waitFor('astra · adapter=scripted command=default model=default effort=default')
    const config = store.getHarness('astra')
    check('Clearing settings restores defaults and preserves extra_args', config.model === '' &&
      !Object.hasOwn(config, 'effort') && config.extra_args?.[0] === '--script')
    child.stdin.write('/harness astra adapter=acp command=/usr/bin/true\r/harness astra adapter=scripted\r')
    await waitFor('cleared-command', () => store.getHarness('astra').adapter === 'scripted' && !Object.hasOwn(store.getHarness('astra'), 'command'))
    check('Switching adapter away from ACP clears stale command', !Object.hasOwn(store.getHarness('astra'), 'command'))
    store.createProject('solo-proj', 'One file project')
    child.stdin.write('/project link solo-proj\r')
    await waitFor('Project · solo-proj (1 file)')
    check('Project summary uses singular label for one file', output.includes('Project · solo-proj (1 file)'))
    child.stdin.write('/project link studio\r')
    await waitFor('relinked-studio', () => store.getSpace(id).project === 'studio')
    const clear = '\x1b[2J\x1b[3J\x1b[H'
    const beforeClear = store.getSession(id, 'astra')!.session_id
    child.stdin.write('/clear extra\r')
    await waitFor('Usage: /clear')
    check('Extra arguments reject /clear', !output.includes(clear))
    child.stdin.write('/cl\t')
    await waitFor('completed /clear', () => rowText(latestFrame(), 29) === 'you > /clear')
    child.stdin.write('\r')
    await waitFor(clear, () => output.includes(clear))
    const cleared = stripVTControlCharacters(output.slice(output.lastIndexOf(clear)))
    check('Clear redraws current banner with no replay or persisted effects',
      cleared.includes('雅集') && cleared.includes('studio   [astra · neon]') && !cleared.includes('#23') &&
      store.readHistory(id).length === 23 && store.getSession(id, 'astra')?.session_id === beforeClear)
    child.stdin.write('manual drop\x1b[119;5u\x1b[97;5u@astra \x1b[101;5uAB\x1b[D\x1b[13;')
    await delay(20)
    child.stdin.write('2u\x1b[101;5u\x1b\r  中文\n/clear\x1b[13;3u尾行\x0c\x1b[108;5u')
    await waitFor('Ctrl+L twice', () => output.split(clear).length === 4)
    const draftAfterClear = latestFrame()
    check('Both Ctrl+L encodings redraw the multiline draft without submitting it',
      draftAfterClear.includes('雅集') &&
      [rowText(draftAfterClear, 25), rowText(draftAfterClear, 26), rowText(draftAfterClear, 27),
        rowText(draftAfterClear, 28), rowText(draftAfterClear, 29)].join('\n') === 'you > @astra manual A\nB\n  中文\n/clear\n尾行' &&
      store.readHistory(id).length === 23)
    child.stdin.write('\x1b[13u')
    await waitFor('astra → you  #25')
    check('Shift+Enter in the middle, Alt+Enter, Ctrl+J and CSI-u editing preserve one raw message',
      store.readHistory(id, { from: 24 })[0].text === 'manual A\nB\n  中文\n/clear\n尾行')
    child.stdin.write('/rout\t')
    await waitFor('completed /router', () => rowText(latestFrame(), 29) === 'you > /router')
    check('Tab completion deduplicates commands with no spurious ambiguity hint', rowText(latestFrame(), 27) === '')
    child.stdin.write('\r/router on\r/router on adapter=acp command=agy model=test effort=low timeout_ms=2000\r')
    await waitFor('Router: on · adapter=acp')
    check('Status bar switches live to router:on when smart routing is enabled',
      rowText(latestFrame(), 30).includes('router:on'))
    check('Router requires a backend and enables the saved global config',
      output.includes('Configure /router adapter=') && store.getConfig().router?.enabled &&
      store.getConfig().router?.command === 'agy' && store.getConfig().router?.timeout_ms === 2000)
    check('AGY ACP routing supplies only the stdio defaults', store.getConfig().router?.extra_args?.join() === 'acp,--stdio')
    child.stdin.write('/router adapter=acp command=other-acp\r')
    await waitFor('command=other-acp')
    check('Switching ACP command away from AGY drops AGY default arguments', !store.getConfig().router?.extra_args)
    child.stdin.write('/router adapter=acp command=agy\r')
    await waitFor('restored agy', () => store.getConfig().router?.command === 'agy' &&
      store.getConfig().router?.extra_args?.join() === 'acp,--stdio')
    child.stdin.write('/router off model=bad on\r')
    await waitFor('Cannot combine on and off')
    check('Conflicting switches leave the complete config unchanged',
      store.getConfig().router?.enabled && store.getConfig().router?.model === 'test')
    child.stdin.write('/router model=paused off\r')
    await waitFor('Router: off · adapter=acp')
    check('Trailing off also saves the model', !store.getConfig().router?.enabled && store.getConfig().router?.model === 'paused')
    child.stdin.write('/router timeout_ms=0\r/router adapter=scripted on\r')
    await waitFor('Router: on · adapter=scripted')
    check('Invalid timeout is rejected and switching away from ACP removes command',
      output.includes('router.timeout_ms must be a positive integer') &&
      store.getConfig().router?.timeout_ms === 2000 && !store.getConfig().router?.command)
    check('Leaving ACP drops its default arguments', !store.getConfig().router?.extra_args)
    const resetTimeout = output.length
    child.stdin.write('/router timeout_ms=\r')
    await waitFor('default timeout', () => output.slice(resetTimeout).includes('timeout_ms=10000'))
    check('Clearing timeout removes the override and keeps routing enabled',
      store.getConfig().router?.enabled && !Object.hasOwn(store.getConfig().router!, 'timeout_ms'))
    const rules = join(root, 'routing.json')
    writeFileSync(rules, JSON.stringify([{ match: '', reply: 'astra', delayMs: 1200 }]))
    store.setConfig({ router: { ...store.getConfig().router!, extra_args: ['--script', rules] } })
    child.stdin.write('cancel me\r')
    await waitFor('· routing…')
    child.stdin.write('\x1b[108;5u')
    await waitFor('clear during routing', () => output.split(clear).length === 5 && output.slice(output.lastIndexOf(clear)).includes('· routing…'))
    child.stdin.write('\x1b[99;5u')
    await waitFor('Interrupting…')
    child.stdin.write('/router off\r')
    await waitFor('Router: off · adapter=scripted')
    check('CSI-u Ctrl+C cancels routing without logging and keeps the REPL usable',
      !store.getConfig().router?.enabled && store.readHistory(id).length === 25)
    child.stdin.write('@astra 甲乙丙\x1b[13;2u中间中文对齐行数\x1b[13;2u末行123456')
    child.stdin.write('\x1b[A\x1b[A')
    const beforeHistory = output.length
    child.stdin.write('\x1b[A')
    await waitFor('history recall from row 0', () => output.slice(beforeHistory).includes('/router off'))
    const backToDraft = output.length
    child.stdin.write('\x1b[B')
    await waitFor('restored multiline draft', () => output.slice(backToDraft).includes('末行123456'))
    child.stdin.write('\x1b[A\x1b[A改\x1b[B\x1b[B!\r')
    await waitFor('astra → you  #27')
    check('Plain arrows recall history from row 0, restore the multiline draft, and edit Chinese lines cleanly',
      store.readHistory(id, { from: 26 })[0].text === '甲改乙丙\n中间中文对齐行数\n末行123456!')
    child.stdin.write('/router on adapter=acp command=agy\r')
    await waitFor('custom ACP arguments', () => store.getConfig().router?.adapter === 'acp')
    check('Explicit extra_args override the default', store.getConfig().router?.extra_args?.join() === '--script,' + rules)
    writeFileSync(rules, JSON.stringify([{ match: 'NEW: wait', reply: 'astra', delayMs: 1500 }, { match: '', reply: 'astra' }]))
    child.stdin.write('/router adapter=scripted\rmanual quiet\r')
    await waitFor('astra → you  #29')
    check('Custom extra_args survive an adapter switch and routing diagnostics are opt-in',
      store.getConfig().router?.extra_args?.join() === '--script,' + rules && !output.includes('· routed →') &&
      !output.includes('· router fallback') && store.readHistory(id, { from: 28 })[0].to.join() === 'astra')
    child.stdin.write('/debug\rmanual debug\r')
    await waitFor('astra → you  #31')
    child.stdin.write('/router timeout_ms=30\rwait\r')
    await waitFor('TimeoutError)')
    check('Debug shows one timed selection and one timed fallback',
      /· routed → astra \(\d+ms\)/.test(output) && /· router fallback → all \(\d+ms · TimeoutError\)/.test(output) &&
      output.split('· routed →').length === 2 && output.split('· router fallback').length === 2)
    child.stdin.write('/qui\t')
    await waitFor('/quit', () => rowText(latestFrame(), 29) === 'you > /quit')
    child.stdin.end('\r')
    check('Command completion exits cleanly and restores scroll region & terminal paste mode', (await closed)[0] === 0 &&
      output.includes('\x1b[r\x1b[30;1H\n') &&
      output.split('\x1b[?2004h\x1b[>1u').length === 2 && output.split('\x1b[<u\x1b[?2004l').length === 2)
  } finally {
    if (child.exitCode === null) child.kill()
  }

  child = start()
  const done = once(child, 'close', { signal: AbortSignal.timeout(5000) })
  output = ''
  child.stdout.setEncoding('utf8').on('data', data => { output += data })
  try {
    await waitFor('you > ')
    child.kill('SIGTERM')
    check('SIGTERM restores scroll region and terminal paste mode exactly once', (await done)[0] === 143 &&
      output.includes('\x1b[r\x1b[30;1H\n') &&
      output.split('\x1b[?2004h\x1b[>1u').length === 2 && output.split('\x1b[<u\x1b[?2004l').length === 2)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}
