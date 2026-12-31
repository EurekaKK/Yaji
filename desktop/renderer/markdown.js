// Zero-dependency safe Markdown renderer with syntax highlighting, tables, code copy & file links.

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const KW_RE = /\b(import|export|from|default|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|interface|type|enum|implements|public|private|readonly|true|false|null|undefined|def|class|elif|None|True|False|lambda|with|as|pass|raise|fn|pub|struct|impl|match|mut|use|mod|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE)\b/g

function highlightCode(code, lang) {
  let out = escapeHtml(code)
  if (!lang || ['text', 'txt', 'plain'].includes(lang.toLowerCase())) return out
  // Single-pass token highlighting (comments, strings, numbers, keywords) without breaking escaped entities.
  const tokenRe = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
  return out.replace(tokenRe, tok => {
    if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && !/^#[0-9a-fA-F]{3,8}$/.test(tok))) {
      return `<span class="tok-cm">${tok}</span>`
    }
    if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      return `<span class="tok-str">${tok}</span>`
    }
    if (/^\d/.test(tok)) return `<span class="tok-num">${tok}</span>`
    if (KW_RE.test(tok)) {
      KW_RE.lastIndex = 0
      return `<span class="tok-kw">${tok}</span>`
    }
    return tok
  })
}

function renderInline(raw) {
  // Split out inline code first so markdown inside backticks is never transformed.
  const parts = raw.split(/(`[^`\n]+`)/g)
  return parts.map((part, idx) => {
    if (idx % 2 === 1) {
      return `<code class="inline-code">${escapeHtml(part.slice(1, -1))}</code>`
    }
    let s = escapeHtml(part)
    // Links: [label](url) — allow only safe http(s) and file:// schemes.
    s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|file:\/\/)[^)\s]+)\)/gi, (_m, label, url) => {
      const safeUrl = url.replaceAll('&amp;', '&')
      const isFile = /^file:\/\//i.test(safeUrl)
      return `<a class="md-link${isFile ? ' md-file-link' : ''}" href="#" data-open-target="${escapeHtml(safeUrl)}">${label}</a>`
    })
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/\*([^\s*](?:[^*]*[^\s*])?)\*/g, '<em>$1</em>')
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
    return s
  }).join('')
}

function splitTableRow(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
}

export function renderMarkdownHtml(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block
    const fence = line.match(/^\s*(`{3,}|~{3,})\s*([^\s]*)/)
    if (fence) {
      const marker = fence[1]
      const lang = fence[2] || ''
      const closeRe = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`)
      const body = []
      i++
      while (i < lines.length && !closeRe.test(lines[i])) {
        body.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const rawCode = body.join('\n')
      blocks.push(
        `<div class="code-block"><div class="code-head"><span>${escapeHtml(lang || 'text')}</span>` +
        `<button class="code-copy-btn" data-copy="${escapeHtml(rawCode)}">复制</button></div>` +
        `<pre><code>${highlightCode(rawCode, lang)}</code></pre></div>`,
      )
      continue
    }

    // Heading
    const heading = line.match(/^\s*(#{1,6})\s+(.+)$/)
    if (heading) {
      const level = heading[1].length
      blocks.push(`<h${level} class="md-h md-h${level}">${renderInline(heading[2])}</h${level}>`)
      i++
      continue
    }

    // Horizontal rule
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push('<hr class="md-hr" />')
      i++
      continue
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|')) {
      const header = splitTableRow(line)
      const align = splitTableRow(lines[i + 1])
      if (align.length === header.length && align.every(c => /^:?-{2,}:?$/.test(c))) {
        const rows = []
        i += 2
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          const row = splitTableRow(lines[i])
          if (row.length !== header.length) break
          rows.push(row)
          i++
        }
        const thead = `<thead><tr>${header.map(c => `<th>${renderInline(c)}</th>`).join('')}</tr></thead>`
        const tbody = `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`
        blocks.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`)
        continue
      }
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push(`<blockquote class="md-quote">${renderMarkdownHtml(quoteLines.join('\n'))}</blockquote>`)
      continue
    }

    // Unordered / Ordered list
    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/)
    const olMatch = line.match(/^\s*\d+[.)]\s+(.+)$/)
    if (ulMatch || olMatch) {
      const ordered = !!olMatch
      const re = ordered ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/
      const items = []
      while (i < lines.length) {
        const m = lines[i].match(re)
        if (!m) break
        items.push(`<li>${renderInline(m[1])}</li>`)
        i++
      }
      const tag = ordered ? 'ol' : 'ul'
      blocks.push(`<${tag} class="md-list">${items.join('')}</${tag}>`)
      continue
    }

    // Paragraph
    const para = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(`{3,}|~{3,})/.test(lines[i]) &&
      !/^\s*#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
    ) {
      para.push(renderInline(lines[i]))
      i++
    }
    blocks.push(`<p class="md-p">${para.join('<br />')}</p>`)
  }

  return blocks.join('')
}
