// Safe local-first Markdown renderer with syntax highlighting, KaTeX math, tables, code copy & file links.

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const KW_RE = /^(?:import|export|from|default|const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|interface|type|enum|implements|public|private|readonly|true|false|null|undefined|def|elif|None|True|False|lambda|with|as|pass|raise|fn|pub|struct|impl|match|mut|use|mod|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE)$/
const HASH_COMMENT_LANGS = new Set(['py', 'python', 'sh', 'shell', 'bash', 'zsh', 'yaml', 'yml', 'toml', 'rb', 'ruby', 'r', 'perl', 'dockerfile', 'makefile', 'ini', 'conf'])

function highlightCode(code, lang) {
  const raw = String(code ?? '')
  const normalized = (lang || '').toLowerCase()
  if (!normalized || ['text', 'txt', 'plain'].includes(normalized)) return escapeHtml(raw)
  const allowHashComment = HASH_COMMENT_LANGS.has(normalized)
  // Tokenize RAW code BEFORE HTML-escaping so quotes and entities are never corrupted.
  const tokenRe = allowHashComment
    ? /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
    : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
  let out = ''
  let last = 0
  for (const m of raw.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += escapeHtml(raw.slice(last, idx))
    const tok = m[0]
    const esc = escapeHtml(tok)
    if (tok.startsWith('//') || tok.startsWith('/*') || (allowHashComment && tok.startsWith('#'))) {
      out += `<span class="tok-cm">${esc}</span>`
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      out += `<span class="tok-str">${esc}</span>`
    } else if (/^\d/.test(tok)) {
      out += `<span class="tok-num">${esc}</span>`
    } else if (KW_RE.test(tok)) {
      out += `<span class="tok-kw">${esc}</span>`
    } else {
      out += esc
    }
    last = idx + tok.length
  }
  if (last < raw.length) out += escapeHtml(raw.slice(last))
  return out
}

function formatEmphasis(s) {
  // ***bold italic***
  s = s.replace(/\*\*\*((?:(?!\*\*\*).)+?)\*\*\*/g, '<strong><em>$1</em></strong>')
  // **bold** (supports nested inline-code/link placeholders, single *, and CJK punctuation)
  s = s.replace(/\*\*((?:(?!\*\*).)+?)\*\*/g, '<strong>$1</strong>')
  // __bold__ (only at non-word boundaries so snake_case identifiers stay intact)
  s = s.replace(/(?<![\w])__((?:(?!__).)+?)__(?![\w])/g, '<strong>$1</strong>')
  // ~~strikethrough~~
  s = s.replace(/~~((?:(?!~~).)+?)~~/g, '<del>$1</del>')
  // *italic* (avoid matching standalone * or spaces next to delimiters)
  s = s.replace(/(?<!\*)\*(?!\s)((?:(?!\*).)+?)(?<!\s)\*(?!\*)/g, '<em>$1</em>')
  return s
}

// Common academic/ML/signal-processing LaTeX operator macros not built into KaTeX by default.
const KATEX_MACROS = Object.freeze({
  '\\diag': '\\operatorname{diag}',
  '\\Diag': '\\operatorname{Diag}',
  '\\tr': '\\operatorname{tr}',
  '\\Tr': '\\operatorname{Tr}',
  '\\rank': '\\operatorname{rank}',
  '\\Rank': '\\operatorname{Rank}',
  '\\Var': '\\operatorname{Var}',
  '\\Cov': '\\operatorname{Cov}',
  '\\Corr': '\\operatorname{Corr}',
  '\\sgn': '\\operatorname{sgn}',
  '\\sign': '\\operatorname{sign}',
  '\\supp': '\\operatorname{supp}',
  '\\span': '\\operatorname{span}',
  '\\vect': '\\operatorname{vec}',
  '\\dom': '\\operatorname{dom}',
  '\\epi': '\\operatorname{epi}',
  '\\prox': '\\operatorname{prox}',
  '\\proj': '\\operatorname{proj}',
  '\\KL': '\\operatorname{KL}',
  '\\softmax': '\\operatorname{softmax}',
  '\\sigmoid': '\\operatorname{sigmoid}',
  '\\ReLU': '\\operatorname{ReLU}',
  '\\MSE': '\\operatorname{MSE}',
  '\\NMSE': '\\operatorname{NMSE}',
  '\\SNR': '\\operatorname{SNR}',
  '\\SINR': '\\operatorname{SINR}',
  '\\E': '\\mathbb{E}',
  '\\C': '\\mathbb{C}',
  '\\Q': '\\mathbb{Q}',
  '\\F': '\\mathbb{F}',
  '\\dd': '\\mathrm{d}',
})

