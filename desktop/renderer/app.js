import { escapeHtml, renderMarkdownHtml } from './markdown.js'

const desktop = window.yajiDesktop
const $ = id => document.getElementById(id)

const state = {
  conn: null,
  workspace: null,
  selectedSpaceId: null,
  messages: [],
  hasMore: false,
  searchQuery: '',
  pendingAttachments: [],
  liveBySpace: new Map(), // spaceId -> { routing: boolean, bots: Map<botId, { phase, activity, preview, queued }> }
  memoryDiffs: new Map(), // spaceId -> Array<{ seqAfter, botId, files }>
  errorsBySpace: new Map(), // spaceId -> Array<{ id, botId?, text }>
  unreadSpaces: new Set(),
  drawerOpen: false,
  drawerTab: 'memory',
  memoryFiles: [],
  activeMemoryRel: null,
  memoryDirty: false,
  memoryMtimeMs: 0,
  mentionState: null, // { start, query, items, index }
  collapsedGroups: new Set(),
  toastTimer: null,
  messagesReqId: 0,
  memoryReqId: 0,
  liveRafId: null,
  liveThrottleTimer: null,
  liveStickPending: false,
  streamHtmlCache: new Map(),
  refreshTimer: null,
  refreshReloadMemory: false,
  sseConnectedOnce: false,
  onboardingInitializedForm: false,
}

function activeNameSet() {
  return new Set((state.workspace?.bots ?? []).map(b => (b.name || b.id).normalize('NFC').toLowerCase()))
}

function botName(id, snapshotName) {
  if (id === 'human' || id === 'system') return id
  const live = state.workspace?.bots?.find(b => b.id === id)
  if (live) return live.name || live.id
  if (snapshotName) {
    return activeNameSet().has(snapshotName.normalize('NFC').toLowerCase())
      ? `${snapshotName} (former)`
      : snapshotName
  }
  return id
}

function getLive(spaceId) {
  let entry = state.liveBySpace.get(spaceId)
  if (!entry) {
    entry = { routing: false, bots: new Map() }
    state.liveBySpace.set(spaceId, entry)
  }
  return entry
}

