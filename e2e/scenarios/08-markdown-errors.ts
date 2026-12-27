import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { renderMarkdown } from '../../src/plugins/markdown-ansi.ts'
import type { Scene } from '../runner.ts'

export default async function markdownErrors({ bot, space, store, bus, events, check, log }: Scene) {
  const raw = [
    '# 雅集', '## 状态', '### 明细', '> **粗体** *斜体* ~~删除~~ `code` [链接](https://example.org)',
    '- 列表', '  1. 子项', '---', '```ts', 'const x = "**原样**"', '```',
    '| 项目 | 状态 |', '| --- | ---: |', '| A | **通过** |', '| 中文 | OK |',
  ].join('\n')
  const colored = renderMarkdown(raw, { color: true, width: 32 })
  const plain = renderMarkdown(raw, { color: false, width: 32 })
  const headings = renderMarkdown('#### 四\n##### 五\n###### 六\n####### 七', { color: true, width: 32 })
  check('H4 through H6 reuse H3 styling and seven hashes stay literal',
    headings === '\x1b[1;34m四\x1b[0m\n\x1b[1;34m五\x1b[0m\n\x1b[1;34m六\x1b[0m\n####### 七')
  log('render', '\n' + (process.env.NO_COLOR === undefined ? colored : plain))
  check('Headings, quotes, links, nested lists and rules render without leaking ANSI into plain text',
    plain.replace(' (https://example.org)', '') === stripVTControlCharacters(colored) && !plain.includes('\x1b') &&
    plain.startsWith('雅集\n状态\n明细\n│ 粗体 斜体 删除 code 链接 (https://example.org)\n• 列表\n  1. 子项\n' + '─'.repeat(32)))
  check('Inline styles are distinct and fenced code stays literal',
    ['1m粗体', '3m斜体', '9m删除', '33mcode', '4;36m链接'].every(s => colored.includes('\x1b[' + s)) &&
    plain.includes('┌── ts\n│ const x = "**原样**"\n└──'))
  check('CJK and styled cells align by display width and narrow output retains all values',
    plain.endsWith('项目 │ 状态\n─────┼─────\nA    │ 通过\n中文 │   OK') &&
    renderMarkdown(raw, { color: false, width: 9 }).endsWith('项目  A\n状态  通过\n\n项目  中文\n状态  OK'))
  const target = 'file:///Users/test/src/中文.ts#L25'
  const table = `| 文件 | 示例 |\n|--|--|\n| [/Users/test/src/中文.ts](${target}) | \`a | b\` |\n| A | ***成功*** |`
  const links = renderMarkdown(table, { color: true, width: 15 })
  const visible = renderMarkdown(table, { color: false, width: 15 })
  check('OSC 8 keeps file targets and fragments clickable with only the wide basename visible',
    links.includes(`\x1b]8;;${target}\x1b\\\x1b[4;36m中文.ts\x1b[0m\x1b]8;;\x1b\\`) &&
    stripVTControlCharacters(links) === visible && visible.includes('中文.ts │ a | b\nA       │ 成功') &&
    !visible.includes('/Users') && links.includes('\x1b[1;3m成功'))
  check('Web links use OSC 8 in color, plain text keeps URLs and file labels stay short',
    colored.includes('\x1b]8;;https://example.org\x1b\\') &&
    renderMarkdown(`[实现](${target})`, { color: false, width: 40 }) === '实现')
  const unsafe = renderMarkdown('[x](javascript:alert(1)) [y](https://example.org/a\x07b\x9c)', { color: true, width: 40 })
  check('Other schemes and embedded control characters cannot open or escape a hyperlink',
    !unsafe.includes(']8;;javascript') && !/[\x07\x9c]/.test(unsafe) && unsafe.includes(']8;;https://example.org/ab\x1b\\'))
  const id = space('work')
  store.appendMessage(id, { from: 'a', to: ['human'], text: raw })
  const transcript = execFileSync(process.execPath, [resolve(import.meta.dirname, '../../src/cli.ts'), 'chat'], {
    cwd: store.getSpace(id).cwd, input: '/quit\n', encoding: 'utf8',
    env: { ...process.env, YAJI_HOME: store.home, YAJI_RELOADED: '0', NO_COLOR: undefined, FORCE_COLOR: undefined },
  })
  check('Piped chat replays Markdown without terminal escapes and leaves the raw transcript intact',
    transcript.includes('│ const x = "**原样**"') && !transcript.includes('\x1b') && store.readHistory(id)[0].text === raw)

  bot('a', [{ match: 'run', activities: ['reading src'], fail: 'unavailable' }])
  bot('b', [{ match: 'run', fail: 'disconnected' }])
  store.setRoster(id, ['a', 'b'])
  await assert.rejects(bus.sendHumanMessage(id, 'run'), error =>
    error instanceof AggregateError && error.errors.length === 2 && /a: unavailable\nb: disconnected/.test(error.message))
  check('Each failure has its own terminal event and both errors reach the caller',
    events.some(e => e.type === 'activity' && e.botId === 'a' && e.text === 'reading src') &&
    events.flatMap(e => e.type === 'turn_error' ? [e.botId] : []).sort().join() === 'a,b' &&
    !bus.busy && store.readHistory(id).length === 2)
}