function renderMathHtml(tex, displayMode = false) {
  const src = String(tex ?? '').trim()
  if (!src) return ''
  const k = globalThis.katex
  if (k && typeof k.renderToString === 'function') {
    try {
      const html = k.renderToString(src, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        macros: { ...KATEX_MACROS },
      })
      return displayMode ? `<div class="md-math-block">${html}</div>` : `<span class="md-math-inline">${html}</span>`
    } catch {
      // Fall through to safe escaped fallback if KaTeX throws unexpectedly.
    }
  }
  return displayMode
    ? `<div class="md-math-block"><code>${escapeHtml(src)}</code></div>`
    : `<code class="inline-code">${escapeHtml(src)}</code>`
}

function isEscaped(str, idx) {
  let slashes = 0
  for (let k = idx - 1; k >= 0 && str[k] === '\\'; k--) slashes++
  return slashes % 2 === 1
}

function replaceInlineMath(input, sentinel, endMark, stash) {
  let out = ''
  let i = 0
  const len = input.length

  while (i < len) {
    // Preserve already-stashed tokens (e.g. inline code spans) verbatim.
    if (input.startsWith(sentinel, i)) {
      const end = input.indexOf(endMark, i + sentinel.length)
      if (end !== -1) {
        out += input.slice(i, end + endMark.length)
        i = end + endMark.length
        continue
      }
    }

    // \( ... \) inline math or \[ ... \] display math inside a line.
    if (input[i] === '\\' && !isEscaped(input, i) && (input[i + 1] === '(' || input[i + 1] === '[')) {
      const display = input[i + 1] === '['
      const closer = display ? '\\]' : '\\)'
      let j = i + 2
      let found = -1
      while (j < len) {
        if (input.startsWith(sentinel, j)) break
        if (input[j] === '\\' && input[j + 1] === closer[1] && !isEscaped(input, j)) {
          found = j
          break
        }
        j++
      }
      if (found !== -1) {
        const inner = input.slice(i + 2, found)
        if (inner.trim()) {
          out += stash(renderMathHtml(inner, display))
          i = found + 2
          continue
        }
      }
    }

    // $$ ... $$ inline display math.
    if (input[i] === '$' && input[i + 1] === '$' && !isEscaped(input, i)) {
      let j = i + 2
      let found = -1
      while (j < len - 1) {
        if (input.startsWith(sentinel, j)) break
        if (input[j] === '$' && input[j + 1] === '$' && !isEscaped(input, j)) {
          found = j
          break
        }
        j++
      }
      if (found !== -1) {
        const inner = input.slice(i + 2, found)
        if (inner.trim()) {
          out += stash(renderMathHtml(inner, true))
          i = found + 2
          continue
        }
      }
    }

    // $ ... $ inline math (Pandoc/GitHub currency- & env-var-safe rules).
    if (input[i] === '$' && input[i + 1] !== '$' && !isEscaped(input, i)) {
      const prev = i > 0 ? input[i - 1] : ''
      const next = input[i + 1] ?? ''
      if (next && !/\s/.test(next) && !/[A-Za-z0-9_]/.test(prev)) {
        let j = i + 1
        let found = -1
        while (j < len) {
          if (input.startsWith(sentinel, j)) break
          if (input[j] === '$' && !isEscaped(input, j)) {
            const beforeClose = input[j - 1]
            const afterClose = input[j + 1] ?? ''
            if (j > i + 1 && !/\s/.test(beforeClose) && !/[0-9$]/.test(afterClose)) {
              found = j
              break
            }
          }
          j++
        }
        if (found !== -1) {
          const inner = input.slice(i + 1, found)
          if (inner.trim()) {
            out += stash(renderMathHtml(inner, false))
            i = found + 1
            continue
          }
        }
      }
    }

    out += input[i]
    i++
  }

  return out
}