async function api(path, opts = {}) {
  const res = await fetch(state.conn.url + path, {
    ...opts,
    headers: {
      authorization: `Bearer ${state.conn.token}`,
      ...(opts.body && !(opts.body instanceof ArrayBuffer) && !(opts.body instanceof Uint8Array)
        ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
  })
  const isJson = res.headers.get('content-type')?.includes('application/json')
  const data = isJson ? await res.json() : await res.text()
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

function showToast(text, kind = 'error', ms = 4200) {
  const bar = $('toast-bar')
  bar.textContent = text
  bar.className = `toast-bar${kind === 'info' ? ' info' : ''}`
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => bar.classList.add('hidden'), ms)
}

function formatTime(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch { return '' }
}

function mediaUrl(spaceId, relPath) {
  const file = relPath.replace(/^media\//, '')
  return `${state.conn.url}/api/spaces/${encodeURIComponent(spaceId)}/media/${encodeURIComponent(file)}?token=${encodeURIComponent(state.conn.token)}`
}

function currentSpace() {
  return state.workspace?.spaces.find(s => s.id === state.selectedSpaceId) ?? null
}

function isSpaceBusy(spaceId) {
  const live = state.liveBySpace.get(spaceId)
  if (!live) return false
  return live.routing || live.bots.size > 0
}

function isAtBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 64
}

function scrollToBottom() {
  const el = $('chat-scroll')
  el.scrollTop = el.scrollHeight
}

// ── State Refresh & SSE ────────────────────────────────────────────────────────

function renderOnboarding(ws) {
  const initialized = !!ws?.initialized
  $('onboarding-screen').classList.toggle('hidden', initialized)
  $('app').classList.toggle('hidden', !initialized)
  if (initialized) {
    state.onboardingInitializedForm = false
    return
  }
  const clis = ws.detectedClis ?? { agy: false, codex: false, pi: false }
  $('ob-cli-chips').innerHTML = Object.entries(clis).map(([k, ok]) =>
    `<span class="cli-chip ${ok ? 'ok' : 'missing'}">${escapeHtml(k)}: ${ok ? 'OK' : 'missing'}</span>`,
  ).join('')
  $('ob-home-hint').textContent = `数据目录：${ws.home}`
  if (!state.onboardingInitializedForm) {
    state.onboardingInitializedForm = true
    if (clis.agy) {
      $('ob-adapter').value = 'acp'
      $('ob-command').value = 'agy'
    } else if (clis.codex) {
      $('ob-adapter').value = 'codex'
      $('ob-command').value = ''
    } else if (clis.pi) {
      $('ob-adapter').value = 'pi'
      $('ob-command').value = ''
    } else {
      $('ob-adapter').value = 'acp'
      $('ob-command').value = ''
    }
  }
}

async function refreshWorkspace({ reloadMemory = true } = {}) {
  const ws = await api('/api/state')
  state.workspace = ws
  for (const s of ws.spaces) {
    const live = getLive(s.id)
    live.routing = !!s.routing
    for (const [botId, info] of Object.entries(s.activeBots ?? {})) {
      if (!live.bots.has(botId)) live.bots.set(botId, { ...info })
    }
  }
  $('channel-badge').classList.toggle('hidden', ws.channel !== 'dev')
  document.title = ws.channel === 'dev' ? '雅集 Yaji [dev]' : '雅集 Yaji'
  renderOnboarding(ws)
  if (!ws.initialized) {
    state.selectedSpaceId = null
    state.messages = []
    return
  }

  if (state.selectedSpaceId && !ws.spaces.some(s => s.id === state.selectedSpaceId)) {
    state.selectedSpaceId = null
    state.messages = []
  }
  if (!state.selectedSpaceId && ws.spaces.length) {
    await selectSpace(ws.spaces[0].id)
    return
  }
  renderSidebar()
  renderTopbar()
  if (state.selectedSpaceId) {
    renderMessages()
    renderLiveArea()
  }
  renderComposerState()
  if (reloadMemory && state.drawerOpen && state.drawerTab === 'memory' && state.selectedSpaceId) {
    await loadMemoryFiles({ preserveIfDirty: true })
  } else if (state.drawerOpen && state.drawerTab === 'explain' && state.selectedSpaceId) {
    populateExplainBots()
  }
}

function scheduleWorkspaceRefresh({ reloadMemory = false } = {}) {
  state.refreshReloadMemory = state.refreshReloadMemory || reloadMemory
  if (state.refreshTimer) return
  state.refreshTimer = setTimeout(() => {
    const reload = state.refreshReloadMemory
    state.refreshTimer = null
    state.refreshReloadMemory = false
    void refreshWorkspace({ reloadMemory: reload })
  }, 180)
}

function flushLiveRender() {
  if (state.liveRafId !== null) {
    cancelAnimationFrame(state.liveRafId)
    state.liveRafId = null
  }
  if (state.liveThrottleTimer !== null) {
    clearTimeout(state.liveThrottleTimer)
    state.liveThrottleTimer = null
  }
  const shouldStick = state.liveStickPending
  state.liveStickPending = false
  renderLiveArea()
  if (shouldStick) scrollToBottom()
}

function scheduleLiveRender({ stick = false, throttled = false } = {}) {
  if (stick) state.liveStickPending = true
  if (throttled) {
    if (state.liveThrottleTimer !== null || state.liveRafId !== null) return
    state.liveThrottleTimer = setTimeout(() => {
      state.liveThrottleTimer = null
      state.liveRafId = requestAnimationFrame(flushLiveRender)
    }, 45)
    return
  }
  if (state.liveThrottleTimer !== null) {
    clearTimeout(state.liveThrottleTimer)
    state.liveThrottleTimer = null
  }
  if (state.liveRafId !== null) return
  state.liveRafId = requestAnimationFrame(flushLiveRender)
}

async function selectSpace(spaceId) {
  state.selectedSpaceId = spaceId
  state.unreadSpaces.delete(spaceId)
  state.searchQuery = ''
  $('search-input').value = ''
  state.pendingAttachments = []
  state.memoryDirty = false
  state.activeMemoryRel = null
  $('memory-conflict').classList.add('hidden')
  renderPendingAttachments()
  renderSidebar()
  renderTopbar()
  await loadMessages()
  if (state.selectedSpaceId !== spaceId) return
  renderLiveArea()
  renderComposerState()
  if (state.drawerOpen) {
    if (state.drawerTab === 'memory') await loadMemoryFiles()
    else populateExplainBots()
  }
  $('composer-input').focus()
}

async function loadMessages({ before } = {}) {
  const sid = state.selectedSpaceId
  if (!sid) return
  const reqId = ++state.messagesReqId
  const params = new URLSearchParams({ limit: '50' })
  if (before) params.set('before', String(before))
  if (state.searchQuery.trim()) params.set('query', state.searchQuery.trim())
  const data = await api(`/api/spaces/${encodeURIComponent(sid)}/messages?${params}`)
  if (reqId !== state.messagesReqId || state.selectedSpaceId !== sid) return
  if (before) {
    const scroller = $('chat-scroll')
    const prevHeight = scroller.scrollHeight
    state.messages = [...data.messages, ...state.messages]
    state.hasMore = data.hasMore
    renderMessages()
    scroller.scrollTop = scroller.scrollHeight - prevHeight
  } else {
    state.messages = data.messages
    state.hasMore = data.hasMore
    renderMessages()
    scrollToBottom()
  }
}

async function startEventStream() {
  while (true) {
    try {
      const res = await fetch(state.conn.url + '/api/events', {
        headers: { authorization: `Bearer ${state.conn.token}` },
      })
      if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
      if (state.sseConnectedOnce) {
        state.liveBySpace.clear()
        await refreshWorkspace({ reloadMemory: true })
        if (state.selectedSpaceId) await loadMessages()
        renderLiveArea()
        renderComposerState()
      }
      state.sseConnectedOnce = true
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        for (let idx = buf.indexOf('\n\n'); idx >= 0; idx = buf.indexOf('\n\n')) {
          const frame = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          if (frame.startsWith('data: ')) {
            try { handleEvent(JSON.parse(frame.slice(6))) } catch {}
          }
        }
      }
    } catch {
      await new Promise(r => setTimeout(r, 1000))
    }
  }
}

function handleEvent(ev) {
  const scroller = $('chat-scroll')
  switch (ev.type) {
    case 'sync':
      scheduleWorkspaceRefresh({ reloadMemory: true })
      break
    case 'routing': {
      const live = getLive(ev.spaceId)
      live.routing = !!ev.active
      renderSidebar()
      if (ev.spaceId === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        scheduleLiveRender({ stick })
        renderComposerState()
      }
      break
    }
    case 'turn': {
      const live = getLive(ev.spaceId)
      const prev = live.bots.get(ev.botId)
      live.bots.set(ev.botId, { phase: 'thinking', activity: '', preview: '', queued: prev?.queued ?? 0 })
      renderSidebar()
      if (ev.spaceId === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        scheduleLiveRender({ stick })
        renderComposerState()
      }
      break
    }
    case 'queue': {
      if (!ev.spaceId) break
      const live = getLive(ev.spaceId)
      const b = live.bots.get(ev.botId)
      if (b) b.queued = ev.count
      else if (ev.count > 0) live.bots.set(ev.botId, { phase: 'thinking', activity: '', preview: '', queued: ev.count })
      if (ev.spaceId === state.selectedSpaceId) scheduleLiveRender({ stick: isAtBottom(scroller) })
      break
    }
    case 'activity': {
      if (!ev.spaceId) break
      const live = getLive(ev.spaceId)
      const b = live.bots.get(ev.botId) ?? { phase: 'activity', activity: '', preview: '', queued: 0 }
      b.phase = 'activity'
      b.activity = ev.text
      live.bots.set(ev.botId, b)
      if (ev.spaceId === state.selectedSpaceId) scheduleLiveRender({ stick: isAtBottom(scroller) })
      break
    }
    case 'delta': {
      if (!ev.spaceId) break
      const live = getLive(ev.spaceId)
      const b = live.bots.get(ev.botId) ?? { phase: 'streaming', activity: '', preview: '', queued: 0 }
      b.phase = 'streaming'
      b.preview = (b.preview || '') + ev.chunk
      live.bots.set(ev.botId, b)
      if (ev.spaceId === state.selectedSpaceId) {
        scheduleLiveRender({ stick: isAtBottom(scroller), throttled: true })
      }
      break
    }
    case 'message': {
      const sid = ev.spaceId
      const live = getLive(sid)
      if (ev.message.from !== 'human') live.bots.delete(ev.message.from)
      if (sid === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        if (!state.searchQuery.trim() && !state.messages.some(m => m.seq === ev.message.seq)) {
          const prevLastSeq = state.messages.at(-1)?.seq ?? 0
          state.messages.push(ev.message)
          if (ev.message.seq > prevLastSeq) {
            appendMessageNode(ev.message)
          } else {
            state.messages.sort((a, b) => a.seq - b.seq)
            renderMessages()
          }
        }
        renderLiveArea()
        renderComposerState()
        if (stick) scrollToBottom()
      } else {
        state.unreadSpaces.add(sid)
        renderSidebar()
      }
      if (ev.message.from !== 'human') {
        const sp = state.workspace?.spaces.find(s => s.id === sid)
        void desktop?.notify({
          title: `${botName(ev.message.from, ev.message.from_name)} · ${sp?.name || '雅集'}`,
          body: ev.message.text.slice(0, 120),
          spaceId: sid,
        })
      }
      scheduleWorkspaceRefresh({ reloadMemory: false })
      break
    }
    case 'no_reply':
    case 'interrupted': {
      if (ev.spaceId) {
        getLive(ev.spaceId).bots.delete(ev.botId)
        renderSidebar()
        if (ev.spaceId === state.selectedSpaceId) {
          if (ev.type === 'interrupted') showToast(`${botName(ev.botId)} 已中止`, 'info', 2200)
          renderLiveArea()
          renderComposerState()
        }
      }
      break
    }
    case 'turn_error': {
      const sid = ev.spaceId || state.selectedSpaceId
      if (sid) {
        getLive(sid).bots.delete(ev.botId)
        const list = state.errorsBySpace.get(sid) ?? []
        list.push({ id: `${Date.now()}-${Math.random()}`, botId: ev.botId, text: ev.error })
        state.errorsBySpace.set(sid, list.slice(-5))
        renderSidebar()
        if (sid === state.selectedSpaceId) {
          const stick = isAtBottom(scroller)
          renderLiveArea()
          renderComposerState()
          if (stick) scrollToBottom()
        }
        void desktop?.notify({ title: `${botName(ev.botId)} 执行出错`, body: ev.error, spaceId: sid })
      }
      break
    }
    case 'human_error': {
      if (ev.spaceId === state.selectedSpaceId) showToast(ev.error)
      break
    }
    case 'memory_changed': {
      const sid = ev.spaceId || state.selectedSpaceId
      if (!sid) break
      const list = state.memoryDiffs.get(sid) ?? []
      list.push({ id: `${Date.now()}-${Math.random()}`, botId: ev.botId, files: ev.files, ts: Date.now() })
      state.memoryDiffs.set(sid, list.slice(-10))
      if (sid === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        renderLiveArea()
        if (stick) scrollToBottom()
        if (state.drawerOpen && state.drawerTab === 'memory') void loadMemoryFiles({ preserveIfDirty: true })
      }
      break
    }
    case 'dream_start':
    case 'dream_end':
    case 'dream':
    case 'dream_error': {
      if (ev.type === 'dream') {
        showToast(`做梦完成 · ${botName(ev.botId)}：${ev.summary || 'done'}`, 'info', 4500)
      } else if (ev.type === 'dream_error') {
        showToast(`做梦失败：${ev.error}`)
      }
      scheduleWorkspaceRefresh({ reloadMemory: true })
      scheduleLiveRender({ stick: isAtBottom(scroller) })
      break
    }
  }
}

// ── Rendering ──────────────────────────────────────────────────────────────────

function renderSidebar() {
  const ws = state.workspace
  if (!ws) return
  const lounge = ws.spaces.find(s => s.isLounge)
  $('btn-lounge').classList.toggle('active', !!lounge && lounge.id === state.selectedSpaceId)
  const loungeDot = $('lounge-indicator')
  if (lounge && (isSpaceBusy(lounge.id) || state.unreadSpaces.has(lounge.id))) {
    loungeDot.className = `status-dot ${isSpaceBusy(lounge.id) ? 'busy' : 'unread'}`
  } else {
    loungeDot.className = 'status-dot hidden'
  }

  const dirs = ws.spaces.filter(s => !s.isLounge)
  const byProject = new Map()
  const ungrouped = []
  for (const s of dirs) {
    if (s.project) {
      if (!byProject.has(s.project)) byProject.set(s.project, [])
      byProject.get(s.project).push(s)
    } else ungrouped.push(s)
  }

  const sections = []
  for (const [proj, spaces] of [...byProject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    sections.push({ key: `proj:${proj}`, label: `Project · ${proj}`, spaces })
  }
  if (ungrouped.length) sections.push({ key: 'ungrouped', label: '目录空间', spaces: ungrouped })

  const tree = $('space-tree')
  if (!sections.length) {
    tree.innerHTML = '<div class="muted-text" style="padding:14px 8px;">暂无目录空间，点击上方「打开目录」加入工作区。</div>'
    return
  }

  tree.innerHTML = sections.map(sec => {
    const collapsed = state.collapsedGroups.has(sec.key)
    const itemsHtml = collapsed ? '' : sec.spaces.map(s => {
      const busy = isSpaceBusy(s.id)
      const unread = state.unreadSpaces.has(s.id)
      const dot = busy ? '<span class="status-dot busy"></span>' : unread ? '<span class="status-dot unread"></span>' : ''
      const rosterText = s.roster.length ? s.roster.map(id => botName(id)).join(' · ') : '空阵容'
      return `
        <div class="space-item${s.id === state.selectedSpaceId ? ' active' : ''}" data-space-id="${escapeHtml(s.id)}" data-testid="space-item-${escapeHtml(s.name)}">
          ${dot}
          <div class="space-item-main">
            <div class="space-item-name">${escapeHtml(s.name)}</div>
            <div class="space-item-sub">${escapeHtml(rosterText)}</div>
          </div>
          <button class="space-item-rm" data-rm-space="${escapeHtml(s.id)}" title="移除空间记录（不删代码目录）">✕</button>
        </div>`
    }).join('')
    return `
      <div class="space-group">
        <div class="space-group-title" data-toggle-group="${escapeHtml(sec.key)}">
          <span>${collapsed ? '▸' : '▾'} ${escapeHtml(sec.label)}</span>
          <span>${sec.spaces.length}</span>
        </div>
        ${itemsHtml}
      </div>`
  }).join('')
}

function renderTopbar() {
  const sp = currentSpace()
  const ws = state.workspace
  const hasSpace = !!sp
  $('empty-state').classList.toggle('hidden', hasSpace)
  $('chat-scroll').classList.toggle('hidden', !hasSpace)
  $('composer-wrap').classList.toggle('hidden', !hasSpace)
  $('topbar-meta-row').classList.toggle('hidden', !hasSpace)
  $('btn-space-path').classList.toggle('hidden', !hasSpace)
  $('select-project').classList.toggle('hidden', !hasSpace)
  $('search-input').classList.toggle('hidden', !hasSpace)
  $('space-actions').classList.toggle('hidden', !hasSpace)

  if (!sp || !ws) {
    $('space-title').textContent = '雅集工作台'
    $('roster-bar').innerHTML = ''
    $('btn-router-toggle').classList.add('hidden')
    return
  }

  $('space-title').textContent = sp.isLounge ? '茶室 Lounge' : sp.name
  const pathBtn = $('btn-space-path')
  pathBtn.textContent = sp.cwd
  pathBtn.dataset.path = sp.cwd

  const projSel = $('select-project')
  const projOpts = [`<option value="">无 Project</option>`]
  for (const p of ws.projects) {
    projOpts.push(`<option value="${escapeHtml(p.id)}"${sp.project === p.id ? ' selected' : ''}>proj: ${escapeHtml(p.id)}</option>`)
  }
  projSel.innerHTML = projOpts.join('')

  const botMap = new Map(ws.bots.map(b => [b.id, b]))
  const pills = sp.roster.map(id => {
    const b = botMap.get(id)
    const label = b?.name || id
    const modelInfo = b ? [b.harness.adapter, b.harness.model || 'default'].join('/') : ''
    return `
      <span class="bot-pill" data-testid="roster-pill-${escapeHtml(id)}" data-bot-name="${escapeHtml(label)}">
        <span class="bot-pill-name" data-edit-bot="${escapeHtml(id)}" title="点击编辑名称与全局 Harness">${escapeHtml(label)}</span>
        <span class="bot-pill-model">${escapeHtml(modelInfo)}</span>
        <button class="bot-pill-x" data-remove-roster="${escapeHtml(id)}" title="移出当前房间">×</button>
      </span>`
  })
  pills.push('<button class="bot-add-btn" id="btn-add-roster" data-testid="btn-add-roster">+ Bot</button>')
  $('roster-bar').innerHTML = pills.join('')

  const routerBtn = $('btn-router-toggle')
  if (sp.roster.length > 1) {
    const enabled = ws.config.router?.enabled === true
    routerBtn.classList.remove('hidden')
    routerBtn.classList.toggle('on', enabled)
    routerBtn.textContent = enabled ? 'router:on' : 'broadcast'
  } else {
    routerBtn.classList.add('hidden')
  }
}

function renderMessageCardHtml(m, sp, solo) {
  const isHuman = m.from === 'human'
  const isSystem = m.from === 'system'
  const kind = isHuman ? 'human' : isSystem ? 'system' : 'bot'
  const fromLabel = isHuman ? 'you' : botName(m.from, m.from_name)
  const toList = m.to.map((id, i) => id === 'human' ? 'you' : botName(id, m.to_names?.[i])).join(', ') || 'all'
  const direct = m.to.length === 1 && (isHuman || m.to[0] === 'human')
  const toHtml = solo && direct ? '' : `<span class="msg-to">→ ${escapeHtml(toList)}</span>`
  const bodyHtml = isHuman || isSystem
    ? `<div class="msg-body plain">${escapeHtml(m.text)}</div>`
    : `<div class="msg-body">${renderMarkdownHtml(m.text)}</div>`

  const filesHtml = (m.attachments?.length)
    ? `<div class="msg-attachments">${m.attachments.map(f => {
      const url = mediaUrl(sp.id, f.path)
      if (f.mime.startsWith('image/')) {
        return `<img class="attach-img" src="${url}" alt="${escapeHtml(f.name)}" data-lightbox="${url}" data-caption="${escapeHtml(f.name)}" />`
      }
      if (f.mime.startsWith('video/')) {
        return `<video class="attach-video" src="${url}" controls></video>`
      }
      if (f.mime.startsWith('audio/')) {
        return `<audio src="${url}" controls></audio>`
      }
      return `<span class="attach-chip">📄 ${escapeHtml(f.name)} (${Math.max(1, Math.round(f.size / 1024))} KB)</span>`
    }).join('')}</div>`
    : ''

  return `
    <article class="msg-card ${kind}" data-seq="${m.seq}">
      <div class="msg-head">
        <span class="msg-from ${kind}">${escapeHtml(fromLabel)}</span>
        ${toHtml}
        <span class="msg-meta">#${m.seq} · ${formatTime(m.ts)}</span>
      </div>
      ${bodyHtml}
      ${filesHtml}
    </article>`
}

function appendMessageNode(m) {
  const sp = currentSpace()
  if (!sp) return
  const list = $('message-list')
  if (!list.querySelector('.msg-card')) {
    renderMessages()
    return
  }
  const solo = sp.roster.length <= 1
  list.insertAdjacentHTML('beforeend', renderMessageCardHtml(m, sp, solo))
}

function renderMessages() {
  const sp = currentSpace()
  if (!sp) return
  $('load-more-wrap').classList.toggle('hidden', !state.hasMore)
  const solo = sp.roster.length <= 1
  const list = $('message-list')
  if (!state.messages.length) {
    list.innerHTML = '<div class="muted-text" style="text-align:center;padding:36px 0;">暂无消息，输入内容开始对话。</div>'
    return
  }
  list.innerHTML = state.messages.map(m => renderMessageCardHtml(m, sp, solo)).join('')
}

function renderLiveArea() {
  if (state.liveRafId !== null) {
    cancelAnimationFrame(state.liveRafId)
    state.liveRafId = null
  }
  if (state.liveThrottleTimer !== null) {
    clearTimeout(state.liveThrottleTimer)
    state.liveThrottleTimer = null
  }
  const sid = state.selectedSpaceId
  const el = $('live-area')
  if (!sid) { el.innerHTML = ''; return }
  const live = getLive(sid)
  const parts = []

  if (live.routing) {
    parts.push(`<div class="activity-card"><span class="status-dot busy"></span><span>智能路由器正在选择收件人…</span><button class="stop-mini" data-stop-bot="">停止</button></div>`)
  }

  for (const [botId, info] of live.bots.entries()) {
    const labelName = botName(botId)
    const q = info.queued ? ` (${info.queued} 排队中)` : ''
    if (info.preview) {
      const cacheKey = `${sid}:${botId}`
      let cached = state.streamHtmlCache.get(cacheKey)
      if (!cached || cached.text !== info.preview) {
        cached = { text: info.preview, html: renderMarkdownHtml(info.preview) }
        state.streamHtmlCache.set(cacheKey, cached)
      }
      parts.push(`
        <article class="msg-card bot streaming" data-streaming-bot="${escapeHtml(botId)}">
          <div class="msg-head">
            <span class="status-dot busy"></span>
            <span class="msg-from bot">${escapeHtml(labelName)}</span>
            <span class="msg-to">${escapeHtml(info.activity ? `· ${info.activity}` : '正在回复…')}${escapeHtml(q)}</span>
            <button class="stop-mini" data-stop-bot="${escapeHtml(botId)}">停止</button>
          </div>
          <div class="msg-body">${cached.html}</div>
        </article>`)
    } else {
      state.streamHtmlCache.delete(`${sid}:${botId}`)
      const label = info.activity ? `${labelName}: ${info.activity}` : `${labelName} thinking…`
      parts.push(`
        <div class="activity-card">
          <span class="status-dot busy"></span>
          <span>${escapeHtml(label + q)}</span>
          <button class="stop-mini" data-stop-bot="${escapeHtml(botId)}">停止</button>
        </div>`)
    }
  }
  for (const key of state.streamHtmlCache.keys()) {
    if (key.startsWith(`${sid}:`) && !live.bots.has(key.slice(sid.length + 1))) {
      state.streamHtmlCache.delete(key)
    }
  }

  for (const botId of state.workspace?.dreaming ?? []) {
    parts.push(`<div class="activity-card"><span class="status-dot busy"></span><span>${escapeHtml(botName(botId))} 正在做梦整理长期记忆…</span></div>`)
  }

  const diffs = state.memoryDiffs.get(sid) ?? []
  for (const item of diffs) {
    const ownerLabel = botName(item.botId)
    for (const file of item.files) {
      const normHome = state.conn.home.replaceAll('\\', '/').replace(/\/$/, '') + '/'
      const normFile = file.path.replaceAll('\\', '/')
      const rel = normFile.startsWith(normHome) ? normFile.slice(normHome.length) : normFile
      const linesHtml = file.lines.map(l => `<div class="${l.startsWith('+') ? 'diff-add' : 'diff-del'}">${escapeHtml(l)}</div>`).join('')
      parts.push(`
        <div class="diff-card" data-testid="memory-diff-card">
          <div class="diff-head">
            <span>记忆已更新 · ${escapeHtml(ownerLabel)}</span>
            <div class="diff-actions">
              <button class="diff-file-link" data-open-memory="${escapeHtml(rel)}">${escapeHtml(rel)}</button>
              <button class="stop-mini" data-dismiss-diff="${escapeHtml(item.id)}" title="关闭提示">×</button>
            </div>
          </div>
          <div class="diff-lines">${linesHtml}</div>
        </div>`)
    }
  }

  const errs = state.errorsBySpace.get(sid) ?? []
  for (const err of errs) {
    parts.push(`
      <div class="msg-card error">
        <div class="msg-head">
          <span class="msg-from">${escapeHtml(err.botId ? botName(err.botId) : 'Error')}</span>
          <button class="stop-mini" data-dismiss-error="${escapeHtml(err.id)}">关闭</button>
        </div>
        <div class="msg-body plain">${escapeHtml(err.text)}</div>
      </div>`)
  }

  el.innerHTML = parts.join('')
}

function renderComposerState() {
  const sp = currentSpace()
  const ws = state.workspace
  if (!sp || !ws) return
  const busy = isSpaceBusy(sp.id)
  $('btn-stop').classList.toggle('hidden', !busy)
  $('btn-interrupt').classList.toggle('hidden', !busy)

  const names = sp.roster.map(id => botName(id))
  const mode = names.length === 1
    ? `${names[0]} · 1-on-1`
    : names.length > 1
      ? `${names.join(' · ')} · ${ws.config.router?.enabled ? 'router:on' : 'broadcast'}`
      : 'empty roster'
  const proj = sp.project ? `proj:${sp.project} · ` : ''
  const mem = `mem:${ws.config.memory_mode}`
  $('composer-status').innerHTML = `<span>${escapeHtml(proj + mode)}</span><span>${escapeHtml(mem)} · Enter 发送 · Shift+Enter 换行</span>`
}

function renderPendingAttachments() {
  const wrap = $('pending-attachments')
  if (!state.pendingAttachments.length) {
    wrap.classList.add('hidden')
    wrap.innerHTML = ''
    return
  }
  wrap.classList.remove('hidden')
  wrap.innerHTML = state.pendingAttachments.map((item, i) => `
    <span class="pending-chip">
      <span>📎 ${escapeHtml(item.name)}</span>
      <button data-rm-attach="${i}" title="移除">×</button>
    </span>`).join('')
}

// ── Sending & Mention Popup ────────────────────────────────────────────────────

async function sendDraft({ interrupt = false } = {}) {
  const sp = currentSpace()
  if (!sp) return
  const input = $('composer-input')
  const text = input.value
  const attachments = state.pendingAttachments.map(a => a.path)
  if (!text.trim() && !attachments.length) return
  try {
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, interrupt, attachments }),
    })
    input.value = ''
    autoResizeTextarea()
    state.pendingAttachments = []
    renderPendingAttachments()
    hideMentionPopup()
  } catch (err) {
    showToast(err.message)
  }
}

