import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { Scene } from '../runner.ts'

// Run the real CLI and readline with terminal geometry on pipes, without a PTY dependency.
const terminal = `
  Object.assign(process.stdin, { isTTY: true, setRawMode() {} })
  Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 })
`

export default async function tty({ bot, space, store, check, log }: Scene) {
  log('setup', '100 × 30 terminal · asynchronous reply during a two-row Chinese draft')
  const id = space('room')
  bot('astra', [
    { match: 'Dream:', reply: 'NO_CHANGES', delayMs: 150 },
    { match: 'test', chunks: ['to: human\nfirst\nline'], delayMs: 250, reply: 'to: human\nfirst\nmiddle\nlast' },
    { match: '粘贴', activities: ['reading a.ts', 'running pnpm e2e'], delayMs: 180,
      chunks: ['to: human\npreview'], reply: 'to: human\n## 结果\n**通过**' },
    { match: 'manual', reply: 'to: human\ncontinued' },
  ])
  store.setRoster(id, ['astra'])
  store.appendMessage(id, { from: 'human', to: [], text: 'Earlier chat' })
  const cli = resolve(import.meta.dirname, '../../src/cli.ts')
  const start = () => spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(terminal), cli, 'chat'], {
    cwd: store.getSpace(id).cwd,
    env: { ...process.env, TERM: 'xterm-256color', NO_COLOR: '1', YAJI_HOME: store.home,
      YAJI_SUPERVISED: '0', YAJI_RELOADED: '0', YAJI_DREAM_DELAY_MS: '10' },
  })
  let child = start()
  const closed = once(child, 'close')
  let output = ''
  child.stdout.setEncoding('utf8').on('data', data => { output += data })
  child.stderr.setEncoding('utf8').on('data', data => { output += data })
  async function waitFor(text: string, ready = () => output.includes(text)) {
    const deadline = Date.now() + 4000
    while (!ready()) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Missing ${text}\n${output.slice(-800)}`)
      await delay(5)
    }
  }
  try {
    await waitFor('you > ')
    await waitFor('scheduled dream', () => !!store.getDreams().bots.astra)
    child.stdin.write('@astra：test\r')
    await waitFor('astra thinking…')
    const draft = '未提交的中文草稿'.repeat(8)
    child.stdin.write(draft + '\x1b[D') // Leave the cursor one CJK character before the end.
    const reply = 'astra  #3\n  first\n  middle\n  last\n'
    await waitFor(reply, () => output.includes(reply) && output.slice(output.indexOf(reply)).includes(draft + '\x1b[33G'))
    const lastPaint = output.slice(output.indexOf(reply))
    check('Solo banner and direct messages omit redundant arrows', output.includes('[astra · 1-on-1]') &&
      output.includes('you  #2') && output.includes('you → all  #1'))
    check('Restoring the wrapped draft never moves up over the committed reply', !/\x1b\[\d*A/.test(lastPaint))
    check('Final screen retains all reply lines and the complete unsent draft',
      stripVTControlCharacters(lastPaint) === reply + 'you > ' + draft && store.readHistory(id).length === 3)
    check('Cursor returns to column 33 on the second draft row', lastPaint.endsWith('\x1b[33G'))
    check('Scheduled NO_CHANGES stayed off screen', !output.includes('NO_CHANGES'))
    const previewPaint = output.slice(output.lastIndexOf('astra thinking…'), output.indexOf('· astra: first line'))
    check('Preview clears both the wrapped draft and the old thinking row', previewPaint.includes('\x1b[2A'))
    check('Single-line preview hides the envelope and clears on completion',
      output.includes('astra: first line') && !output.includes('to: human') && !lastPaint.includes('thinking'))
    child.stdin.write('\x05\x15/dream astra\r')
    await waitFor('astra dreaming…')
    child.stdin.write('/dream astra\r')
    await waitFor('astra is already dreaming')
    await waitFor('dream · astra · NO_CHANGES')
    check('Manual dream has live status, duplicate feedback and one result', output.split('NO_CHANGES').length === 2)
    bot('neon', [{ match: '粘贴', activities: ['checking'], delayMs: 90, fail: 'offline' }])
    child.stdin.write('/roster add @neon\r/history 2 3\r/roster remove neon\r')
    await waitFor('Switched to 1-on-1 with astra')
    check('Roster switches announce both modes and group history shows recipients',
      output.includes('Switched to group chat (2 bots)') && output.includes('you → astra  #2') &&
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
      !afterError.includes('· neon') && afterError.includes('· astra: running pnpm e2e') &&
      afterError.includes('· astra: preview') && !afterError.includes('offline'))
    const history = store.readHistory(id, { from: 4 })
    check('Unfenced human input retains literal Markdown and indentation in the committed echo',
      output.includes('you → all  #4\n  粘贴\n  /quit\n  \t**日志**\n  尾行'))
    check('Exactly one multiline human message and one raw Markdown reply reach chat.jsonl',
      history.length === 2 && history[0].text === '粘贴\n/quit\n\t**日志**\n尾行' &&
      history[1].from === 'astra' && history[1].text === '## 结果\n**通过**')
    check('NO_COLOR omits ANSI styling even on a terminal', !/\x1b\[[\d;]*m/.test(output))
    child.stdin.write('@as\t')
    await waitFor('@astra', () => output.slice(output.indexOf('astra → you  #5')).includes('@astra'))
    child.stdin.write(' manual\\\rsecond\r')
    await waitFor('astra → you  #7')
    check('Roster completion and explicit continuation submit a single addressed message',
      store.readHistory(id, { from: 6 })[0].text === 'manual\nsecond')
    child.stdin.write('/qui\t')
    await waitFor('/quit', () => output.slice(output.indexOf('astra → you  #7')).includes('/quit'))
    child.stdin.end('\r')
    check('Command completion exits cleanly and restores terminal paste mode', (await closed)[0] === 0 &&
      output.split('\x1b[?2004h').length === 2 && output.split('\x1b[?2004l').length === 2)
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
    check('SIGTERM restores terminal paste mode exactly once', (await done)[0] === 143 &&
      output.split('\x1b[?2004h').length === 2 && output.split('\x1b[?2004l').length === 2)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}
