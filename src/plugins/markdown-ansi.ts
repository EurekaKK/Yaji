import { basename } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}\ufe0f]/u

export function graphemeWidth(segment: string) {
  return wide.test(segment) ? 2 : 1
}

export function splitGraphemes(text: string) {
  return [...graphemes.segment(text)].map(item => item.segment)
}

export function displayWidth(text: string) {
  let size = 0
  for (const { segment } of graphemes.segment(stripVTControlCharacters(text))) size += graphemeWidth(segment)
  return size
}

export function clipWidth(text: string, maxCols: number, fromEnd = false) {
  if (maxCols <= 0) return ''
  const segs = splitGraphemes(text)
  if (!fromEnd) {
    let used = 0
    let out = ''
    for (const seg of segs) {
      const w = graphemeWidth(seg)
      if (used + w > maxCols) break
      out += seg
      used += w
    }
    return out
  }
  let used = 0
  const kept: string[] = []
  for (let i = segs.length - 1; i >= 0; i--) {
    const w = graphemeWidth(segs[i])
    if (used + w > maxCols) break
    kept.push(segs[i])
    used += w
  }
  return kept.reverse().join('')
}

const columns = displayWidth

function cells(line: string) {
  const row = line.trim().replace(/^\||(?<!\\)\|$/g, '')
  const cells = ['']
  for (const [token] of row.matchAll(/`[^`]*`|\\\||\||[^`|\\]+|./g)) {
    if (token === '|') cells.push('')
    else cells[cells.length - 1] += token === '\\|' ? '|' : token
  }
  return cells.map(cell => cell.trim())
}

export function renderMarkdown(text: string, opts: { color: boolean; width: number }): string {
  const width = Math.max(1, opts.width)
  function style(code: string, value: string) {
    if (!opts.color) return value
    const start = `\x1b[${code}m`
    return start + value.replaceAll('\x1b[0m', '\x1b[0m' + start) + '\x1b[0m'
  }
  const dim = (s: string) => style('2', s)

  function link(label: string, url: string) {
    const target = url.replace(/\p{Cc}/gu, '')
    const file = /^file:\/\//i.test(target)
    const path = label.replace(/^`(.+)`$/, '$1')
    const name = file && /^(?:file:\/\/|~?\/)/i.test(path) ? basename(path) : inline(label)
    const text = style('4;36', name)
    if (opts.color && (file || /^https?:\/\//i.test(target)) && URL.canParse(target)) {
      return `\x1b]8;;${target}\x1b\\${text}\x1b]8;;\x1b\\`
    }
    return file ? text : text + dim(` (${target})`)
  }

  // Match code first and never run substitutions on its contents or on a link target.
  function inline(line: string): string {
    return line.replace(/`([^`]+)`|\[([^\[\]]+)\]\(((?:[^()\s]|\([^()]*\))+)\)|\*\*\*([^*]+)\*\*\*|\*\*([^*]+)\*\*|\*([^\s*](?:[^*]*[^\s*])?)\*|~~([^~]+)~~/g,
      (_, code, label, url, both, bold, italic, strike) => {
        if (code) return style('33', code)
        if (label) return link(label, url)
        if (both) return style('1;3', inline(both))
        if (bold) return style('1', inline(bold))
        if (italic) return style('3', inline(italic))
        return style('9', inline(strike))
      })
  }

  function table(rows: string[][], align: string[]) {
    const sizes = align.map(() => 0)
    const data = rows.map(row => align.map((_, i) => {
      const value = inline(row[i] ?? '')
      const size = columns(value)
      sizes[i] = Math.max(sizes[i], size)
      return { value, size }
    }))
    const total = sizes.reduce((a, b) => a + b, 0) + 3 * (sizes.length - 1)
    if (total > width) {
      // Stack fields on narrow terminals. Let the terminal wrap long values without losing data.
      const [header, ...body] = data
      return body.length ? body.map(row => row.map(({ value }, i) =>
        style('1', header[i].value) + '  ' + value).join('\n')).join('\n\n')
        : header.map(cell => cell.value).join('\n')
    }
    const lines = data.map((row, index) => row.map(({ value, size }, i) => {
      const padding = sizes[i] - size
      const left = !align[i].endsWith(':') ? 0 : align[i].startsWith(':') ? Math.floor(padding / 2) : padding
      return ' '.repeat(left) + (index ? value : style('1;36', value)) + ' '.repeat(padding - left)
    }).join(dim(' │ ')))
    lines.splice(1, 0, dim(sizes.map(n => '─'.repeat(n)).join('─┼─')))
    return lines.join('\n')
  }

  const lines = stripVTControlCharacters(text).split(/\r?\n/)
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = line.match(/^\s*(`{3,}|~{3,})\s*(.*)$/)
    if (fence) {
      const end = new RegExp('^\\s*' + fence[1][0] + '{' + fence[1].length + ',}\\s*$')
      out.push(dim('┌──' + (fence[2] ? ' ' + fence[2] : '')))
      while (++i < lines.length && !end.test(lines[i])) out.push(dim('│ ') + lines[i])
      out.push(dim('└──'))
      continue
    }
    if (line.includes('|') && lines[i + 1]?.includes('|')) {
      const align = cells(lines[i + 1])
      const header = cells(line)
      if (align.length === header.length && align.every(s => /^:?-{2,}:?$/.test(s))) {
        const rows = [header]
        i++
        while (lines[i + 1]?.includes('|')) {
          const row = cells(lines[i + 1])
          if (row.length !== header.length) break
          rows.push(row)
          i++
        }
        out.push(table(rows, align))
        continue
      }
    }
    const title = line.match(/^ {0,3}(#{1,6})\s+(.+)$/)
    const quote = line.match(/^\s*>\s?(.*)$/)
    const list = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/)
    if (title) out.push(style(['', '1;36', '1;35'][title[1].length] ?? '1;34', inline(title[2])))
    else if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) out.push(dim('─'.repeat(width)))
    else if (quote) out.push(dim('│ ') + inline(quote[1]))
    else if (list) out.push(list[1] + style('36', list[2].length === 1 ? '•' : list[2]) + ' ' + inline(list[3]))
    else out.push(inline(line))
  }
  return out.join('\n')
}