function autoResizeTextarea() {
  const el = $('composer-input')
  el.style.height = 'auto'
  el.style.height = `${Math.min(180, Math.max(24, el.scrollHeight))}px`
}

function updateMentionPopup() {
  const sp = currentSpace()
  const el = $('composer-input')
  if (!sp || !sp.roster.length) return hideMentionPopup()
  const pos = el.selectionStart
  const before = el.value.slice(0, pos)
  const match = before.match(/(?:^|\s)@([^\s@]*)$/)
  if (!match) return hideMentionPopup()
  const query = match[1].normalize('NFC').toLowerCase()
  const candidates = [...sp.roster.map(id => botName(id)), ...(sp.roster.length > 1 ? ['all'] : [])]
  const items = candidates.filter(name => name.normalize('NFC').toLowerCase().startsWith(query))
  if (!items.length) return hideMentionPopup()
  const start = pos - match[1].length - 1
  state.mentionState = { start, end: pos, items, index: 0 }
  renderMentionPopup()
}

function renderMentionPopup() {
  const popup = $('mention-popup')
  if (!state.mentionState) { popup.classList.add('hidden'); return }
  popup.classList.remove('hidden')
  popup.innerHTML = state.mentionState.items.map((name, i) => `
    <div class="mention-item${i === state.mentionState.index ? ' active' : ''}" data-mention-idx="${i}">
      <span>@${escapeHtml(name)}</span>
      <span class="muted-text">${name === 'all' ? '广播全员' : '成员'}</span>
    </div>`).join('')
}