function renderInline(raw) {
  const input = String(raw ?? '')
  let sentinel = '\uE000'
  while (input.includes(sentinel)) sentinel += '\uE000'
  const endMark = '\uE001'
  const tokens = []
  const stash = html => {
    const id = tokens.length
    tokens.push(html)
    return `${sentinel}${id}${endMark}`
  }

  // 1. Stash inline code spans first so `$HOME`, `$a$` inside backticks stay literal code.
  let s = input.replace(/(?<!`)(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g, (_m, _ticks, code) => {
    const trimmed = code.startsWith(' ') && code.endsWith(' ') && code.trim() ? code.slice(1, -1) : code
    return stash(`<code class="inline-code">${escapeHtml(trimmed)}</code>`)
  })

  // 2. Stash inline LaTeX math BEFORE HTML escaping & emphasis so `_` / `*` inside formulas stay intact.
  s = replaceInlineMath(s, sentinel, endMark, stash)

  // 3. Escape raw HTML in non-code/non-math text (sentinels are Private Use Area chars untouched by escapeHtml).
  s = escapeHtml(s)

  // 4. Stash safe links [label](url) while formatting emphasis inside label.
  s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|file:\/\/)[^)\s]+)\)/gi, (_m, label, url) => {
    const safeUrl = url.replaceAll('&amp;', '&')
    const isFile = /^file:\/\//i.test(safeUrl)
    return stash(`<a class="md-link${isFile ? ' md-file-link' : ''}" href="#" data-open-target="${escapeHtml(safeUrl)}">${formatEmphasis(label)}</a>`)
  })

  // 5. Format emphasis across the unified string (spanning stashed code, math & link placeholders).
  s = formatEmphasis(s)

  // 6. Restore placeholders (iterate in case a link wrapped an inline code or math span).
  const restoreRe = new RegExp(`${sentinel}(\\d+)${endMark}`, 'g')
  let prev
  do {
    prev = s
    s = s.replace(restoreRe, (_m, idx) => tokens[Number(idx)] ?? '')
  } while (s !== prev)

  return s
}

function splitTableRow(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length || !lines[i].includes('|') || !lines[i + 1].includes('|')) return false
  const header = splitTableRow(lines[i])
  const align = splitTableRow(lines[i + 1])
  return header.length > 0 && align.length === header.length && align.every(c => /^:?-{2,}:?$/.test(c))
}

function isBlockMathLine(lines, i) {
  const line = lines[i]
  if (/^\s*\$\$(.+?)\$\$\s*$/.test(line) || /^\s*\\\[(.+?)\\\]\s*$/.test(line)) return true
  if (/^\s*\$\$\s*$/.test(line)) {
    for (let j = i + 1; j < lines.length; j++) if (/^\s*\$\$\s*$/.test(lines[j])) return true
  }
  if (/^\s*\\\[\s*$/.test(line)) {
    for (let j = i + 1; j < lines.length; j++) if (/^\s*\\\]\s*$/.test(lines[j])) return true
  }
  return false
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

    // Display math block: single-line $$...$$ / \[...\] or closed multi-line $$ ... $$ / \[ ... \]
    const singleDollarMath = line.match(/^\s*\$\$(.+?)\$\$\s*$/)
    if (singleDollarMath) {
      blocks.push(renderMathHtml(singleDollarMath[1], true))
      i++
      continue
    }
    const singleBracketMath = line.match(/^\s*\\\[(.+?)\\\]\s*$/)
    if (singleBracketMath) {
      blocks.push(renderMathHtml(singleBracketMath[1], true))
      i++
      continue
    }
    if (/^\s*\$\$\s*$/.test(line) || /^\s*\\\[\s*$/.test(line)) {
      const closeRe = /^\s*\$\$\s*$/.test(line) ? /^\s*\$\$\s*$/ : /^\s*\\\]\s*$/
      let closeIdx = -1
      for (let j = i + 1; j < lines.length; j++) {
        if (closeRe.test(lines[j])) { closeIdx = j; break }
      }
      if (closeIdx !== -1) {
        const body = lines.slice(i + 1, closeIdx).join('\n')
        blocks.push(renderMathHtml(body, true))
        i = closeIdx + 1
        continue
      }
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
    if (isTableStart(lines, i)) {
      const header = splitTableRow(lines[i])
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
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      !isBlockMathLine(lines, i) &&
      !isTableStart(lines, i)
    ) {
      para.push(renderInline(lines[i]))
      i++
    }
    blocks.push(`<p class="md-p">${para.join('<br />')}</p>`)
  }

  return blocks.join('')
}