function hideMentionPopup() {
  state.mentionState = null
  $('mention-popup').classList.add('hidden')
}

function applyMention(index) {
  if (!state.mentionState) return
  const name = state.mentionState.items[index]
  if (!name) return
  const el = $('composer-input')
  const { start, end } = state.mentionState
  const insert = `@${name} `
  el.value = el.value.slice(0, start) + insert + el.value.slice(end)
  const nextPos = start + insert.length
  el.setSelectionRange(nextPos, nextPos)
  hideMentionPopup()
  el.focus()
}

async function addLocalFiles(files) {
  const sp = currentSpace()
  if (!sp) return
  for (const file of files) {
    const realPath = desktop?.getPathForFile?.(file)
    if (realPath) {
      state.pendingAttachments.push({ path: realPath, name: file.name || realPath.split(/[\\/]/).pop() })
    } else {
      const buf = await file.arrayBuffer()
      const uploaded = await api(`/api/spaces/${encodeURIComponent(sp.id)}/upload`, {
        method: 'POST',
        headers: { 'x-filename': encodeURIComponent(file.name || 'paste.png') },
        body: new Uint8Array(buf),
      })
      state.pendingAttachments.push({ path: uploaded.path, name: uploaded.name })
    }
  }
  renderPendingAttachments()
}

// ── Right Drawer: Memory & Explain ─────────────────────────────────────────────

function openDrawer(tab, opts = {}) {
  state.drawerOpen = true
  state.drawerTab = tab || state.drawerTab
  $('drawer').classList.remove('hidden')
  for (const btn of document.querySelectorAll('.drawer-tab')) {
    btn.classList.toggle('active', btn.dataset.tab === state.drawerTab)
  }
  $('pane-memory').classList.toggle('hidden', state.drawerTab !== 'memory')
  $('pane-explain').classList.toggle('hidden', state.drawerTab !== 'explain')
  if (state.drawerTab === 'memory') void loadMemoryFiles(opts)
  else populateExplainBots()
}

function closeDrawer() {
  state.drawerOpen = false
  $('drawer').classList.add('hidden')
}

async function loadMemoryFiles({ preserveIfDirty = false, selectRel } = {}) {
  const sid = state.selectedSpaceId
  if (!sid) return
  const reqId = ++state.memoryReqId
  const data = await api(`/api/spaces/${encodeURIComponent(sid)}/memory`)
  if (reqId !== state.memoryReqId || state.selectedSpaceId !== sid) return
  state.memoryFiles = data.files
  $('btn-new-proj-file').classList.toggle('hidden', !data.project)

  const sel = $('memory-file-select')
  const groups = ['User', 'Bot', 'Project']
  sel.innerHTML = groups.map(g => {
    const items = data.files.filter(f => f.group === g)
    if (!items.length) return ''
    return `<optgroup label="${g}">${items.map(f =>
      `<option value="${escapeHtml(f.relPath)}">${escapeHtml(f.label)}${f.readonly ? ' (只读)' : ''}</option>`,
    ).join('')}</optgroup>`
  }).join('')

  const wanted = selectRel || state.activeMemoryRel || data.files[0]?.relPath
  const file = data.files.find(f => f.relPath === wanted) ?? data.files[0]
  if (!file) {
    $('memory-editor').value = ''
    $('memory-meta').textContent = ''
    return
  }

  sel.value = file.relPath
  const switched = state.activeMemoryRel !== file.relPath
  state.activeMemoryRel = file.relPath

  if (!switched && preserveIfDirty) {
    if (file.mtimeMs === state.memoryMtimeMs) return
    if (state.memoryDirty) {
      $('memory-conflict').classList.remove('hidden')
      return
    }
  }

  $('memory-conflict').classList.add('hidden')
  $('memory-editor').value = file.content
  $('memory-editor').readOnly = !!file.readonly
  $('btn-memory-save').disabled = !!file.readonly
  state.memoryMtimeMs = file.mtimeMs
  state.memoryDirty = false
  $('memory-meta').textContent = `${file.relPath} · ${file.size} B${file.readonly ? ' · 只读' : ''}`
  if (switched) $('memory-save-state').textContent = ''
}

async function saveMemory({ force = false } = {}) {
  const file = state.memoryFiles.find(f => f.relPath === state.activeMemoryRel)
  if (!file || file.readonly) return
  try {
    const res = await api('/api/memory/file', {
      method: 'PUT',
      body: JSON.stringify({
        relPath: file.relPath,
        content: $('memory-editor').value,
        expectedMtimeMs: state.memoryMtimeMs,
        force,
      }),
    })
    state.memoryMtimeMs = res.mtimeMs
    state.memoryDirty = false
    $('memory-conflict').classList.add('hidden')
    $('memory-meta').textContent = `${file.relPath} · ${res.size} B`
    $('memory-save-state').textContent = `已保存 ${formatTime(new Date().toISOString())}`
  } catch (err) {
    if (err.status === 409) {
      $('memory-conflict').classList.remove('hidden')
      $('memory-save-state').textContent = '保存冲突'
    } else {
      showToast(err.message)
    }
  }
}

function populateExplainBots() {
  const sp = currentSpace()
  const sel = $('explain-bot-select')
  if (!sp || !sp.roster.length) {
    sel.innerHTML = '<option value="">无驻场 Bot</option>'
    return
  }
  const prev = sel.value
  sel.innerHTML = sp.roster.map(id => `<option value="${escapeHtml(id)}">${escapeHtml(botName(id))}</option>`).join('')
  if (sp.roster.includes(prev)) sel.value = prev
}

async function runExplain() {
  const sp = currentSpace()
  const botId = $('explain-bot-select').value
  if (!sp || !botId) return
  try {
    const data = await api(`/api/spaces/${encodeURIComponent(sp.id)}/explain`, {
      method: 'POST',
      body: JSON.stringify({ botId, text: $('explain-draft').value }),
    })
    const { plan } = data
    const maxTokens = Math.max(1, ...plan.sections.map(s => s.tokens))
    const bars = plan.sections.length
      ? plan.sections.map(s => `
        <div class="explain-bar-row">
          <div class="explain-bar-head">
            <span>${escapeHtml(s.name)}</span>
            <span class="muted-text">${s.bytes} B · ~${s.tokens} tok</span>
          </div>
          <div class="explain-bar-track"><div class="explain-bar-fill" style="width:${Math.max(4, Math.round(s.tokens / maxTokens * 100))}%"></div></div>
        </div>`).join('')
      : '<div class="muted-text" style="margin-top:6px;">温续跑（仅发送本轮增量消息帧，0 个系统分段）</div>'
    $('explain-result').innerHTML = `
      <div class="explain-summary">
        <div><strong>${escapeHtml(plan.botName || botName(plan.botId))}</strong> · <code>${escapeHtml(plan.mode)}</code> · ${escapeHtml(plan.reason)}</div>
        <div class="muted-text" style="margin-top:3px;">总计 ${plan.totalChars} 字符 · ~${plan.totalTokens} tokens</div>
        ${bars}
      </div>
      ${plan.systemContext ? `<details open><summary>System Context</summary><pre class="explain-pre">${escapeHtml(plan.systemContext)}</pre></details>` : ''}
      <details open><summary>Turn Prompt</summary><pre class="explain-pre">${escapeHtml(plan.prompt)}</pre></details>`
  } catch (err) {
    showToast(err.message)
  }
}

// ── Modals (Bots / Projects / Settings / Roster Add / Harness / Quick Switch) ─

function showModal(title, html, onMount) {
  $('modal-title').textContent = title
  $('modal-body').innerHTML = html
  $('modal-backdrop').classList.remove('hidden')
  onMount?.($('modal-body'))
}

function hideModal() {
  $('modal-backdrop').classList.add('hidden')
  $('modal-body').innerHTML = ''
}

function openAddRosterModal() {
  const sp = currentSpace()
  const ws = state.workspace
  if (!sp || !ws) return
  const available = ws.bots.filter(b => !sp.roster.includes(b.id))
  const listHtml = available.length
    ? available.map(b => `
      <div class="list-card">
        <div class="list-card-meta">
          <div class="list-card-title">${escapeHtml(b.name)} <span class="badge badge-id">${escapeHtml(b.id)}</span></div>
          <div class="list-card-sub">${escapeHtml([b.harness.adapter, b.harness.model || 'default', b.harness.effort].filter(Boolean).join('/'))}</div>
        </div>
        <button class="primary-btn" data-add-bot="${escapeHtml(b.id)}">加入房间</button>
      </div>`).join('')
    : '<div class="muted-text">所有全局 Bot 已在当前房间，可在底部「Bots」创建新 Bot。</div>'
  showModal('添加 Bot 到当前房间', listHtml, body => {
    body.addEventListener('click', async e => {
      const id = e.target.closest('[data-add-bot]')?.dataset.addBot
      if (!id) return
      await api(`/api/spaces/${encodeURIComponent(sp.id)}/roster`, {
        method: 'PUT',
        body: JSON.stringify({ bots: [...sp.roster, id] }),
      })
      hideModal()
      await refreshWorkspace()
    })
  })
}

function openHarnessModal(botId) {
  const b = state.workspace?.bots.find(x => x.id === botId)
  if (!b) return
  const h = b.harness
  showModal(`编辑全局 Bot · ${b.name}`, `
    <p class="muted-text" style="margin:0;">不可变标识：<code>${escapeHtml(b.id)}</code> · 改名即时生效不重置活会话；修改 Harness 后全目录生效并自动触发有锚点热交接。</p>
    <div class="form-grid">
      <div class="form-field full">
        <label>名称 (Name，可变称呼，用于 @点名 与 [[to:]])</label>
        <input id="h-name" value="${escapeHtml(b.name)}" placeholder="1-32 位中英文/数字/_/-" data-testid="edit-bot-name" />
      </div>
      <div class="form-field">
        <label>Adapter</label>
        <select id="h-adapter">
          ${['codex', 'pi', 'agy', 'acp', 'scripted'].map(a => `<option value="${a}"${h.adapter === a ? ' selected' : ''}>${a}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label>Command (ACP 必填)</label>
        <input id="h-command" value="${escapeHtml(h.command || '')}" placeholder="如 agy" />
      </div>
      <div class="form-field">
        <label>Model (留空用默认)</label>
        <input id="h-model" value="${escapeHtml(h.model || '')}" />
      </div>
      <div class="form-field">
        <label>Effort</label>
        <select id="h-effort">
          ${['', 'low', 'medium', 'high', 'xhigh', 'max'].map(v => `<option value="${v}"${(h.effort || '') === v ? ' selected' : ''}>${v || 'default'}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label>Permission</label>
        <select id="h-permission">
          ${['', 'full', 'default'].map(v => `<option value="${v}"${(h.permission || '') === v ? ' selected' : ''}>${v || 'default'}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label>Extra Args (JSON 数组)</label>
        <input id="h-extra" value="${escapeHtml(h.extra_args ? JSON.stringify(h.extra_args) : '')}" placeholder='["acp","--stdio"]' />
      </div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="secondary-btn" id="h-cancel">取消</button>
      <button class="primary-btn" id="h-save">保存全局设置</button>
    </div>`, body => {
    body.querySelector('#h-cancel').onclick = hideModal
    body.querySelector('#h-save').onclick = async () => {
      try {
        const nextName = body.querySelector('#h-name').value.trim()
        let extra_args
        const rawExtra = body.querySelector('#h-extra').value.trim()
        if (rawExtra) extra_args = JSON.parse(rawExtra)
        let renameNote = ''
        if (nextName && nextName !== b.name) {
          const renamed = await api(`/api/bots/${encodeURIComponent(botId)}/name`, {
            method: 'PUT',
            body: JSON.stringify({ name: nextName }),
          })
          if (renamed.mentionsInFiles?.length) {
            renameNote = `（提示：${renamed.mentionsInFiles.join(', ')} 仍包含旧名 "${renamed.oldName}"）`
          }
        }
        await api(`/api/bots/${encodeURIComponent(botId)}/harness`, {
          method: 'PUT',
          body: JSON.stringify({
            adapter: body.querySelector('#h-adapter').value,
            command: body.querySelector('#h-command').value,
            model: body.querySelector('#h-model').value,
            effort: body.querySelector('#h-effort').value,
            permission: body.querySelector('#h-permission').value,
            extra_args,
          }),
        })
        hideModal()
        await refreshWorkspace()
        showToast(`已保存 ${nextName || b.name} 的全局配置${renameNote}`, 'info', renameNote ? 5000 : 3200)
      } catch (err) {
        showToast(err.message)
      }
    }
  })
}

function openBotsModal() {
  const ws = state.workspace
  if (!ws) return
  const listHtml = ws.bots.map(b => {
    const prefix = `${b.name} · `
    const dreamNote = b.dreamStatus.startsWith(prefix) ? b.dreamStatus.slice(prefix.length) : b.dreamStatus
    return `
    <div class="list-card" data-testid="bot-card-${escapeHtml(b.id)}">
      <div class="list-card-meta">
        <div class="list-card-title">
          ${escapeHtml(b.name)}
          <span class="badge badge-id">${escapeHtml(b.id)}</span>
          ${b.isDefault ? '<span class="badge badge-default">默认</span>' : ''}
        </div>
        <div class="list-card-sub">${escapeHtml([b.harness.adapter, b.harness.command, b.harness.model || 'default', b.harness.effort].filter(Boolean).join(' / '))} · ${escapeHtml(dreamNote)}</div>
      </div>
      <div class="row-actions">
        ${b.isDefault ? '' : `<button class="ghost-btn" data-bot-default="${escapeHtml(b.id)}">设为默认</button>`}
        <button class="ghost-btn" data-bot-harness="${escapeHtml(b.id)}">编辑</button>
        <button class="ghost-btn" data-bot-dream="${escapeHtml(b.id)}">做梦</button>
        <button class="danger-btn" data-bot-del="${escapeHtml(b.id)}"${b.isDefault ? ' disabled title="请先将其他 Bot 设为默认后再删除"' : ''}>删除</button>
      </div>
    </div>`
  }).join('') || '<div class="muted-text">暂无全局 Bot。</div>'

  showModal('全局 Bots 管理', `
    ${listHtml}
    <hr class="md-hr" />
    <div class="form-grid">
      <div class="form-field"><label>新 Bot 名称</label><input id="nb-name" placeholder="如 reviewer 或 架构师" data-testid="nb-name" /></div>
      <div class="form-field">
        <label>Adapter</label>
        <select id="nb-adapter">
          <option value="codex">codex</option><option value="acp">acp</option><option value="pi">pi</option><option value="agy">agy</option><option value="scripted">scripted</option>
        </select>
      </div>
      <div class="form-field"><label>Command (ACP 必填)</label><input id="nb-command" placeholder="如 agy" /></div>
      <div class="form-field"><label>Model (可留空)</label><input id="nb-model" /></div>
      <div class="form-field">
        <label>Effort</label>
        <select id="nb-effort">
          <option value="">default</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="xhigh">xhigh</option><option value="max">max</option>
        </select>
      </div>
      <div class="form-field">
        <label>Permission</label>
        <select id="nb-permission">
          <option value="full">full</option><option value="default">default</option>
        </select>
      </div>
      <div class="form-field full"><label>SOUL.md</label><textarea id="nb-soul" placeholder="角色定位与视角…"></textarea></div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="primary-btn" id="nb-create" data-testid="nb-create">创建 Bot</button>
    </div>`, body => {
    body.addEventListener('click', async e => {
      const defId = e.target.closest('[data-bot-default]')?.dataset.botDefault
      if (defId) {
        try {
          await api('/api/config', { method: 'PUT', body: JSON.stringify({ default_bot: defId }) })
          await refreshWorkspace()
          showToast(`已将 ${botName(defId)} 设为全局默认 Bot`, 'info')
          openBotsModal()
        } catch (err) { showToast(err.message) }
        return
      }
      const editId = e.target.closest('[data-bot-harness]')?.dataset.botHarness
      if (editId) return openHarnessModal(editId)
      const dreamId = e.target.closest('[data-bot-dream]')?.dataset.botDream
      if (dreamId) {
        await api('/api/dream', { method: 'POST', body: JSON.stringify({ botId: dreamId, force: true }) })
        showToast(`已触发 ${botName(dreamId)} 做梦`, 'info')
        return
      }
      const delBtn = e.target.closest('[data-bot-del]')
      const delId = delBtn?.dataset.botDel
      if (delId && !delBtn.disabled) {
        try {
          await api(`/api/bots/${encodeURIComponent(delId)}`, { method: 'DELETE' })
          await refreshWorkspace()
          openBotsModal()
        } catch (err) { showToast(err.message) }
      }
    })
    body.querySelector('#nb-create').onclick = async () => {
      try {
        const adapter = body.querySelector('#nb-adapter').value
        const command = body.querySelector('#nb-command').value.trim()
        const permission = body.querySelector('#nb-permission').value
        const extra_args = adapter === 'acp' && command === 'agy'
          ? (permission === 'full' ? ['acp', '--stdio', '--dangerously-skip-permissions'] : ['acp', '--stdio'])
          : undefined
        await api('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            name: body.querySelector('#nb-name').value.trim(),
            soul: body.querySelector('#nb-soul').value,
            harness: {
              adapter,
              command,
              model: body.querySelector('#nb-model').value.trim(),
              effort: body.querySelector('#nb-effort').value,
              permission,
              extra_args,
            },
          }),
        })
        await refreshWorkspace()
        openBotsModal()
      } catch (err) {
        showToast(err.message)
      }
    }
  })
}

function openProjectsModal() {
  const ws = state.workspace
  if (!ws) return
  const listHtml = ws.projects.map(p => `
    <div class="list-card">
      <div class="list-card-meta">
        <div class="list-card-title">${escapeHtml(p.id)}</div>
        <div class="list-card-sub">${p.files.length} 个文件 · ${escapeHtml(p.description.split('\n')[0] || '无描述')}</div>
      </div>
      <button class="danger-btn" data-proj-del="${escapeHtml(p.id)}">删除</button>
    </div>`).join('') || '<div class="muted-text">暂无薄壳 Project。</div>'

  showModal('薄壳 Projects 管理', `
    ${listHtml}
    <hr class="md-hr" />
    <div class="form-grid">
      <div class="form-field full"><label>新 Project ID</label><input id="np-id" placeholder="如 yaji" /></div>
      <div class="form-field full"><label>project.md 初始说明</label><textarea id="np-desc" placeholder="跨目录长期项目目标与约束…"></textarea></div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="primary-btn" id="np-create">创建 Project</button>
    </div>`, body => {
    body.addEventListener('click', async e => {
      const delId = e.target.closest('[data-proj-del]')?.dataset.projDel
      if (!delId) return
      await api(`/api/projects/${encodeURIComponent(delId)}`, { method: 'DELETE' })
      await refreshWorkspace()
      openProjectsModal()
    })
    body.querySelector('#np-create').onclick = async () => {
      try {
        await api('/api/projects', {
          method: 'POST',
          body: JSON.stringify({ id: body.querySelector('#np-id').value.trim(), description: body.querySelector('#np-desc').value }),
        })
        await refreshWorkspace()
        openProjectsModal()
      } catch (err) { showToast(err.message) }
    }
  })
}

async function openSettingsModal() {
  const ws = state.workspace
  if (!ws) return
  const doc = await api('/api/doctor')
  const cfg = ws.config
  const r = cfg.router ?? { enabled: false, adapter: '', command: '', model: '', effort: '', timeout_ms: ws.defaultRouteTimeout }
  showModal('全局设置与体检 (config.toml)', `
    <div class="list-card">
      <div class="list-card-meta">
        <div class="list-card-title">环境状态 · ${doc.ok ? '正常' : '需检查'} (${escapeHtml(doc.channel)})</div>
        <div class="list-card-sub">Node ${escapeHtml(doc.node)} · YAJI_HOME=${escapeHtml(doc.home)}</div>
        <div class="list-card-sub">CLI: ${Object.entries(doc.clis).map(([k, v]) => `${k}=${v ? 'OK' : 'missing'}`).join(' · ')}</div>
        ${doc.errors.length ? `<div class="list-card-sub" style="color:var(--danger)">${escapeHtml(doc.errors.join(' | '))}</div>` : ''}
      </div>
    </div>
    <div class="form-grid">
      <div class="form-field">
        <label>记忆模式 (memory_mode)</label>
        <select id="cfg-mem">
          ${['notify', 'confirm', 'silent'].map(m => `<option value="${m}"${cfg.memory_mode === m ? ' selected' : ''}>${m}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label>自动接力上限 (max_auto_turns)</label>
        <input id="cfg-turns" type="number" min="0" value="${cfg.max_auto_turns}" />
      </div>
      <div class="form-field">
        <label>做梦周期小时 (dream_interval_hours)</label>
        <input id="cfg-dream" type="number" min="0" value="${cfg.dream_interval_hours}" />
      </div>
      <div class="form-field">
        <label>群聊智能路由 (router.enabled)</label>
        <select id="cfg-r-on">
          <option value="false"${!r.enabled ? ' selected' : ''}>off (默认群发)</option>
          <option value="true"${r.enabled ? ' selected' : ''}>on (智能选人)</option>
        </select>
      </div>
      <div class="form-field">
        <label>Router Adapter</label>
        <select id="cfg-r-adapter">
          ${['', 'codex', 'pi', 'agy', 'acp', 'scripted'].map(a => `<option value="${a}"${(r.adapter || '') === a ? ' selected' : ''}>${a || 'none'}</option>`).join('')}
        </select>
      </div>
      <div class="form-field"><label>Router Command (ACP)</label><input id="cfg-r-cmd" value="${escapeHtml(r.command || '')}" placeholder="agy" /></div>
      <div class="form-field"><label>Router Model</label><input id="cfg-r-model" value="${escapeHtml(r.model || '')}" /></div>
      <div class="form-field"><label>Router Effort</label><input id="cfg-r-effort" value="${escapeHtml(r.effort || '')}" placeholder="low" /></div>
      <div class="form-field full"><label>Router Timeout (ms)</label><input id="cfg-r-timeout" type="number" min="1" value="${r.timeout_ms ?? ws.defaultRouteTimeout}" /></div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="secondary-btn" id="cfg-cancel">取消</button>
      <button class="primary-btn" id="cfg-save">保存配置</button>
    </div>`, body => {
    body.querySelector('#cfg-cancel').onclick = hideModal
    body.querySelector('#cfg-save').onclick = async () => {
      try {
        const adapter = body.querySelector('#cfg-r-adapter').value
        const enabled = body.querySelector('#cfg-r-on').value === 'true'
        const rawTimeout = body.querySelector('#cfg-r-timeout').value.trim()
        const timeoutVal = rawTimeout ? Number(rawTimeout) : undefined
        const payload = {
          memory_mode: body.querySelector('#cfg-mem').value,
          max_auto_turns: Number(body.querySelector('#cfg-turns').value),
          dream_interval_hours: Number(body.querySelector('#cfg-dream').value),
        }
        if (enabled || adapter || cfg.router || (timeoutVal !== undefined && timeoutVal !== ws.defaultRouteTimeout)) {
          payload.router = {
            enabled,
            adapter,
            command: body.querySelector('#cfg-r-cmd').value,
            model: body.querySelector('#cfg-r-model').value,
            effort: body.querySelector('#cfg-r-effort').value,
            timeout_ms: timeoutVal,
          }
        }
        await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) })
        hideModal()
        await refreshWorkspace()
        showToast('全局配置已保存', 'info')
      } catch (err) { showToast(err.message) }
    }
  })
}

function openQuickSwitchModal() {
  const spaces = state.workspace?.spaces ?? []
  showModal('快速切换空间 (⌘K)', `
    <input id="qs-input" class="text-input full-width" placeholder="按名称、路径或 Project 过滤…" />
    <div id="qs-list" class="quick-list"></div>`, body => {
    const input = body.querySelector('#qs-input')
    const list = body.querySelector('#qs-list')
    let idx = 0
    let filtered = spaces
    function render() {
      const q = input.value.trim().toLowerCase()
      filtered = spaces.filter(s =>
        !q || s.name.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q) || (s.project || '').toLowerCase().includes(q))
      idx = Math.min(idx, Math.max(0, filtered.length - 1))
      list.innerHTML = filtered.map((s, i) => `
        <div class="quick-item${i === idx ? ' active' : ''}" data-qs-id="${escapeHtml(s.id)}">
          <div>
            <div style="font-weight:600">${escapeHtml(s.isLounge ? '🍵 茶室 Lounge' : s.name)}</div>
            <div class="muted-text">${escapeHtml(s.cwd)}</div>
          </div>
          <span class="muted-text">${escapeHtml(s.project || '')}</span>
        </div>`).join('') || '<div class="muted-text">无匹配空间</div>'
    }
    render()
    input.focus()
    input.oninput = () => { idx = 0; render() }
    input.onkeydown = async e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(filtered.length - 1, idx + 1); render() }
      else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(0, idx - 1); render() }
      else if (e.key === 'Enter' && filtered[idx]) { e.preventDefault(); hideModal(); await selectSpace(filtered[idx].id) }
    }
    list.onclick = async e => {
      const id = e.target.closest('[data-qs-id]')?.dataset.qsId
      if (!id) return
      hideModal()
      await selectSpace(id)
    }
  })
}

function openNewProjectFileModal() {
  const sp = currentSpace()
  if (!sp?.project) return
  showModal(`新建 Project 文件 · ${sp.project}`, `
    <div class="form-grid">
      <div class="form-field">
        <label>目录</label>
        <select id="pf-sub"><option value="memory">memory/</option><option value="decisions">decisions/</option></select>
      </div>
      <div class="form-field"><label>文件名</label><input id="pf-name" placeholder="如 facts.md 或 001-arch.md" /></div>
      <div class="form-field full"><label>初始内容</label><textarea id="pf-body" placeholder="# 标题"></textarea></div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="primary-btn" id="pf-save">创建</button>
    </div>`, body => {
    body.querySelector('#pf-save').onclick = async () => {
      try {
        const res = await api(`/api/projects/${encodeURIComponent(sp.project)}/files`, {
          method: 'POST',
          body: JSON.stringify({
            subdir: body.querySelector('#pf-sub').value,
            name: body.querySelector('#pf-name').value.trim(),
            content: body.querySelector('#pf-body').value,
          }),
        })
        hideModal()
        await loadMemoryFiles({ selectRel: res.relPath })
      } catch (err) { showToast(err.message) }
    }
  })
}

// ── Actions & Event Wiring ─────────────────────────────────────────────────────

async function openLounge() {
  const res = await api('/api/spaces/lounge', { method: 'POST' })
  state.workspace = res.state
  await selectSpace(res.spaceId)
  if (res.warning) showToast(res.warning, 'error')
}

async function openDirectory() {
  const dir = await desktop?.openDirectory?.()
  if (!dir) return
  const res = await api('/api/spaces/open', { method: 'POST', body: JSON.stringify({ cwd: dir }) })
  state.workspace = res.state
  await selectSpace(res.spaceId)
}

async function submitOnboarding() {
  try {
    let extra_args
    const rawExtra = $('ob-extra').value.trim()
    if (rawExtra) extra_args = JSON.parse(rawExtra)
    await api('/api/init', {
      method: 'POST',
      body: JSON.stringify({
        name: $('ob-name').value.trim() || 'muse',
        harness: {
          adapter: $('ob-adapter').value,
          command: $('ob-command').value.trim(),
          model: $('ob-model').value.trim(),
          effort: $('ob-effort').value,
          permission: $('ob-permission').value,
          extra_args,
        },
      }),
    })
    await refreshWorkspace()
    showToast('默认 Bot 初始化完成', 'info', 2500)
  } catch (err) {
    showToast(err.message)
  }
}

function wireEvents() {
  $('ob-submit').onclick = () => void submitOnboarding()
  $('ob-redetect').onclick = async () => {
    await refreshWorkspace()
    showToast('已重新检测本机 CLI 环境', 'info', 2000)
  }
  $('btn-lounge').onclick = openLounge
  $('cta-lounge').onclick = openLounge
  $('btn-open-dir').onclick = openDirectory
  $('cta-open-dir').onclick = openDirectory
  $('btn-quick-switch').onclick = openQuickSwitchModal

  $('space-tree').addEventListener('click', async e => {
    const groupKey = e.target.closest('[data-toggle-group]')?.dataset.toggleGroup
    if (groupKey) {
      if (state.collapsedGroups.has(groupKey)) state.collapsedGroups.delete(groupKey)
      else state.collapsedGroups.add(groupKey)
      return renderSidebar()
    }
    const rmId = e.target.closest('[data-rm-space]')?.dataset.rmSpace
    if (rmId) {
      e.stopPropagation()
      await api(`/api/spaces/${encodeURIComponent(rmId)}`, { method: 'DELETE' })
      await refreshWorkspace()
      return
    }
    const sid = e.target.closest('[data-space-id]')?.dataset.spaceId
    if (sid) await selectSpace(sid)
  })

  for (const btn of document.querySelectorAll('.footer-nav-btn')) {
    btn.onclick = () => {
      if (btn.dataset.modal === 'bots') openBotsModal()
      else if (btn.dataset.modal === 'projects') openProjectsModal()
      else if (btn.dataset.modal === 'settings') void openSettingsModal()
    }
  }

  $('btn-space-path').onclick = e => {
    const p = e.currentTarget.dataset.path
    if (!p) return
    if (e.altKey) return void desktop?.revealPath?.(p)
    navigator.clipboard?.writeText(p).catch(() => {})
    showToast('已复制目录路径（按住 Option 点击可在 Finder 中打开）', 'info', 2200)
  }
  $('btn-space-path').oncontextmenu = e => {
    e.preventDefault()
    const p = e.currentTarget.dataset.path
    if (p) void desktop?.revealPath?.(p)
  }

  $('select-project').onchange = async e => {
    const sp = currentSpace()
    if (!sp) return
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/project`, {
      method: 'PUT',
      body: JSON.stringify({ project: e.target.value || null }),
    })
    await refreshWorkspace()
  }

  $('roster-bar').addEventListener('click', async e => {
    const sp = currentSpace()
    if (!sp) return
    if (e.target.closest('#btn-add-roster')) return openAddRosterModal()
    const editBot = e.target.closest('[data-edit-bot]')?.dataset.editBot
    if (editBot) return openHarnessModal(editBot)
    const rmBot = e.target.closest('[data-remove-roster]')?.dataset.removeRoster
    if (rmBot) {
      await api(`/api/spaces/${encodeURIComponent(sp.id)}/roster`, {
        method: 'PUT',
        body: JSON.stringify({ bots: sp.roster.filter(id => id !== rmBot) }),
      })
      await refreshWorkspace()
    }
  })

  $('btn-router-toggle').onclick = async () => {
    const r = state.workspace?.config.router
    if (!r?.adapter) {
      showToast('请先在「设置」中配置 Router Adapter 后再开启智能路由')
      return void openSettingsModal()
    }
    try {
      await api('/api/config', { method: 'PUT', body: JSON.stringify({ router: { enabled: !r.enabled } }) })
      await refreshWorkspace()
    } catch (err) { showToast(err.message) }
  }

  let searchTimer
  $('search-input').oninput = e => {
    state.searchQuery = e.target.value
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      void loadMessages().then(() => {
        renderLiveArea()
        renderSidebar()
      })
    }, 200)
  }

  $('btn-load-more').onclick = () => {
    const first = state.messages[0]?.seq
    if (first && first > 1) void loadMessages({ before: first })
  }

  $('btn-new-topic').onclick = async () => {
    const sp = currentSpace()
    if (!sp) return
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/reset`, { method: 'POST', body: JSON.stringify({ fresh: true }) })
    showToast('已开启新话题 (/new)，历史保留完整', 'info', 2500)
  }

  $('btn-reset').onclick = async () => {
    const sp = currentSpace()
    if (!sp) return
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/reset`, { method: 'POST', body: JSON.stringify({ fresh: false }) })
    showToast('已重置会话 (/reset)，下次将携带近期交接窗口', 'info', 2500)
  }

  $('btn-compact').onclick = async () => {
    const sp = currentSpace()
    if (!sp) return
    try {
      const res = await api(`/api/spaces/${encodeURIComponent(sp.id)}/compact`, { method: 'POST', body: JSON.stringify({}) })
      showToast(`压缩结果：${res.summary}`, 'info', 3000)
    } catch (err) { showToast(err.message) }
  }

  $('btn-dream').onclick = async () => {
    try {
      await api('/api/dream', { method: 'POST', body: JSON.stringify({ force: true }) })
      showToast('已触发 Bot 做梦整理记忆', 'info', 2500)
    } catch (err) { showToast(err.message) }
  }

  $('btn-toggle-drawer').onclick = () => state.drawerOpen ? closeDrawer() : openDrawer()
  $('btn-close-drawer').onclick = closeDrawer
  for (const tab of document.querySelectorAll('.drawer-tab')) {
    tab.onclick = () => openDrawer(tab.dataset.tab)
  }

  $('memory-file-select').onchange = e => {
    const rel = e.target.value
    const cached = state.memoryFiles.find(f => f.relPath === rel)
    if (cached) {
      state.activeMemoryRel = cached.relPath
      state.memoryMtimeMs = cached.mtimeMs
      state.memoryDirty = false
      $('memory-conflict').classList.add('hidden')
      $('memory-editor').value = cached.content
      $('memory-editor').readOnly = !!cached.readonly
      $('btn-memory-save').disabled = !!cached.readonly
      $('memory-meta').textContent = `${cached.relPath} · ${cached.size} B${cached.readonly ? ' · 只读' : ''}`
      $('memory-save-state').textContent = ''
    }
    void loadMemoryFiles({ selectRel: rel, preserveIfDirty: true })
  }
  $('memory-editor').oninput = () => {
    state.memoryDirty = true
    $('memory-save-state').textContent = '未保存…'
  }
  $('memory-editor').onkeydown = e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      void saveMemory()
    }
  }
  $('btn-memory-save').onclick = () => void saveMemory()
  $('btn-memory-reload').onclick = () => void loadMemoryFiles({ preserveIfDirty: false })
  $('btn-memory-force').onclick = () => void saveMemory({ force: true })
  $('btn-new-proj-file').onclick = openNewProjectFileModal
  $('btn-run-explain').onclick = () => void runExplain()

  // Message list & live area delegation (copy code, open links, lightbox, stop bot, open memory diff)
  const chatStage = $('chat-scroll')
  chatStage.addEventListener('click', async e => {
    const copyBtn = e.target.closest('.code-copy-btn')
    if (copyBtn) {
      navigator.clipboard?.writeText(copyBtn.dataset.copy || '').catch(() => {})
      copyBtn.textContent = '已复制'
      setTimeout(() => { copyBtn.textContent = '复制' }, 1200)
      return
    }
    const link = e.target.closest('[data-open-target]')
    if (link) {
      e.preventDefault()
      void desktop?.openTarget?.(link.dataset.openTarget)
      return
    }
    const img = e.target.closest('[data-lightbox]')
    if (img) {
      $('lightbox-img').src = img.dataset.lightbox
      $('lightbox-caption').textContent = img.dataset.caption || ''
      $('lightbox').classList.remove('hidden')
      return
    }
    const stopBot = e.target.closest('[data-stop-bot]')
    if (stopBot && state.selectedSpaceId) {
      await api(`/api/spaces/${encodeURIComponent(state.selectedSpaceId)}/stop`, {
        method: 'POST', body: JSON.stringify({ botId: stopBot.dataset.stopBot || undefined }),
      })
      return
    }
    const memRel = e.target.closest('[data-open-memory]')?.dataset.openMemory
    if (memRel) {
      openDrawer('memory', { selectRel: memRel })
      return
    }
    const diffId = e.target.closest('[data-dismiss-diff]')?.dataset.dismissDiff
    if (diffId && state.selectedSpaceId) {
      const next = (state.memoryDiffs.get(state.selectedSpaceId) ?? []).filter(x => x.id !== diffId)
      state.memoryDiffs.set(state.selectedSpaceId, next)
      renderLiveArea()
      return
    }
    const errId = e.target.closest('[data-dismiss-error]')?.dataset.dismissError
    if (errId && state.selectedSpaceId) {
      const next = (state.errorsBySpace.get(state.selectedSpaceId) ?? []).filter(x => x.id !== errId)
      state.errorsBySpace.set(state.selectedSpaceId, next)
      renderLiveArea()
    }
  })

  $('lightbox').onclick = () => $('lightbox').classList.add('hidden')
  $('modal-close').onclick = hideModal
  $('modal-backdrop').onclick = e => { if (e.target === $('modal-backdrop')) hideModal() }

  // Composer input, IME-safe Enter, @ mention navigation, paste & drag-drop
  const input = $('composer-input')
  input.oninput = () => {
    autoResizeTextarea()
    updateMentionPopup()
  }
  input.onclick = () => updateMentionPopup()
  input.onkeyup = e => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateMentionPopup()
  }
  input.onkeydown = e => {
    if (e.isComposing || e.keyCode === 229) return
    if (state.mentionState) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        state.mentionState.index = (state.mentionState.index + 1) % state.mentionState.items.length
        return renderMentionPopup()
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        state.mentionState.index = (state.mentionState.index - 1 + state.mentionState.items.length) % state.mentionState.items.length
        return renderMentionPopup()
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        return applyMention(state.mentionState.index)
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        return hideMentionPopup()
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void sendDraft({ interrupt: false })
    }
  }
  input.addEventListener('paste', e => {
    const files = [...(e.clipboardData?.files ?? [])]
    if (files.length) {
      e.preventDefault()
      void addLocalFiles(files)
    }
  })

  $('mention-popup').onclick = e => {
    const item = e.target.closest('[data-mention-idx]')
    if (item) applyMention(Number(item.dataset.mentionIdx))
  }
  $('pending-attachments').onclick = e => {
    const idx = e.target.closest('[data-rm-attach]')?.dataset.rmAttach
    if (idx !== undefined) {
      state.pendingAttachments.splice(Number(idx), 1)
      renderPendingAttachments()
    }
  }
  $('btn-attach').onclick = async () => {
    const paths = await desktop?.pickAttachments?.()
    if (!paths?.length) return
    for (const p of paths) state.pendingAttachments.push({ path: p, name: p.split(/[\\/]/).pop() || p })
    renderPendingAttachments()
  }
  $('btn-send').onclick = () => void sendDraft({ interrupt: false })
  $('btn-interrupt').onclick = () => void sendDraft({ interrupt: true })
  $('btn-stop').onclick = async () => {
    if (!state.selectedSpaceId) return
    await api(`/api/spaces/${encodeURIComponent(state.selectedSpaceId)}/stop`, { method: 'POST', body: JSON.stringify({}) })
  }

  // Drag-and-drop local files onto chat stage
  const stage = $('drop-zone')
  let dragDepth = 0
  stage.addEventListener('dragenter', e => {
    e.preventDefault()
    if (state.selectedSpaceId) {
      dragDepth++
      $('drop-overlay').classList.remove('hidden')
    }
  })
  stage.addEventListener('dragover', e => e.preventDefault())
  stage.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (!dragDepth) $('drop-overlay').classList.add('hidden')
  })
  stage.addEventListener('drop', e => {
    e.preventDefault()
    dragDepth = 0
    $('drop-overlay').classList.add('hidden')
    const files = [...(e.dataTransfer?.files ?? [])]
    if (files.length) void addLocalFiles(files)
  })

  // Global keyboard shortcuts & IPC menu triggers (disabled while onboarding gate is active)
  window.addEventListener('keydown', e => {
    if (!state.workspace?.initialized) return
    if (e.key === 'Escape') {
      if (!$('lightbox').classList.contains('hidden')) $('lightbox').classList.add('hidden')
      else if (!$('modal-backdrop').classList.contains('hidden')) hideModal()
    }
  })
  desktop?.onShortcut?.('shortcut:open-dir', () => { if (state.workspace?.initialized) void openDirectory() })
  desktop?.onShortcut?.('shortcut:quick-switch', () => { if (state.workspace?.initialized) openQuickSwitchModal() })
  desktop?.onShortcut?.('shortcut:toggle-drawer', () => {
    if (!state.workspace?.initialized) return
    state.drawerOpen ? closeDrawer() : openDrawer()
  })
  desktop?.onShortcut?.('yaji:focus-space', sid => { if (state.workspace?.initialized && sid) void selectSpace(sid) })
}

async function boot() {
  state.conn = await desktop.getConnection()
  wireEvents()
  await refreshWorkspace()
  void startEventStream()
}

void boot()
