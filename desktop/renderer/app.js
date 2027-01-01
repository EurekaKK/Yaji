import { escapeHtml, renderMarkdownHtml } from './markdown.js'

const desktop = window.yajiDesktop
const $ = id => document.getElementById(id)

const MIN_SIDEBAR_PX = 200
const MAX_SIDEBAR_PX = 360
const DEFAULT_SIDEBAR_PX = 240
const THEME_KEY = 'yaji.theme'
const SIDEBAR_WIDTH_KEY = 'yaji.sidebarWidth'
const SIDEBAR_COLLAPSED_KEY = 'yaji.sidebarCollapsed'

const state = {
  conn: null,
  workspace: null,
  selectedSpaceId: null,
  messages: [],
  hasMore: false,
  searchQuery: '',
  pendingAttachments: [],
  draftsBySpace: new Map(), // spaceId -> { text: string, attachments: Array<{ path, name }> }
  editingSeq: null,
  ctxSelectionText: '',
  liveBySpace: new Map(), // spaceId -> { routing: boolean, bots: Map<botId, { phase, activity, preview, queued }> }
  memoryDiffs: new Map(),
  errorsBySpace: new Map(),
  unreadSpaces: new Set(),
  botFoldOverrides: new Map(), // seq -> boolean (true = collapsed, false = expanded)
  drawerOpen: false,
  drawerTab: 'memory',
  memoryFiles: [],
  activeMemoryRel: null,
  memoryDirty: false,
  memoryMtimeMs: 0,
  mentionState: null,
  collapsedGroups: new Set(),
  rosterExpanded: false,
  themePref: loadStoredTheme(),
  sidebarWidth: loadStoredSidebarWidth(),
  sidebarCollapsed: loadStoredSidebarCollapsed(),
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
  cliCatalog: [],
  cliCatalogLoaded: false,
  cliCatalogLoading: false,
  cliListeners: new Set(),
  customAcpCache: new Map(), // key: "cmd\0args" -> CliCapabilities
  modalCleanups: [],
  onboardingCliForm: null,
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

// ── Local Agent CLI Catalog (live options discovered from installed CLIs) ──────

const EFFORT_LABELS = {
  off: '关闭 (Off)',
  none: '关闭 (None)',
  minimal: '极低 (Minimal)',
  low: '低 (Low)',
  medium: '中 (Medium)',
  high: '高 (High)',
  xhigh: '极高 (XHigh)',
  max: '最高 (Max)',
}

function effortDisplayLabel(value, cli) {
  if (!value) return '跟随 CLI 默认'
  const found = cli?.efforts?.find(e => e.value === value)
  return found?.label || EFFORT_LABELS[value] || value
}

function baseCliName(command = '') {
  return String(command).replaceAll('\\', '/').split('/').pop().replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

function identifyCliPreset(harness = {}) {
  if (harness.adapter === 'codex') return 'codex'
  if (harness.adapter === 'pi') return 'pi'
  if (harness.adapter === 'agy') return 'agy'
  if (harness.adapter === 'scripted') return 'scripted'
  if (harness.adapter === 'acp') {
    return baseCliName(harness.command) === 'agy' ? 'agy' : 'acp'
  }
  return ''
}

function cliFriendlyName(harness = {}) {
  const preset = identifyCliPreset(harness)
  const hit = state.cliCatalog.find(c => c.id === preset)
  if (hit) return hit.name
  if (preset === 'agy') return 'Antigravity'
  if (preset === 'codex') return 'Codex'
  if (preset === 'pi') return 'Pi'
  if (preset === 'acp') return harness.command ? `ACP (${harness.command})` : '自定义 ACP'
  if (preset === 'scripted') return 'scripted（测试）'
  return harness.adapter || '未配置'
}

function modelFriendlyName(harness = {}, modelId = '') {
  if (!modelId) return ''
  const preset = identifyCliPreset(harness)
  const hit = state.cliCatalog.find(c => c.id === preset)
  const found = hit?.models?.find(m => m.value === modelId)
  return found?.label || modelId
}

function stripManagedArgs(preset, extraArgs) {
  if (!Array.isArray(extraArgs) || !extraArgs.length) return []
  if (preset !== 'agy') return [...extraArgs]
  const out = []
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i]
    if (i === 0 && arg === 'acp') continue
    if (arg === '--stdio' || arg === '--dangerously-skip-permissions') continue
    out.push(arg)
  }
  return out
}

function parseExtraArgsText(raw) {
  const s = (raw || '').trim()
  if (!s) return []
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s)
      if (Array.isArray(arr)) return arr.map(String).filter(Boolean)
    } catch {}
  }
  const out = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) quote = ''
      else if (ch === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i]
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = '' }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

function formatExtraArgsText(args) {
  if (!Array.isArray(args) || !args.length) return ''
  return args.map(a => /\s/.test(a) ? JSON.stringify(a) : a).join(' ')
}

function notifyCliListeners() {
  for (const fn of state.cliListeners) {
    try { fn() } catch {}
  }
}

let cliFetchPromise = null
async function ensureCliCatalog({ refresh = false } = {}) {
  if (!refresh && state.cliCatalogLoaded && state.cliCatalog.length) return state.cliCatalog
  if (!refresh && cliFetchPromise) return cliFetchPromise

  // Fast pass so installed CLI names render immediately before full probe returns
  if (!state.cliCatalog.length && !refresh) {
    try {
      const fast = await api('/api/clis?fast=1')
      if (Array.isArray(fast.clis) && fast.clis.length) {
        state.cliCatalog = fast.clis
        if (!fast.loading) state.cliCatalogLoaded = true
        notifyCliListeners()
        if (!fast.loading) return state.cliCatalog
      }
    } catch {}
  }

  state.cliCatalogLoading = true
  notifyCliListeners()
  cliFetchPromise = api(refresh ? '/api/clis?refresh=1' : '/api/clis')
    .then(data => {
      if (Array.isArray(data.clis)) {
        state.cliCatalog = data.clis
        state.cliCatalogLoaded = true
      }
      return state.cliCatalog
    })
    .catch(() => state.cliCatalog)
    .finally(() => {
      state.cliCatalogLoading = false
      cliFetchPromise = null
      notifyCliListeners()
    })
  return cliFetchPromise
}

function defaultInstalledCliId() {
  const installed = state.cliCatalog.find(c => c.installed)
  return installed?.id || state.cliCatalog[0]?.id || 'agy'
}

// ── Client Display Preferences (theme & sidebar width — non-domain UI comfort) ─

function loadStoredTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY)
    if (v === 'light' || v === 'dark' || v === 'system') return v
  } catch {}
  return 'system'
}

function loadStoredSidebarWidth() {
  try {
    const v = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY))
    if (Number.isFinite(v) && v >= MIN_SIDEBAR_PX && v <= MAX_SIDEBAR_PX) return Math.round(v)
  } catch {}
  return DEFAULT_SIDEBAR_PX
}

function loadStoredSidebarCollapsed() {
  try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1' } catch { return false }
}

const systemDarkMedia = window.matchMedia('(prefers-color-scheme: dark)')

function resolveTheme(pref = state.themePref) {
  if (pref === 'light' || pref === 'dark') return pref
  return systemDarkMedia.matches ? 'dark' : 'light'
}

function applyTheme(pref = state.themePref, { persist = false } = {}) {
  state.themePref = pref
  const effective = resolveTheme(pref)
  document.documentElement.dataset.theme = effective
  if (persist) {
    try { localStorage.setItem(THEME_KEY, pref) } catch {}
  }
  void desktop?.setThemeSource?.(pref)
}

function applySidebarLayout() {
  const sidebar = $('sidebar')
  if (state.sidebarCollapsed) {
    sidebar.classList.add('collapsed')
    document.body.classList.add('sidebar-collapsed')
  } else {
    sidebar.classList.remove('collapsed')
    document.body.classList.remove('sidebar-collapsed')
    const maxAllowed = Math.min(MAX_SIDEBAR_PX, Math.max(MIN_SIDEBAR_PX, window.innerWidth - 420))
    const width = Math.round(Math.min(maxAllowed, Math.max(MIN_SIDEBAR_PX, state.sidebarWidth)))
    sidebar.style.width = `${width}px`
  }
  requestAnimationFrame(renderRoster)
}

function setSidebarCollapsed(collapsed) {
  state.sidebarCollapsed = collapsed
  try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0') } catch {}
  applySidebarLayout()
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function botTone(botId) {
  if (botId === 'coder') return '0'
  if (botId === 'reviewer') return '1'
  if (botId === 'muse') return '2'
  let hash = 0
  for (const ch of String(botId || '')) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0
  return String(Math.abs(hash) % 6)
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

function showToast(text, kind = 'error', ms = 3200) {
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
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch { return '' }
}

function shortHomePath(cwd) {
  if (!cwd) return ''
  const home = state.conn?.home
  if (!home) return cwd
  const normHome = home.replaceAll('\\', '/').replace(/\/\.yaji(?:-dev)?$/, '')
  const normCwd = cwd.replaceAll('\\', '/')
  if (normHome && (normCwd === normHome || normCwd.startsWith(normHome + '/'))) {
    return '~' + normCwd.slice(normHome.length)
  }
  return cwd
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

function isBotToBotOnly(m) {
  return m.from !== 'human' && m.from !== 'system' && Array.isArray(m.to) && m.to.length > 0 && !m.to.includes('human')
}

function isBotMessageCollapsed(m) {
  if (state.botFoldOverrides.has(m.seq)) return state.botFoldOverrides.get(m.seq)
  if (state.searchQuery.trim()) return false
  return isBotToBotOnly(m)
}

function plainSnippet(text, maxLen = 96, attachments = []) {
  const clean = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean && attachments?.length) return `[附件 × ${attachments.length}]`
  return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean
}

function isAtBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 64
}

function scrollToBottom() {
  const el = $('chat-scroll')
  el.scrollTop = el.scrollHeight
}

function closePopovers() {
  $('more-menu').classList.add('hidden')
  $('space-ctx-menu').classList.add('hidden')
  $('msg-ctx-menu').classList.add('hidden')
}

// ── State Refresh & SSE ────────────────────────────────────────────────────────

function renderOnboarding(ws) {
  const initialized = !!ws?.initialized
  $('onboarding-screen').classList.toggle('hidden', initialized)
  $('app').classList.toggle('hidden', !initialized)
  if (initialized) {
    if (state.onboardingCliForm) {
      state.onboardingCliForm.cleanup()
      state.onboardingCliForm = null
    }
    return
  }
  const clis = ws.detectedClis ?? { agy: false, codex: false, pi: false }
  const labelMap = { agy: 'Antigravity', codex: 'Codex', pi: 'Pi' }
  $('ob-cli-chips').innerHTML = Object.entries(clis).map(([k, ok]) =>
    `<span class="cli-chip ${ok ? 'ok' : 'missing'}">${escapeHtml(labelMap[k] || k)}: ${ok ? '已检测' : '未安装'}</span>`,
  ).join('')
  $('ob-home-hint').textContent = `数据目录：${ws.home}`
  if (!state.onboardingCliForm) {
    const defCli = clis.agy ? 'agy' : clis.codex ? 'codex' : clis.pi ? 'pi' : defaultInstalledCliId()
    state.onboardingCliForm = mountCliConfigForm($('ob-cli-form'), {
      initialHarness: {
        adapter: defCli === 'agy' ? 'acp' : defCli,
        command: defCli === 'agy' ? 'agy' : undefined,
        model: '',
        effort: '',
        permission: 'full',
      },
      mode: 'bot',
      autoSelectInstalled: true,
      registerModalCleanup: false,
    })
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
    state.draftsBySpace.delete(state.selectedSpaceId)
    state.selectedSpaceId = null
    state.messages = []
    state.editingSeq = null
    restoreDraft(null)
  }
  if (!state.selectedSpaceId && ws.spaces.length) {
    await selectSpace(ws.spaces[0].id)
    return
  }
  renderSidebar()
  renderTopbar()
  if (state.selectedSpaceId) {
    if (state.editingSeq === null) renderMessages()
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

function saveCurrentDraft(spaceId = state.selectedSpaceId) {
  if (!spaceId) return
  const input = $('composer-input')
  const text = input ? input.value : ''
  const attachments = state.pendingAttachments.map(a => ({ ...a }))
  if (!text && !attachments.length) state.draftsBySpace.delete(spaceId)
  else state.draftsBySpace.set(spaceId, { text, attachments })
}

function restoreDraft(spaceId) {
  const saved = spaceId ? state.draftsBySpace.get(spaceId) : null
  const input = $('composer-input')
  if (input) input.value = saved?.text ?? ''
  state.pendingAttachments = saved?.attachments ? saved.attachments.map(a => ({ ...a })) : []
  autoResizeTextarea()
  renderPendingAttachments()
  hideMentionPopup()
}

async function selectSpace(spaceId) {
  if (state.selectedSpaceId && state.selectedSpaceId !== spaceId) {
    saveCurrentDraft(state.selectedSpaceId)
  }
  state.selectedSpaceId = spaceId
  state.unreadSpaces.delete(spaceId)
  state.searchQuery = ''
  state.rosterExpanded = false
  state.botFoldOverrides.clear()
  state.editingSeq = null
  $('search-input').value = ''
  state.memoryDirty = false
  state.activeMemoryRel = null
  $('memory-conflict').classList.add('hidden')
  closePopovers()
  restoreDraft(spaceId)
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

function syncBusyTransition(spaceId, wasBusy) {
  if (spaceId !== state.selectedSpaceId) return
  if (wasBusy === isSpaceBusy(spaceId)) return
  if (state.editingSeq !== null) return
  renderMessages()
}

function handleEvent(ev) {
  const scroller = $('chat-scroll')
  switch (ev.type) {
    case 'sync':
      scheduleWorkspaceRefresh({ reloadMemory: true })
      break
    case 'messages_changed': {
      if (ev.spaceId === state.selectedSpaceId && state.editingSeq === null) {
        const stick = isAtBottom(scroller)
        const prevTop = scroller.scrollTop
        void loadMessages().then(() => {
          if (!stick) scroller.scrollTop = prevTop
        })
      }
      scheduleWorkspaceRefresh({ reloadMemory: false })
      break
    }
    case 'message_updated': {
      const sid = ev.spaceId
      if (sid === state.selectedSpaceId) {
        const idx = state.messages.findIndex(m => m.seq === ev.message.seq)
        if (idx >= 0) {
          state.messages[idx] = ev.message
          if (state.editingSeq === ev.message.seq && ev.message.deleted) state.editingSeq = null
          if (state.editingSeq !== ev.message.seq) refreshMessageNode(ev.message.seq)
        } else if (!state.searchQuery.trim()) {
          void loadMessages()
        }
      }
      scheduleWorkspaceRefresh({ reloadMemory: false })
      break
    }
    case 'routing': {
      const wasBusy = isSpaceBusy(ev.spaceId)
      const live = getLive(ev.spaceId)
      live.routing = !!ev.active
      renderSidebar()
      if (ev.spaceId === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        syncBusyTransition(ev.spaceId, wasBusy)
        scheduleLiveRender({ stick })
        renderComposerState()
      }
      break
    }
    case 'turn': {
      const wasBusy = isSpaceBusy(ev.spaceId)
      const live = getLive(ev.spaceId)
      const prev = live.bots.get(ev.botId)
      live.bots.set(ev.botId, { phase: 'thinking', activity: '', preview: '', queued: prev?.queued ?? 0 })
      renderSidebar()
      if (ev.spaceId === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        syncBusyTransition(ev.spaceId, wasBusy)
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
      const wasBusy = isSpaceBusy(sid)
      const live = getLive(sid)
      if (ev.message.from !== 'human') live.bots.delete(ev.message.from)
      if (sid === state.selectedSpaceId) {
        const stick = isAtBottom(scroller)
        const nowBusy = isSpaceBusy(sid)
        if (!state.searchQuery.trim() && !state.messages.some(m => m.seq === ev.message.seq)) {
          const prevLastSeq = state.messages.at(-1)?.seq ?? 0
          state.messages.push(ev.message)
          if (ev.message.seq > prevLastSeq && wasBusy === nowBusy) {
            appendMessageNode(ev.message)
            if (prevLastSeq > 0) refreshMessageNode(prevLastSeq)
          } else {
            state.messages.sort((a, b) => a.seq - b.seq)
            if (state.editingSeq === null) renderMessages()
          }
        } else if (wasBusy !== nowBusy && state.editingSeq === null) {
          renderMessages()
        }
        renderLiveArea()
        renderComposerState()
        if (stick) scrollToBottom()
      } else {
        state.unreadSpaces.add(sid)
        renderSidebar()
      }
      if (ev.message.from !== 'human' && !isBotToBotOnly(ev.message)) {
        const sp = state.workspace?.spaces.find(s => s.id === sid)
        void desktop?.notify({
          title: `${botName(ev.message.from, ev.message.from_name)} · ${sp?.isLounge ? '茶室' : (sp?.name || '雅集')}`,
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
        const wasBusy = isSpaceBusy(ev.spaceId)
        getLive(ev.spaceId).bots.delete(ev.botId)
        renderSidebar()
        if (ev.spaceId === state.selectedSpaceId) {
          if (ev.type === 'interrupted') showToast(`${botName(ev.botId)} 已停止`, 'info', 2200)
          syncBusyTransition(ev.spaceId, wasBusy)
          renderLiveArea()
          renderComposerState()
        }
      }
      break
    }
    case 'turn_error': {
      const sid = ev.spaceId || state.selectedSpaceId
      if (sid) {
        const wasBusy = isSpaceBusy(sid)
        getLive(sid).bots.delete(ev.botId)
        const list = state.errorsBySpace.get(sid) ?? []
        list.push({ id: `${Date.now()}-${Math.random()}`, botId: ev.botId, text: ev.error })
        state.errorsBySpace.set(sid, list.slice(-5))
        renderSidebar()
        if (sid === state.selectedSpaceId) {
          const stick = isAtBottom(scroller)
          syncBusyTransition(sid, wasBusy)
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
        showToast(`记忆整理完成 · ${botName(ev.botId)}：${ev.summary || 'done'}`, 'info', 4000)
      } else if (ev.type === 'dream_error') {
        showToast(`记忆整理失败：${ev.error}`)
      }
      scheduleWorkspaceRefresh({ reloadMemory: true })
      scheduleLiveRender({ stick: isAtBottom(scroller) })
      break
    }
  }
}

// ── Rendering: Sidebar ─────────────────────────────────────────────────────────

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
    sections.push({ key: `proj:${proj}`, label: `项目 · ${proj}`, spaces })
  }
  if (ungrouped.length) sections.push({ key: 'ungrouped', label: '独立目录', spaces: ungrouped })

  const tree = $('space-tree')
  if (!sections.length) {
    tree.innerHTML = '<div class="muted-text" style="padding:14px 8px;">暂无目录空间，点击上方「打开本地目录」添加。</div>'
    return
  }

  tree.innerHTML = sections.map(sec => {
    const collapsed = state.collapsedGroups.has(sec.key)
    const collapsedDots = []
    const itemsHtml = sec.spaces.map(s => {
      const busy = isSpaceBusy(s.id)
      const unread = state.unreadSpaces.has(s.id)
      const dot = busy ? '<span class="status-dot busy"></span>' : unread ? '<span class="status-dot unread"></span>' : ''
      if (collapsed && dot) collapsedDots.push(dot)
      return `
        <div class="space-item${s.id === state.selectedSpaceId ? ' active' : ''}" data-space-id="${escapeHtml(s.id)}" data-testid="space-item-${escapeHtml(s.name)}">
          <span class="space-item-name">${escapeHtml(s.name)}</span>
          ${dot}
        </div>`
    }).join('')
    const groupDotsHtml = collapsed && collapsedDots.length
      ? `<span class="group-dots" data-testid="group-dots-${escapeHtml(sec.key)}">${collapsedDots.join('')}</span>`
      : ''
    return `
      <div class="space-group${collapsed ? ' collapsed' : ''}" data-group-key="${escapeHtml(sec.key)}">
        <button class="space-group-title" data-toggle-group="${escapeHtml(sec.key)}" data-testid="group-${escapeHtml(sec.key)}">
          <svg class="group-chevron" viewBox="0 0 12 12"><path d="M3 4.5 6 8l3-3.5H3z"/></svg>
          <span>${escapeHtml(sec.label)}</span>
          ${groupDotsHtml}
        </button>
        <div class="space-group-items">${itemsHtml}</div>
      </div>`
  }).join('')
}

function openSpaceContextMenu(spaceId, x, y) {
  const ws = state.workspace
  const sp = ws?.spaces.find(s => s.id === spaceId)
  if (!sp || sp.isLounge) return
  const menu = $('space-ctx-menu')
  const projectRows = [
    ...ws.projects.map(p => `
      <button class="ctx-item" data-ctx-space="${escapeHtml(sp.id)}" data-ctx-proj="${escapeHtml(p.id)}">
        <span>${escapeHtml(p.id)}</span>
        <span class="ctx-check">${sp.project === p.id ? '✓' : ''}</span>
      </button>`),
    `<button class="ctx-item" data-ctx-space="${escapeHtml(sp.id)}" data-ctx-proj="">
      <span>无归属（独立目录）</span>
      <span class="ctx-check">${!sp.project ? '✓' : ''}</span>
    </button>`,
  ].join('')

  menu.innerHTML = `
    <div class="ctx-label">归属项目</div>
    ${projectRows}
    <div class="ctx-sep"></div>
    <button class="ctx-item" data-ctx-space="${escapeHtml(sp.id)}" data-ctx-act="copy"><span>复制目录路径</span></button>
    <button class="ctx-item" data-ctx-space="${escapeHtml(sp.id)}" data-ctx-act="reveal"><span>在文件管理器中打开</span></button>
    <div class="ctx-sep"></div>
    <button class="ctx-item" data-ctx-space="${escapeHtml(sp.id)}" data-ctx-act="hide" data-testid="ctx-hide-space"><span>从列表移除（保留数据）</span></button>
    <button class="ctx-item danger" data-ctx-space="${escapeHtml(sp.id)}" data-ctx-act="purge" data-testid="ctx-purge-space"><span>清空并删除雅集数据…</span></button>
  `
  menu.classList.remove('hidden')
  const mw = menu.offsetWidth || 200
  const mh = menu.offsetHeight || 220
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - mw - 8))}px`
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - mh - 8))}px`
}

function openMessageContextMenu(seq, x, y) {
  const sp = currentSpace()
  const m = state.messages.find(msg => msg.seq === seq)
  if (!sp || !m || m.deleted || m.from === 'system') return
  const sel = window.getSelection()?.toString() || ''
  state.ctxSelectionText = sel
  const busy = isSpaceBusy(sp.id)
  const menu = $('msg-ctx-menu')
  menu.innerHTML = `
    ${sel.trim() ? `<button class="ctx-item" data-msg-ctx-act="copy-sel" data-msg-ctx-seq="${m.seq}"><span>复制选中内容</span></button>` : ''}
    <button class="ctx-item" data-msg-ctx-act="copy-text" data-msg-ctx-seq="${m.seq}"><span>复制消息内容</span></button>
    <button class="ctx-item" data-msg-ctx-act="copy-seq" data-msg-ctx-seq="${m.seq}"><span>复制序号 #${m.seq}</span></button>
    <div class="ctx-sep"></div>
    ${busy
      ? `<button class="ctx-item danger" disabled title="请先停止当前回复后再删除消息"><span>删除消息</span><span class="muted-text">回复中</span></button>`
      : `<button class="ctx-item danger" data-msg-ctx-act="delete" data-msg-ctx-seq="${m.seq}" data-testid="ctx-del-msg"><span>删除消息</span></button>`}
  `
  menu.classList.remove('hidden')
  const mw = menu.offsetWidth || 192
  const mh = menu.offsetHeight || 140
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - mw - 8))}px`
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - mh - 8))}px`
}

// ── Rendering: Topbar & Width-Aware Single-Line Roster ─────────────────────────

function botPillHtml(botId, botMap, { measuring = false } = {}) {
  const b = botMap.get(botId)
  const label = b?.name || botName(botId)
  const model = b?.displayModel || b?.harness?.model || ''
  const tone = botTone(botId)
  const attrs = measuring
    ? `data-tone="${tone}"`
    : `data-tone="${tone}" data-open-bot="${escapeHtml(botId)}" data-bot-name="${escapeHtml(label)}" data-testid="roster-pill-${escapeHtml(botId)}"`
  return `
    <button class="bot-pill" ${attrs}>
      <span class="bot-pill-dot"></span>
      <span class="bot-pill-name">${escapeHtml(label)}</span>
      ${model ? `<span class="bot-pill-model">${escapeHtml(model)}</span>` : ''}
    </button>`
}

function renderRoster() {
  const sp = currentSpace()
  const ws = state.workspace
  const bar = $('roster-bar')
  if (!sp || !ws) { bar.innerHTML = ''; return }
  const botMap = new Map(ws.bots.map(b => [b.id, b]))
  const bots = sp.roster
  const addBtn = '<button class="bot-add-btn" id="btn-add-roster" data-testid="btn-add-roster">＋ Bot</button>'

  if (!bots.length) {
    bar.classList.remove('expanded')
    bar.innerHTML = addBtn
    return
  }

  if (state.rosterExpanded) {
    bar.classList.add('expanded')
    bar.innerHTML = bots.map(id => botPillHtml(id, botMap)).join('') + addBtn +
      '<button class="roster-overflow-btn" id="btn-roster-toggle" data-testid="btn-roster-toggle">收起 ▴</button>'
    return
  }

  bar.classList.remove('expanded')
  const avail = bar.clientWidth
  if (avail <= 0) {
    bar.innerHTML = bots.map(id => botPillHtml(id, botMap)).join('') + addBtn
    return
  }

  const measure = $('roster-measure')
  const GAP = 6
  measure.innerHTML = bots.map(id => botPillHtml(id, botMap, { measuring: true })).join('') +
    '<button class="bot-add-btn">＋ Bot</button>' +
    `<button class="roster-overflow-btn">+${bots.length} 展开</button>`
  const kids = [...measure.children]
  const pillWidths = bots.map((_, i) => Math.ceil(kids[i].getBoundingClientRect().width))
  const addW = Math.ceil(kids[bots.length].getBoundingClientRect().width)
  const moreW = Math.ceil(kids[bots.length + 1].getBoundingClientRect().width)
  measure.innerHTML = ''

  const totalAll = pillWidths.reduce((sum, w) => sum + w, 0) + GAP * bots.length + addW
  if (totalAll <= avail) {
    bar.innerHTML = bots.map(id => botPillHtml(id, botMap)).join('') + addBtn
    return
  }

  const reserved = moreW + GAP + addW
  let used = 0
  let count = 0
  for (let i = 0; i < pillWidths.length; i++) {
    const next = used + pillWidths[i] + GAP
    if (next + reserved <= avail) {
      used = next
      count++
    } else break
  }

  const hiddenCount = bots.length - count
  bar.innerHTML =
    bots.slice(0, count).map(id => botPillHtml(id, botMap)).join('') +
    `<button class="roster-overflow-btn" id="btn-roster-toggle" data-testid="btn-roster-toggle">+${hiddenCount} 展开</button>` +
    addBtn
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
  $('search-input').classList.toggle('hidden', !hasSpace)
  $('btn-more').classList.toggle('hidden', !hasSpace)
  $('btn-toggle-drawer').classList.toggle('active', state.drawerOpen)

  if (!sp || !ws) {
    $('space-title').textContent = '雅集'
    $('roster-bar').innerHTML = ''
    $('btn-router-toggle').classList.add('hidden')
    return
  }

  $('space-title').textContent = sp.isLounge ? '茶室' : sp.name
  const pathBtn = $('btn-space-path')
  pathBtn.textContent = shortHomePath(sp.cwd)
  pathBtn.dataset.path = sp.cwd

  const routerBtn = $('btn-router-toggle')
  if (sp.roster.length > 1) {
    const enabled = ws.config.router?.enabled === true
    routerBtn.classList.remove('hidden')
    routerBtn.classList.toggle('off', !enabled)
    routerBtn.innerHTML = `<span class="router-dot"></span><span>${enabled ? '智能路由 · 开' : '广播模式'}</span>`
  } else {
    routerBtn.classList.add('hidden')
  }

  requestAnimationFrame(renderRoster)
}

// ── Rendering: Messages (Human Right Bubble, Bot Borderless + Rail, B2B Collapse)

function renderAttachmentsHtml(sp, attachments) {
  if (!attachments?.length) return ''
  return `<div class="msg-attachments">${attachments.map(f => {
    const url = mediaUrl(sp.id, f.path)
    if (f.mime.startsWith('image/')) {
      return `<img class="attach-img" src="${url}" alt="${escapeHtml(f.name)}" data-lightbox="${url}" data-caption="${escapeHtml(f.name)}" />`
    }
    if (f.mime.startsWith('video/')) return `<video class="attach-video" src="${url}" controls></video>`
    if (f.mime.startsWith('audio/')) return `<audio src="${url}" controls></audio>`
    return `<span class="attach-chip">${escapeHtml(f.name)} (${Math.max(1, Math.round(f.size / 1024))} KB)</span>`
  }).join('')}</div>`
}

function canEditMessage(m, sp) {
  if (!sp || !m || m.from !== 'human' || m.deleted) return false
  if (state.searchQuery.trim()) return false
  if (isSpaceBusy(sp.id)) return false
  const latest = state.messages.at(-1)
  if (!latest || latest.seq !== m.seq) return false
  if (sp.lastMessage && sp.lastMessage.seq > m.seq) return false
  return true
}

function editInitialText(m, sp) {
  const solo = !sp || sp.roster.length <= 1
  if (!solo && Array.isArray(m.to) && m.to.length > 0 && !m.text.trimStart().startsWith('@')) {
    const mentions = m.to
      .map((id, i) => ({ id, name: botName(id, m.to_names?.[i]) }))
      .filter(item => item.id !== 'human' && item.id !== 'system')
      .map(item => `@${item.name}`)
    if (mentions.length) return m.text ? `${mentions.join(' ')} ${m.text}` : mentions.join(' ')
  }
  return m.text
}

function renderMessageHtml(m, sp, solo) {
  if (m.deleted) {
    if (m.from === 'human') {
      return `
        <article class="msg-row human deleted-msg" data-seq="${m.seq}" data-testid="deleted-msg-${m.seq}">
          <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
          <div class="deleted-pill">
            <span class="deleted-label">已删除</span>
            <span class="msg-time">${formatTime(m.ts)}</span>
          </div>
        </article>`
    }
    const who = m.from === 'system' ? '系统' : botName(m.from, m.from_name)
    return `
      <article class="msg-row bot-deleted deleted-msg" data-seq="${m.seq}" data-testid="deleted-msg-${m.seq}">
        <div class="deleted-pill">
          <span class="deleted-who">${escapeHtml(who)}</span>
          <span class="deleted-sep">·</span>
          <span class="deleted-label">已删除</span>
          <span class="msg-time">${formatTime(m.ts)}</span>
        </div>
        <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
      </article>`
  }

  const filesHtml = renderAttachmentsHtml(sp, m.attachments)

  if (m.from === 'human') {
    const editing = state.editingSeq === m.seq
    const autoRouted = !solo && Array.isArray(m.to) && m.to.length > 0 && !m.text.trimStart().startsWith('@')
    const routedNames = m.to.map((id, i) => botName(id, m.to_names?.[i]))
    const routedTag = autoRouted
      ? `<span class="routed-tag" data-testid="routed-tag">已路由 → ${escapeHtml(routedNames.join(', '))}</span>`
      : ''
    const editedTag = m.edited_at
      ? `<span class="msg-edited-tag" data-testid="edited-tag-${m.seq}">已编辑</span>`
      : ''
    const editBtn = !editing && canEditMessage(m, sp)
      ? `<span class="msg-inline-actions"><button class="msg-action-btn" data-edit-msg="${m.seq}" data-testid="btn-edit-msg-${m.seq}">修改</button></span>`
      : ''

    if (editing) {
      return `
        <article class="msg-row human editing" data-seq="${m.seq}" data-testid="editing-msg-${m.seq}">
          <div class="msg-col">
            <div class="human-bubble editing">
              <textarea class="msg-edit-input" data-edit-input="${m.seq}" data-testid="edit-msg-input-${m.seq}" rows="2">${escapeHtml(editInitialText(m, sp))}</textarea>
              ${filesHtml}
              <div class="msg-edit-actions">
                <span class="msg-edit-hint">Enter 保存并重发 · Esc 取消</span>
                <button class="ghost-btn btn-xs" data-cancel-edit data-testid="btn-cancel-edit-${m.seq}">取消</button>
                <button class="primary-btn btn-xs" data-save-edit="${m.seq}" data-testid="btn-save-edit-${m.seq}">保存并重发</button>
              </div>
            </div>
            <div class="human-foot">
              <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
              ${editedTag}
              <span class="msg-time">${formatTime(m.ts)}</span>
            </div>
          </div>
        </article>`
    }

    return `
      <article class="msg-row human" data-seq="${m.seq}">
        <div class="msg-col">
          <div class="human-bubble">
            <div class="msg-body plain">${escapeHtml(m.text)}</div>
            ${filesHtml}
          </div>
          <div class="human-foot">
            ${editBtn}
            <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
            ${routedTag}
            ${editedTag}
            <span class="msg-time">${formatTime(m.ts)}</span>
          </div>
        </div>
      </article>`
  }

  if (m.from === 'system') {
    return `
      <article class="msg-row system" data-seq="${m.seq}">
        <div class="system-card"><div class="msg-body plain">${escapeHtml(m.text)}</div></div>
      </article>`
  }

  const tone = botTone(m.from)
  const fromLabel = botName(m.from, m.from_name)
  const b2b = isBotToBotOnly(m)
  const collapsed = isBotMessageCollapsed(m)
  const snippet = plainSnippet(m.text, 96, m.attachments)

  // Bot-to-Bot-only messages (to has no human): collapsed by default, expands into card below summary bar
  if (b2b) {
    const expanded = !collapsed
    const toList = m.to.map((id, i) => botName(id, m.to_names?.[i])).join(', ')
    return `
      <article class="b2b-row${expanded ? ' expanded' : ''}" data-tone="${tone}" data-seq="${m.seq}" data-testid="b2b-msg-${m.seq}">
        <button class="b2b-summary" data-toggle-fold="${m.seq}" aria-expanded="${expanded}">
          <svg class="b2b-chevron" viewBox="0 0 12 12"><path d="M4.5 2.5 8.5 6l-4 3.5v-7z"/></svg>
          <span class="b2b-dot"></span>
          <span class="b2b-who">${escapeHtml(fromLabel)}</span>
          <span class="b2b-to">→ ${escapeHtml(toList)}</span>
          <span class="b2b-snippet">${escapeHtml(snippet)}</span>
          <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
          <span class="msg-time">${formatTime(m.ts)}</span>
        </button>
        ${expanded ? `
          <div class="b2b-body-wrap">
            <div class="msg-body">${renderMarkdownHtml(m.text)}</div>
            ${filesHtml}
          </div>` : ''}
      </article>`
  }

  // Bot message addressed to Human (or All): expanded by default, collapsible into a compact 1-line bar
  const toTargets = m.to
    .map((id, i) => ({ id, name: botName(id, m.to_names?.[i]) }))
    .filter(item => item.id !== 'human')
    .map(item => item.name)
  const routeTargetText = !solo && (m.to.length === 0 || toTargets.length > 0)
    ? (m.to.length === 0 ? '全体' : toTargets.join(', '))
    : ''

  if (collapsed) {
    return `
      <article class="b2b-row bot-folded" data-tone="${tone}" data-seq="${m.seq}" data-testid="bot-folded-${m.seq}">
        <button class="b2b-summary" data-toggle-fold="${m.seq}" aria-expanded="false">
          <svg class="b2b-chevron" viewBox="0 0 12 12"><path d="M4.5 2.5 8.5 6l-4 3.5v-7z"/></svg>
          <span class="b2b-dot"></span>
          <span class="b2b-who">${escapeHtml(fromLabel)}</span>
          ${routeTargetText ? `<span class="b2b-to">→ ${escapeHtml(routeTargetText)}</span>` : ''}
          <span class="b2b-snippet">${escapeHtml(snippet)}</span>
          <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
          <span class="msg-time">${formatTime(m.ts)}</span>
        </button>
      </article>`
  }

  const routeBadge = routeTargetText
    ? `<span class="msg-route-badge">→ ${escapeHtml(routeTargetText)}</span>`
    : ''
  const initial = ([...fromLabel][0] || 'B').toUpperCase()
  const hasBody = !!(m.text?.trim() || filesHtml)
  const bodyHtml = hasBody
    ? `<div class="bot-rail"></div>
      <div class="bot-content">
        <div class="msg-body">${renderMarkdownHtml(m.text)}</div>
        ${filesHtml}
      </div>`
    : ''
  return `
    <article class="msg-row bot" data-tone="${tone}" data-seq="${m.seq}">
      <div class="bot-avatar">${escapeHtml(initial)}</div>
      <div class="msg-head">
        <span class="msg-from bot">${escapeHtml(fromLabel)}</span>
        ${routeBadge}
        <span class="msg-time">${formatTime(m.ts)}</span>
        <span class="msg-seq-hover" data-copy-seq="#${m.seq}">#${m.seq}</span>
        ${hasBody ? `<button class="msg-fold-btn" data-toggle-fold="${m.seq}" data-testid="btn-fold-${m.seq}" aria-expanded="true" aria-label="收起消息" title="收起消息"><svg viewBox="0 0 12 12"><path d="M3 4.5 6 8l3-3.5H3z"/></svg></button>` : ''}
      </div>
      ${bodyHtml}
    </article>`
}

function refreshMessageNode(seq) {
  const sp = currentSpace()
  if (!sp) return
  const msg = state.messages.find(m => m.seq === seq)
  const node = $('message-list')?.querySelector(`[data-seq="${seq}"]`)
  if (!msg || !node) return
  node.outerHTML = renderMessageHtml(msg, sp, sp.roster.length <= 1)
}

function autoResizeEditInput(el) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(260, Math.max(46, el.scrollHeight))}px`
}

function startEditMessage(seq) {
  const sp = currentSpace()
  const msg = state.messages.find(m => m.seq === seq)
  if (!sp || !msg || !canEditMessage(msg, sp)) return
  const prevEdit = state.editingSeq
  state.editingSeq = seq
  if (prevEdit && prevEdit !== seq) refreshMessageNode(prevEdit)
  refreshMessageNode(seq)
  const ta = $('message-list')?.querySelector(`[data-edit-input="${seq}"]`)
  if (ta) {
    autoResizeEditInput(ta)
    ta.focus()
    ta.setSelectionRange(ta.value.length, ta.value.length)
  }
}

function cancelEditMessage() {
  const seq = state.editingSeq
  if (seq === null) return
  state.editingSeq = null
  refreshMessageNode(seq)
}

async function saveEditedMessage(seq) {
  const sp = currentSpace()
  if (!sp) return
  const ta = $('message-list')?.querySelector(`[data-edit-input="${seq}"]`)
  const btn = $('message-list')?.querySelector(`[data-save-edit="${seq}"]`)
  if (!ta) return
  if (btn?.disabled) return
  const text = ta.value
  if (btn) btn.disabled = true
  try {
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/messages/${seq}`, {
      method: 'PUT',
      body: JSON.stringify({ text }),
    })
    state.editingSeq = null
    refreshMessageNode(seq)
  } catch (err) {
    if (btn) btn.disabled = false
    showToast(err.message)
  }
}

async function deleteMessage(seq) {
  const sp = currentSpace()
  if (!sp) return
  try {
    const res = await api(`/api/spaces/${encodeURIComponent(sp.id)}/messages/${seq}`, { method: 'DELETE' })
    if (state.editingSeq === seq) state.editingSeq = null
    if (res?.message) {
      const idx = state.messages.findIndex(m => m.seq === seq)
      if (idx >= 0) state.messages[idx] = res.message
    }
    refreshMessageNode(seq)
  } catch (err) {
    showToast(err.message)
  }
}

function appendMessageNode(m) {
  const sp = currentSpace()
  if (!sp) return
  const list = $('message-list')
  if (!list.querySelector('[data-seq]')) {
    renderMessages()
    return
  }
  const solo = sp.roster.length <= 1
  list.insertAdjacentHTML('beforeend', renderMessageHtml(m, sp, solo))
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
  list.innerHTML = state.messages.map(m => renderMessageHtml(m, sp, solo)).join('')
}

// ── Rendering: Plan B Live Area (Bot Inline Avatar Rows + Centered Room Pills) ─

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

  // 1. Active Bots -> In-place avatar rows (morph seamlessly from thinking/tool -> streaming)
  for (const [botId, info] of live.bots.entries()) {
    const tone = botTone(botId)
    const labelName = botName(botId)
    const initial = ([...labelName][0] || 'B').toUpperCase()
    const queuedHtml = info.queued ? `<span class="queued-chip">${info.queued} 排队</span>` : ''

    if (info.preview) {
      const cacheKey = `${sid}:${botId}`
      let cached = state.streamHtmlCache.get(cacheKey)
      if (!cached || cached.text !== info.preview) {
        cached = { text: info.preview, html: renderMarkdownHtml(info.preview) }
        state.streamHtmlCache.set(cacheKey, cached)
      }
      const statusText = info.activity || '正在回复…'
      parts.push(`
        <article class="msg-row bot streaming" data-tone="${tone}" data-streaming-bot="${escapeHtml(botId)}">
          <div class="bot-avatar">${escapeHtml(initial)}</div>
          <div class="msg-head">
            <span class="msg-from bot">${escapeHtml(labelName)}</span>
            <span class="live-dot-pulse"></span>
            <span class="inline-status" title="${escapeHtml(statusText)}">${escapeHtml(statusText)}</span>
            ${queuedHtml}
            <button class="stop-mini" data-stop-bot="${escapeHtml(botId)}">停止</button>
          </div>
          <div class="bot-rail"></div>
          <div class="bot-content"><div class="msg-body">${cached.html}</div></div>
        </article>`)
    } else {
      state.streamHtmlCache.delete(`${sid}:${botId}`)
      const statusText = info.activity || '正在思考…'
      parts.push(`
        <article class="msg-row bot live-thinking" data-tone="${tone}" data-live-bot="${escapeHtml(botId)}">
          <div class="bot-avatar">${escapeHtml(initial)}</div>
          <div class="msg-head">
            <span class="msg-from bot">${escapeHtml(labelName)}</span>
            <span class="live-dot-pulse"></span>
            <span class="inline-status" title="${escapeHtml(statusText)}">${escapeHtml(statusText)}</span>
            ${queuedHtml}
            <button class="stop-mini" data-stop-bot="${escapeHtml(botId)}">停止</button>
          </div>
        </article>`)
    }
  }
  for (const key of state.streamHtmlCache.keys()) {
    if (key.startsWith(`${sid}:`) && !live.bots.has(key.slice(sid.length + 1))) {
      state.streamHtmlCache.delete(key)
    }
  }

  // 2. Room-level / Background states -> Centered Light Pill Cluster
  const centerPills = []
  if (live.routing) {
    centerPills.push(`
      <div class="live-pill" data-testid="routing-pill">
        <span class="live-wave"><i></i><i></i><i></i></span>
        <span>智能路由正在选择回复成员…</span>
        <button class="pill-x" data-stop-bot="" aria-label="取消路由">✕</button>
      </div>`)
  }
  for (const botId of state.workspace?.dreaming ?? []) {
    const tone = botTone(botId)
    centerPills.push(`
      <div class="live-pill" data-tone="${tone}">
        <span class="live-dot-pulse"></span>
        <span>${escapeHtml(botName(botId))} 后台整理记忆中…</span>
      </div>`)
  }
  if (centerPills.length) {
    parts.push(`<div class="live-center">${centerPills.join('')}</div>`)
  }

  // 3. Memory diff cards & error cards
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
              <button class="pill-x" data-dismiss-diff="${escapeHtml(item.id)}" aria-label="关闭">✕</button>
            </div>
          </div>
          <div class="diff-lines">${linesHtml}</div>
        </div>`)
    }
  }

  const errs = state.errorsBySpace.get(sid) ?? []
  for (const err of errs) {
    parts.push(`
      <div class="error-card">
        <div class="msg-head">
          <span class="msg-from">${escapeHtml(err.botId ? botName(err.botId) : '错误')}</span>
          <button class="stop-mini" data-dismiss-error="${escapeHtml(err.id)}">关闭</button>
        </div>
        <div class="msg-body plain">${escapeHtml(err.text)}</div>
      </div>`)
  }

  el.innerHTML = parts.join('')
}

function renderComposerState() {
  const sp = currentSpace()
  if (!sp) return
  const busy = isSpaceBusy(sp.id)
  $('btn-stop').classList.toggle('hidden', !busy)
  $('btn-interrupt').classList.toggle('hidden', !busy)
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
      <span>${escapeHtml(item.name)}</span>
      <button data-rm-attach="${i}" aria-label="移除">×</button>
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
    state.draftsBySpace.delete(sp.id)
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
  saveCurrentDraft()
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
  saveCurrentDraft()
}

// ── Right Inspector Panel: Memory & Context ────────────────────────────────────

function openDrawer(tab, opts = {}) {
  state.drawerOpen = true
  state.drawerTab = tab || state.drawerTab
  $('drawer').classList.remove('hidden')
  $('btn-toggle-drawer').classList.add('active')
  for (const btn of document.querySelectorAll('.drawer-tab')) {
    btn.classList.toggle('active', btn.dataset.tab === state.drawerTab)
  }
  $('pane-memory').classList.toggle('hidden', state.drawerTab !== 'memory')
  $('pane-explain').classList.toggle('hidden', state.drawerTab !== 'explain')
  if (state.drawerTab === 'memory') void loadMemoryFiles(opts)
  else populateExplainBots()
  requestAnimationFrame(renderRoster)
}

function closeDrawer() {
  state.drawerOpen = false
  $('drawer').classList.add('hidden')
  $('btn-toggle-drawer').classList.remove('active')
  requestAnimationFrame(renderRoster)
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
            <span class="muted-text">${s.bytes} B · ~${s.tokens} tokens</span>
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
      ${plan.systemContext ? `<details open><summary>系统上下文</summary><pre class="explain-pre">${escapeHtml(plan.systemContext)}</pre></details>` : ''}
      <details open><summary>本轮消息帧</summary><pre class="explain-pre">${escapeHtml(plan.prompt)}</pre></details>`
  } catch (err) {
    showToast(err.message)
  }
}

// ── Modals (Unified Bots Master-Detail / Projects / Settings / Roster / Quick) ─

function runModalCleanups() {
  while (state.modalCleanups.length) {
    try { state.modalCleanups.pop()() } catch {}
  }
}

function showModal(title, html, onMount, { wide = false, flush = false } = {}) {
  runModalCleanups()
  $('modal-title').textContent = title
  $('modal-card').classList.toggle('wide', wide)
  const body = $('modal-body')
  body.classList.toggle('flush', flush)
  body.innerHTML = html
  $('modal-backdrop').classList.remove('hidden')
  onMount?.(body)
}

function hideModal() {
  runModalCleanups()
  $('modal-backdrop').classList.add('hidden')
  $('modal-body').innerHTML = ''
}

// Reusable foolproof Agent CLI -> Model -> Effort -> Permission selector (with collapsed Advanced)
function mountCliConfigForm(container, {
  initialHarness = {},
  mode = 'bot', // 'bot' | 'router'
  autoSelectInstalled = false,
  registerModalCleanup = true,
  timeoutMs = 10000,
  defaultTimeoutMs = 10000,
} = {}) {
  const isRouter = mode === 'router'
  const initPreset = identifyCliPreset(initialHarness)
  const allowScripted = initPreset === 'scripted'
  let userTouchedCli = false

  const form = {
    preset: initPreset || defaultInstalledCliId(),
    command: '',
    model: initialHarness.model || '',
    customModel: '',
    effort: initialHarness.effort || '',
    permission: initialHarness.permission || 'full',
    userArgs: formatExtraArgsText(stripManagedArgs(initPreset || 'agy', initialHarness.extra_args)),
    timeoutMs: timeoutMs ?? defaultTimeoutMs,
  }

  // Only pre-fill custom command if user actually customized it (or uses custom ACP)
  if (form.preset === 'acp') {
    form.command = initialHarness.command || ''
  } else if (initialHarness.command && baseCliName(initialHarness.command) !== form.preset) {
    form.command = initialHarness.command
  }

  container.innerHTML = `
    <div class="form-grid" data-cli-form-grid>
      <div class="form-field">
        <div class="field-label-row">
          <label>Agent CLI</label>
          <button type="button" class="inline-link-btn" data-role="refresh-cli" title="重新检测本机 CLI 与可用模型">↻ 刷新</button>
        </div>
        <select data-role="cli" data-testid="cli-select"></select>
      </div>
      <div class="form-field">
        <label>模型</label>
        <select data-role="model" data-testid="model-select"></select>
      </div>
      <div class="form-field${isRouter ? ' full' : ''}">
        <label>思考强度</label>
        <select data-role="effort" data-testid="effort-select"></select>
      </div>
      ${isRouter ? '' : `
      <div class="form-field">
        <label>权限模式</label>
        <select data-role="permission" data-testid="perm-select"></select>
        <div class="field-hint" data-role="perm-hint"></div>
      </div>`}
      <div class="form-field full hidden" data-role="custom-acp-row">
        <label>ACP 可执行命令</label>
        <div class="inline-input-row">
          <input data-role="acp-cmd" data-testid="acp-cmd-input" placeholder="如 qodercli 或 /path/to/agent-acp" />
          <button type="button" class="secondary-btn" data-role="probe-acp" data-testid="btn-probe-acp">探测选项</button>
        </div>
        <div class="field-hint" data-role="acp-probe-hint">输入支持 ACP 协议的 CLI 命令，点击「探测选项」自动拉取可用模型与模式。</div>
      </div>
    </div>
    <details class="adv-details" data-role="adv-details" data-testid="adv-details">
      <summary data-testid="adv-toggle">高级设置</summary>
      <div class="adv-body">
        <div class="form-grid">
          <div class="form-field" data-role="adv-cmd-wrap">
            <label>自定义命令路径（留空使用默认）</label>
            <input data-role="adv-cmd" data-testid="adv-cmd-input" />
          </div>
          <div class="form-field">
            <label>手动覆盖模型 ID（留空用上方选项）</label>
            <input data-role="adv-model" data-testid="adv-model-input" placeholder="仅当模型不在列表中时填写" />
          </div>
          <div class="form-field${isRouter ? '' : ' full'}">
            <label>附加启动参数（空格分隔）</label>
            <input data-role="adv-args" data-testid="adv-args-input" placeholder="可选，如 --sandbox" />
          </div>
          ${isRouter ? `
          <div class="form-field">
            <label>路由超时（ms）</label>
            <input id="cfg-r-timeout" data-role="adv-timeout" type="number" min="1" value="${escapeHtml(String(form.timeoutMs))}" />
          </div>` : ''}
        </div>
        <div class="adv-cmd-preview" data-role="cmd-preview"></div>
      </div>
    </details>`

  const cliSel = container.querySelector('[data-role="cli"]')
  const modelSel = container.querySelector('[data-role="model"]')
  const effortSel = container.querySelector('[data-role="effort"]')
  const permSel = container.querySelector('[data-role="permission"]')
  const permHint = container.querySelector('[data-role="perm-hint"]')
  const refreshBtn = container.querySelector('[data-role="refresh-cli"]')
  const customAcpRow = container.querySelector('[data-role="custom-acp-row"]')
  const acpCmdInput = container.querySelector('[data-role="acp-cmd"]')
  const probeAcpBtn = container.querySelector('[data-role="probe-acp"]')
  const acpProbeHint = container.querySelector('[data-role="acp-probe-hint"]')
  const advCmdWrap = container.querySelector('[data-role="adv-cmd-wrap"]')
  const advCmdInput = container.querySelector('[data-role="adv-cmd"]')
  const advModelInput = container.querySelector('[data-role="adv-model"]')
  const advArgsInput = container.querySelector('[data-role="adv-args"]')
  const advTimeoutInput = container.querySelector('[data-role="adv-timeout"]')
  const cmdPreview = container.querySelector('[data-role="cmd-preview"]')

  function customCacheKey() {
    return `${form.command.trim()}\0${form.userArgs.trim()}`
  }

  function activeCliInfo() {
    if (form.preset === 'acp') {
      return state.customAcpCache.get(customCacheKey()) || {
        id: 'acp',
        name: '自定义 ACP CLI',
        command: form.command.trim(),
        adapter: 'acp',
        installed: true,
        probed: false,
        defaultPermission: 'full',
        models: [],
        efforts: [],
        permissions: [
          { value: 'full', label: '完全访问（推荐）', description: '自动批准 ACP 权限请求' },
          { value: 'default', label: '默认权限', description: '不自动批准 ACP 权限请求' },
        ],
      }
    }
    if (form.preset === 'scripted') {
      return {
        id: 'scripted',
        name: 'scripted（测试）',
        command: '',
        adapter: 'scripted',
        installed: true,
        probed: true,
        defaultPermission: 'full',
        models: [],
        efforts: [],
        permissions: [
          { value: 'full', label: '完全访问', description: '测试桩默认权限' },
          { value: 'default', label: '默认权限', description: '测试桩默认权限' },
        ],
      }
    }
    return state.cliCatalog.find(c => c.id === form.preset) || {
      id: form.preset,
      name: cliFriendlyName({ adapter: form.preset }),
      command: form.preset,
      adapter: form.preset === 'agy' ? 'acp' : form.preset,
      installed: false,
      probed: false,
      defaultPermission: 'full',
      models: [],
      efforts: [],
      permissions: [{ value: 'full', label: '完全访问（推荐）', description: '自动跳过所有权限确认' }],
    }
  }

  function buildHarness() {
    const userArgs = parseExtraArgsText(form.userArgs)
    const effectiveModel = (form.customModel || form.model || '').trim()
    const perm = isRouter ? undefined : (form.permission || 'full')
    if (form.preset === 'agy') {
      const args = ['acp', '--stdio']
      if (!isRouter && perm === 'full') args.push('--dangerously-skip-permissions')
      args.push(...userArgs)
      return {
        adapter: 'acp',
        command: form.command.trim() || 'agy',
        model: effectiveModel,
        effort: form.effort,
        ...(perm ? { permission: perm } : {}),
        extra_args: args,
      }
    }
    if (form.preset === 'codex' || form.preset === 'pi') {
      const cmd = form.command.trim()
      return {
        adapter: form.preset,
        ...(cmd && cmd !== form.preset ? { command: cmd } : {}),
        model: effectiveModel,
        effort: form.effort,
        ...(perm ? { permission: perm } : {}),
        ...(userArgs.length ? { extra_args: userArgs } : {}),
      }
    }
    if (form.preset === 'scripted') {
      return {
        adapter: 'scripted',
        model: effectiveModel,
        effort: form.effort,
        ...(perm ? { permission: perm } : {}),
        ...(userArgs.length ? { extra_args: userArgs } : {}),
      }
    }
    return {
      adapter: 'acp',
      command: form.command.trim(),
      model: effectiveModel,
      effort: form.effort,
      ...(perm ? { permission: perm } : {}),
      ...(userArgs.length ? { extra_args: userArgs } : {}),
    }
  }

  function updatePreview() {
    const h = buildHarness()
    if (h.adapter === 'scripted') {
      cmdPreview.textContent = `测试适配器：scripted${h.model ? ` · model=${h.model}` : ''}`
      return
    }
    const parts = []
    if (h.adapter === 'acp') {
      parts.push(h.command || '<command>', ...(h.extra_args || []))
    } else if (h.adapter === 'codex') {
      parts.push(h.command || 'codex', 'exec')
      if (h.model) parts.push('-m', h.model)
      if (h.effort) parts.push('--effort', h.effort)
      if (h.permission === 'full') parts.push('--dangerously-bypass-approvals-and-sandbox')
      else if (h.permission === 'workspace-write' || h.permission === 'read-only') parts.push('--sandbox', h.permission)
      parts.push(...(h.extra_args || []))
    } else if (h.adapter === 'pi') {
      parts.push(h.command || 'pi', '--mode', 'json', '-p')
      if (h.model) parts.push('--model', h.model)
      if (h.effort) parts.push('--thinking', h.effort)
      parts.push(...(h.extra_args || []))
    }
    cmdPreview.textContent = `实际启动：${parts.join(' ')}`
  }

  function renderCliSelect() {
    const installed = state.cliCatalog.filter(c => c.installed)
    const missing = state.cliCatalog.filter(c => !c.installed)
    const groups = []
    if (installed.length) {
      groups.push(`<optgroup label="已检测到（本机可用）">${installed.map(c =>
        `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${escapeHtml(c.command)})</option>`).join('')}</optgroup>`)
    }
    if (missing.length) {
      groups.push(`<optgroup label="未检测到">${missing.map(c =>
        `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${escapeHtml(c.command)}) · 未安装</option>`).join('')}</optgroup>`)
    }
    if (!installed.length && !missing.length) {
      groups.push(`<optgroup label="内置 CLI"><option value="agy">Antigravity (agy)</option><option value="codex">Codex (codex)</option><option value="pi">Pi (pi)</option></optgroup>`)
    }
    groups.push(`<optgroup label="其他"><option value="acp">自定义 ACP CLI…</option></optgroup>`)
    if (allowScripted) {
      groups.push(`<optgroup label="测试"><option value="scripted">scripted（测试）</option></optgroup>`)
    }
    cliSel.innerHTML = groups.join('')
    cliSel.value = form.preset
    refreshBtn.disabled = state.cliCatalogLoading
    refreshBtn.textContent = state.cliCatalogLoading ? '探测中…' : '↻ 刷新'
  }

  function renderModelAndEffort() {
    const cli = activeCliInfo()
    const loading = state.cliCatalogLoading && !cli.probed && form.preset !== 'acp' && form.preset !== 'scripted'
    const defaultLabel = cli.defaultModelLabel
      ? `跟随 CLI 默认（${cli.defaultModelLabel}）`
      : (loading ? '跟随 CLI 默认 · 读取模型中…' : '跟随 CLI 默认')

    const opts = [`<option value="">${escapeHtml(defaultLabel)}</option>`]
    const seen = new Set([''])
    for (const m of cli.models || []) {
      if (seen.has(m.value)) continue
      seen.add(m.value)
      opts.push(`<option value="${escapeHtml(m.value)}">${escapeHtml(m.label || m.value)}</option>`)
    }
    if (form.model && !seen.has(form.model)) {
      opts.push(`<option value="${escapeHtml(form.model)}">${escapeHtml(form.model)}（当前配置）</option>`)
    }
    modelSel.innerHTML = opts.join('')
    modelSel.value = form.model
    modelSel.disabled = Boolean(form.customModel.trim())

    // Determine valid efforts for the currently selected (or default) model
    const effectiveModelId = form.customModel.trim() || form.model || cli.defaultModel || ''
    const modelObj = (cli.models || []).find(m => m.value === effectiveModelId)
    let allowedEfforts
    if (modelObj && Array.isArray(modelObj.efforts)) {
      allowedEfforts = modelObj.efforts
    } else if (cli.efforts?.length) {
      allowedEfforts = cli.efforts.map(e => e.value)
    } else {
      allowedEfforts = []
    }

    if (modelObj && Array.isArray(modelObj.efforts) && modelObj.efforts.length === 0) {
      form.effort = ''
      effortSel.innerHTML = '<option value="">当前模型不支持调整</option>'
      effortSel.value = ''
      effortSel.disabled = true
    } else {
      effortSel.disabled = false
      const defEff = modelObj?.defaultEffort || cli.defaultEffort
      const defEffLabel = defEff ? `跟随 CLI 默认（${effortDisplayLabel(defEff, cli)}）` : '跟随 CLI 默认'
      const effOpts = [`<option value="">${escapeHtml(defEffLabel)}</option>`]
      const effSeen = new Set([''])
      for (const val of allowedEfforts) {
        if (effSeen.has(val)) continue
        effSeen.add(val)
        effOpts.push(`<option value="${escapeHtml(val)}">${escapeHtml(effortDisplayLabel(val, cli))}</option>`)
      }
      if (form.effort && !effSeen.has(form.effort)) {
        if (cli.probed && allowedEfforts.length) {
          form.effort = ''
        } else {
          effOpts.push(`<option value="${escapeHtml(form.effort)}">${escapeHtml(effortDisplayLabel(form.effort, cli))}（当前配置）</option>`)
        }
      }
      effortSel.innerHTML = effOpts.join('')
      effortSel.value = form.effort
    }
  }

  function renderPermissions() {
    if (isRouter || !permSel) return
    const cli = activeCliInfo()
    const perms = cli.permissions?.length
      ? cli.permissions
      : [{ value: 'full', label: '完全访问（推荐）', description: '自动跳过权限确认' }]
    const opts = perms.map(p => `<option value="${escapeHtml(p.value)}">${escapeHtml(p.label)}</option>`)
    const valid = perms.some(p => p.value === form.permission)
    if (!valid) {
      if (form.permission && !cli.probed) {
        opts.push(`<option value="${escapeHtml(form.permission)}">${escapeHtml(form.permission)}（当前配置）</option>`)
      } else {
        form.permission = cli.defaultPermission || perms[0].value
      }
    }
    permSel.innerHTML = opts.join('')
    permSel.value = form.permission
    permSel.disabled = perms.length <= 1 && valid
    const activePerm = perms.find(p => p.value === form.permission)
    if (permHint) permHint.textContent = activePerm?.description || ''
  }

  function renderAll() {
    if (autoSelectInstalled && !userTouchedCli && state.cliCatalog.length) {
      const currentEntry = state.cliCatalog.find(c => c.id === form.preset)
      const firstInstalled = state.cliCatalog.find(c => c.installed)
      if (firstInstalled && (!currentEntry || !currentEntry.installed)) {
        form.preset = firstInstalled.id
        form.permission = firstInstalled.defaultPermission || 'full'
      }
    }
    renderCliSelect()
    const isCustomAcp = form.preset === 'acp'
    customAcpRow.classList.toggle('hidden', !isCustomAcp)
    advCmdWrap.classList.toggle('hidden', isCustomAcp || form.preset === 'scripted')
    const cli = activeCliInfo()
    advCmdInput.placeholder = cli.command ? `默认 ${cli.command}` : '命令路径'
    if (document.activeElement !== acpCmdInput) acpCmdInput.value = isCustomAcp ? form.command : ''
    if (document.activeElement !== advCmdInput) advCmdInput.value = isCustomAcp ? '' : form.command
    if (document.activeElement !== advModelInput) advModelInput.value = form.customModel
    if (document.activeElement !== advArgsInput) advArgsInput.value = form.userArgs
    renderModelAndEffort()
    renderPermissions()
    updatePreview()
  }

  cliSel.addEventListener('change', () => {
    const next = cliSel.value
    if (next === form.preset) return
    userTouchedCli = true
    form.preset = next
    form.command = ''
    form.model = ''
    form.customModel = ''
    form.effort = ''
    form.permission = activeCliInfo().defaultPermission || 'full'
    form.userArgs = ''
    renderAll()
  })

  modelSel.addEventListener('change', () => {
    form.model = modelSel.value
    renderModelAndEffort()
    updatePreview()
  })

  effortSel.addEventListener('change', () => {
    form.effort = effortSel.value
    updatePreview()
  })

  permSel?.addEventListener('change', () => {
    form.permission = permSel.value
    renderPermissions()
    updatePreview()
  })

  acpCmdInput.addEventListener('input', () => {
    form.command = acpCmdInput.value
    updatePreview()
  })

  advCmdInput.addEventListener('input', () => {
    form.command = advCmdInput.value
    updatePreview()
  })

  advModelInput.addEventListener('input', () => {
    form.customModel = advModelInput.value
    renderModelAndEffort()
    updatePreview()
  })

  advArgsInput.addEventListener('input', () => {
    form.userArgs = advArgsInput.value
    updatePreview()
  })

  advTimeoutInput?.addEventListener('input', () => {
    form.timeoutMs = advTimeoutInput.value
  })

  refreshBtn.addEventListener('click', () => {
    void ensureCliCatalog({ refresh: true })
  })

  probeAcpBtn.addEventListener('click', async () => {
    const cmd = form.command.trim()
    if (!cmd) return showToast('请先输入 ACP 可执行命令')
    probeAcpBtn.disabled = true
    probeAcpBtn.textContent = '探测中…'
    try {
      const res = await api('/api/clis/probe-acp', {
        method: 'POST',
        body: JSON.stringify({ command: cmd, extra_args: parseExtraArgsText(form.userArgs) }),
      })
      state.customAcpCache.set(customCacheKey(), res.cli)
      if (res.cli.probeError) {
        acpProbeHint.textContent = `探测失败：${res.cli.probeError}`
      } else {
        acpProbeHint.textContent = `已探测到 ${res.cli.models.length} 个模型、${res.cli.efforts.length} 档思考强度、${res.cli.permissions.length} 种权限模式。`
      }
      renderAll()
    } catch (err) {
      acpProbeHint.textContent = `探测失败：${err.message}`
    } finally {
      probeAcpBtn.disabled = false
      probeAcpBtn.textContent = '探测选项'
    }
  })

  const onCatalogUpdate = () => renderAll()
  state.cliListeners.add(onCatalogUpdate)
  const cleanup = () => state.cliListeners.delete(onCatalogUpdate)
  if (registerModalCleanup) state.modalCleanups.push(cleanup)

  renderAll()
  if (!state.cliCatalogLoaded) void ensureCliCatalog()

  return {
    getHarness: buildHarness,
    getTimeoutRaw: () => advTimeoutInput ? advTimeoutInput.value.trim() : '',
    cleanup,
  }
}

function openAddRosterModal() {
  const sp = currentSpace()
  const ws = state.workspace
  if (!sp || !ws) return
  const available = ws.bots.filter(b => !sp.roster.includes(b.id))
  const listHtml = available.length
    ? available.map(b => {
      const modelLabel = [cliFriendlyName(b.harness), modelFriendlyName(b.harness, b.displayModel || b.harness.model) || 'CLI 默认'].join(' · ')
      return `
        <div class="list-card">
          <div class="list-card-meta">
            <div class="list-card-title">${escapeHtml(b.name)} ${b.isDefault ? '<span class="badge badge-default">默认</span>' : ''}</div>
            <div class="list-card-sub">${escapeHtml(modelLabel)}</div>
          </div>
          <button class="primary-btn" data-add-bot="${escapeHtml(b.id)}">加入房间</button>
        </div>`
    }).join('')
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

// Unified Bots Master-Detail Modal — exact same destination from Topbar Bot Pill OR Sidebar Bots!
function openBotsModal(focusBotId) {
  const ws = state.workspace
  if (!ws) return
  let selected = focusBotId && ws.bots.some(b => b.id === focusBotId)
    ? focusBotId
    : (currentSpace()?.roster.find(id => ws.bots.some(b => b.id === id)) ?? ws.bots[0]?.id ?? '__new__')

  showModal('Bots', '<div class="bots-split"><div class="bots-nav" id="bots-nav"></div><div class="bots-detail" id="bots-detail"></div></div>', body => {
    const navEl = body.querySelector('#bots-nav')
    const detailEl = body.querySelector('#bots-detail')
    let activeFormCleanup = null

    function cleanupForm() {
      if (activeFormCleanup) {
        activeFormCleanup()
        activeFormCleanup = null
      }
    }
    state.modalCleanups.push(cleanupForm)

    function renderSplit() {
      cleanupForm()
      const curWs = state.workspace
      const sp = currentSpace()
      const bots = curWs?.bots ?? []
      if (selected !== '__new__' && !bots.some(b => b.id === selected)) {
        selected = bots[0]?.id ?? '__new__'
      }

      navEl.innerHTML = bots.map(b => `
        <button class="bot-nav-item${b.id === selected ? ' active' : ''}" data-tone="${botTone(b.id)}" data-pick-bot="${escapeHtml(b.id)}" data-testid="bot-nav-${escapeHtml(b.id)}">
          <span class="bot-pill-dot" style="background:var(--bot-fg)"></span>
          <span style="flex:1;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(b.name)}</span>
          ${b.isDefault ? '<span class="badge badge-default">默认</span>' : ''}
        </button>`).join('') +
        `<button class="bot-nav-new${selected === '__new__' ? ' active' : ''}" data-pick-bot="__new__" data-testid="bot-nav-new">＋ 新建 Bot</button>`

      if (selected === '__new__') {
        detailEl.innerHTML = `
          <div style="font-weight:650;font-size:14.5px;">新建全局 Bot</div>
          <div class="form-field"><label>Bot 名称</label><input id="nb-name" data-testid="nb-name" placeholder="如 reviewer 或 架构师" /></div>
          <div id="nb-cli-form" style="display:flex;flex-direction:column;gap:10px;"></div>
          <div class="form-field"><label>SOUL.md（角色定位与性格）</label><textarea id="nb-soul" placeholder="角色定位、视角与工作方式…"></textarea></div>
          <div class="row-actions" style="justify-content:flex-end;margin-top:auto;">
            <button class="primary-btn" id="nb-create" data-testid="nb-create">创建 Bot</button>
          </div>`
        const defaultCli = defaultInstalledCliId()
        const cliForm = mountCliConfigForm(detailEl.querySelector('#nb-cli-form'), {
          initialHarness: {
            adapter: defaultCli === 'agy' ? 'acp' : defaultCli,
            command: defaultCli === 'agy' ? 'agy' : undefined,
            model: '',
            effort: '',
            permission: 'full',
          },
          mode: 'bot',
          autoSelectInstalled: true,
        })
        activeFormCleanup = cliForm.cleanup

        detailEl.querySelector('#nb-create').onclick = async () => {
          try {
            const name = detailEl.querySelector('#nb-name').value.trim()
            const created = await api('/api/bots', {
              method: 'POST',
              body: JSON.stringify({
                name,
                soul: detailEl.querySelector('#nb-soul').value,
                harness: cliForm.getHarness(),
              }),
            })
            await refreshWorkspace()
            selected = created.bot?.id || selected
            renderSplit()
            showToast(`已创建 Bot ${created.bot?.name || name}`, 'info')
          } catch (err) { showToast(err.message) }
        }
        return
      }

      const b = bots.find(x => x.id === selected)
      if (!b) return
      const h = b.harness
      const tone = botTone(b.id)
      const inRoom = sp?.roster.includes(b.id) ?? false
      const prefix = `${b.name} · `
      const dreamNote = b.dreamStatus.startsWith(prefix) ? b.dreamStatus.slice(prefix.length) : b.dreamStatus
      const formatSummary = () => [cliFriendlyName(h), modelFriendlyName(h, b.displayModel) || 'CLI 默认模型', dreamNote].filter(Boolean).join(' · ')
      const initial = ([...(b.name || b.id)][0] || 'B').toUpperCase()

      detailEl.innerHTML = `
        <div style="display:flex;align-items:center;gap:10px;" data-tone="${tone}">
          <div class="bot-avatar">${escapeHtml(initial)}</div>
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span style="font-weight:650;font-size:15px;">${escapeHtml(b.name)}</span>
              <span class="badge badge-id">${escapeHtml(b.id)}</span>
              ${b.isDefault ? '<span class="badge badge-default">默认</span>' : ''}
            </div>
            <div class="muted-text" id="h-bot-summary">${escapeHtml(formatSummary())}</div>
          </div>
        </div>
        <div class="form-field">
          <label>名称（可随时改名，不重置活会话）</label>
          <input id="h-name" value="${escapeHtml(b.name)}" placeholder="1-32 位中英文/数字/_/-" data-testid="edit-bot-name" />
        </div>
        <div id="h-cli-form" style="display:flex;flex-direction:column;gap:10px;"></div>
        <div class="form-grid">
          <div class="form-field full"><label>SOUL.md</label><textarea id="h-soul">${escapeHtml(b.soul || '')}</textarea></div>
          <div class="form-field full"><label>taste.md</label><textarea id="h-taste">${escapeHtml(b.taste || '')}</textarea></div>
        </div>
        <div class="row-actions" style="justify-content:space-between;padding-top:8px;border-top:1px solid var(--border);">
          <div class="row-actions">
            ${sp ? (inRoom
              ? '<button class="ghost-btn" id="b-toggle-room" data-testid="btn-remove-from-room">移出当前房间</button>'
              : '<button class="ghost-btn" id="b-toggle-room" data-testid="btn-add-to-room">加入当前房间</button>') : ''}
            ${b.isDefault ? '' : `<button class="ghost-btn" id="b-set-default" data-bot-default="${escapeHtml(b.id)}">设为默认</button>`}
            <button class="ghost-btn" id="b-dream">整理记忆</button>
            <button class="danger-btn" id="b-delete" data-bot-del="${escapeHtml(b.id)}"${b.isDefault ? ' disabled title="请先将其他 Bot 设为默认后再删除"' : ''}>删除</button>
          </div>
          <button class="primary-btn" id="h-save">保存修改</button>
        </div>`

      const cliForm = mountCliConfigForm(detailEl.querySelector('#h-cli-form'), {
        initialHarness: h,
        mode: 'bot',
      })
      const summaryEl = detailEl.querySelector('#h-bot-summary')
      const onSummaryUpdate = () => { if (summaryEl) summaryEl.textContent = formatSummary() }
      state.cliListeners.add(onSummaryUpdate)
      activeFormCleanup = () => {
        cliForm.cleanup()
        state.cliListeners.delete(onSummaryUpdate)
      }

      const roomBtn = detailEl.querySelector('#b-toggle-room')
      if (roomBtn && sp) {
        roomBtn.onclick = async () => {
          const next = inRoom ? sp.roster.filter(id => id !== b.id) : [...sp.roster, b.id]
          await api(`/api/spaces/${encodeURIComponent(sp.id)}/roster`, {
            method: 'PUT', body: JSON.stringify({ bots: next }),
          })
          await refreshWorkspace()
          renderSplit()
          showToast(inRoom ? `已将 ${b.name} 移出当前房间` : `已将 ${b.name} 加入当前房间`, 'info')
        }
      }
      const defBtn = detailEl.querySelector('#b-set-default')
      if (defBtn) {
        defBtn.onclick = async () => {
          try {
            await api('/api/config', { method: 'PUT', body: JSON.stringify({ default_bot: b.id }) })
            await refreshWorkspace()
            renderSplit()
            showToast(`已将 ${b.name} 设为全局默认 Bot`, 'info')
          } catch (err) { showToast(err.message) }
        }
      }
      detailEl.querySelector('#b-dream').onclick = async () => {
        await api('/api/dream', { method: 'POST', body: JSON.stringify({ botId: b.id, force: true }) })
        showToast(`已触发 ${b.name} 整理记忆`, 'info')
      }
      detailEl.querySelector('#b-delete').onclick = async () => {
        if (b.isDefault) return
        try {
          await api(`/api/bots/${encodeURIComponent(b.id)}`, { method: 'DELETE' })
          await refreshWorkspace()
          renderSplit()
          showToast(`已删除 Bot ${b.name}`, 'info')
        } catch (err) { showToast(err.message) }
      }
      detailEl.querySelector('#h-save').onclick = async () => {
        try {
          const nextName = detailEl.querySelector('#h-name').value.trim()
          let renameNote = ''
          if (nextName && nextName !== b.name) {
            const renamed = await api(`/api/bots/${encodeURIComponent(b.id)}/name`, {
              method: 'PUT',
              body: JSON.stringify({ name: nextName }),
            })
            if (renamed.mentionsInFiles?.length) {
              renameNote = `（提示：${renamed.mentionsInFiles.join(', ')} 仍包含旧名 "${renamed.oldName}"）`
            }
          }
          await api(`/api/bots/${encodeURIComponent(b.id)}/harness`, {
            method: 'PUT',
            body: JSON.stringify(cliForm.getHarness()),
          })
          await api(`/api/bots/${encodeURIComponent(b.id)}/profile`, {
            method: 'PUT',
            body: JSON.stringify({
              soul: detailEl.querySelector('#h-soul').value,
              taste: detailEl.querySelector('#h-taste').value,
            }),
          })
          hideModal()
          await refreshWorkspace()
          showToast(`已保存 ${nextName || b.name} 配置${renameNote}`, 'info', renameNote ? 5000 : 3200)
        } catch (err) { showToast(err.message) }
      }
    }

    navEl.addEventListener('click', e => {
      const pick = e.target.closest('[data-pick-bot]')?.dataset.pickBot
      if (pick) { selected = pick; renderSplit() }
    })
    renderSplit()
  }, { wide: true, flush: true })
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
    </div>`).join('') || '<div class="muted-text">暂无项目。</div>'

  showModal('项目', `
    ${listHtml}
    <hr class="md-hr" />
    <div class="form-grid">
      <div class="form-field full"><label>新项目名称</label><input id="np-id" placeholder="如 yaji" /></div>
      <div class="form-field full"><label>项目说明（project.md）</label><textarea id="np-desc" placeholder="跨目录长期项目目标与约束…"></textarea></div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="primary-btn" id="np-create">创建项目</button>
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
  const memoryModeLabels = {
    notify: '写入并通知（默认）',
    confirm: '写入前先询问',
    silent: '静默自动写入',
  }

  showModal('设置', `
    <div class="setting-row">
      <div>
        <div class="setting-title">外观主题</div>
        <div class="setting-desc">默认跟随操作系统亮暗色自动切换</div>
      </div>
      <div class="seg-control" id="cfg-theme-seg" data-testid="theme-seg">
        <button data-theme-pref="system" class="${state.themePref === 'system' ? 'active' : ''}">跟随系统</button>
        <button data-theme-pref="light" class="${state.themePref === 'light' ? 'active' : ''}">浅色</button>
        <button data-theme-pref="dark" class="${state.themePref === 'dark' ? 'active' : ''}">深色</button>
      </div>
    </div>
    <hr class="md-hr" />
    <div style="display:flex;flex-direction:column;gap:8px;">
      <div class="section-head">
        <div class="section-head-left">
          <div class="setting-title">本机 Agent CLI</div>
          <span class="section-badge" id="cfg-cli-count">检测中</span>
        </div>
        <button type="button" class="inline-link-btn" id="cfg-cli-refresh">↻ 刷新</button>
      </div>
      <div class="cli-catalog-card" id="cfg-cli-list" data-testid="settings-cli-list"></div>
      <div class="field-hint">
        Node ${escapeHtml(doc.node)} · ${escapeHtml(doc.home)} (${escapeHtml(doc.channel)})
        ${doc.errors.length ? `<div style="color:var(--danger);margin-top:2px;">${escapeHtml(doc.errors.join(' | '))}</div>` : ''}
      </div>
    </div>
    <hr class="md-hr" />
    <div class="form-grid cols-3">
      <div class="form-field">
        <label>记忆写入模式</label>
        <select id="cfg-mem">
          ${['notify', 'confirm', 'silent'].map(m => `<option value="${m}"${cfg.memory_mode === m ? ' selected' : ''}>${memoryModeLabels[m]}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label>自动接力上限</label>
        <input id="cfg-turns" type="number" min="0" value="${cfg.max_auto_turns}" />
      </div>
      <div class="form-field">
        <label>定期整理（小时，0 关）</label>
        <input id="cfg-dream" type="number" min="0" value="${cfg.dream_interval_hours}" />
      </div>
    </div>
    <div class="router-card">
      <div class="setting-row" style="padding:0;">
        <div>
          <div class="setting-title">群聊智能路由</div>
          <div class="setting-desc">未 @ 点名时自动选出最合适的成员回复</div>
        </div>
        <select id="cfg-r-on" style="width:auto;min-width:152px;padding:5px 9px;border-radius:7px;background:var(--bg-surface);border:1px solid var(--border);color:var(--text-0);font-size:12.5px;">
          <option value="false"${!r.enabled ? ' selected' : ''}>关闭（广播模式）</option>
          <option value="true"${r.enabled ? ' selected' : ''}>开启（智能选人）</option>
        </select>
      </div>
      <div id="cfg-router-form" class="${r.enabled || r.adapter ? '' : 'hidden'}" style="display:flex;flex-direction:column;gap:10px;"></div>
    </div>
    <div class="row-actions" style="justify-content:flex-end;">
      <button class="secondary-btn" id="cfg-cancel">取消</button>
      <button class="primary-btn" id="cfg-save">保存配置</button>
    </div>`, body => {
    const cliListEl = body.querySelector('#cfg-cli-list')
    const cliCountEl = body.querySelector('#cfg-cli-count')
    const cliRefreshBtn = body.querySelector('#cfg-cli-refresh')
    const routerOnSel = body.querySelector('#cfg-r-on')
    const routerHost = body.querySelector('#cfg-router-form')

    function renderCliList() {
      const list = state.cliCatalog.length
        ? state.cliCatalog
        : Object.entries(doc.clis).map(([id, installed]) => ({
          id, name: cliFriendlyName({ adapter: id }), command: id, installed, probed: false, models: [],
        }))
      const installed = list.filter(c => c.installed)
      const missing = list.filter(c => !c.installed)
      cliCountEl.textContent = `${installed.length} 已检测`
      cliRefreshBtn.disabled = state.cliCatalogLoading
      cliRefreshBtn.textContent = state.cliCatalogLoading ? '探测中…' : '↻ 刷新'

      const renderRow = c => {
        let meta = ''
        if (!c.installed) {
          meta = '本机未检测到此命令'
        } else if (state.cliCatalogLoading && !c.probed) {
          meta = '正在读取可用模型与选项…'
        } else if (c.probeError) {
          meta = `已安装 · 选项探测未完成`
        } else {
          const parts = []
          if (c.models?.length) parts.push(`${c.models.length} 个模型`)
          if (c.defaultModelLabel) parts.push(`默认 ${c.defaultModelLabel}`)
          meta = parts.join(' · ') || '已就绪'
        }
        return `
          <div class="cli-row${c.installed ? '' : ' uninstalled'}">
            <div class="cli-row-main">
              <div class="cli-row-name">${escapeHtml(c.name)} <span class="cli-row-cmd">${escapeHtml(c.command)}</span></div>
              <div class="cli-row-meta">${escapeHtml(meta)}</div>
            </div>
            <span class="cli-status-pill${c.installed ? '' : ' off'}">
              <span class="cli-status-dot"></span>
              ${c.installed ? '已就绪' : '未安装'}
            </span>
          </div>`
      }
      cliListEl.innerHTML = [...installed, ...missing].map(renderRow).join('')
    }

    const onCatalogUpdate = () => renderCliList()
    state.cliListeners.add(onCatalogUpdate)
    state.modalCleanups.push(() => state.cliListeners.delete(onCatalogUpdate))
    cliRefreshBtn.onclick = () => void ensureCliCatalog({ refresh: true })
    renderCliList()
    if (!state.cliCatalogLoaded) void ensureCliCatalog()

    let routerForm = null
    function ensureRouterForm() {
      if (routerForm) return routerForm
      const initial = r.adapter
        ? r
        : (() => {
          const defCli = defaultInstalledCliId()
          return {
            adapter: defCli === 'agy' ? 'acp' : defCli,
            command: defCli === 'agy' ? 'agy' : undefined,
            model: '',
            effort: 'low',
          }
        })()
      routerForm = mountCliConfigForm(routerHost, {
        initialHarness: initial,
        mode: 'router',
        autoSelectInstalled: !r.adapter,
        timeoutMs: r.timeout_ms ?? ws.defaultRouteTimeout,
        defaultTimeoutMs: ws.defaultRouteTimeout,
      })
      return routerForm
    }

    if (r.enabled || r.adapter) ensureRouterForm()
    routerOnSel.addEventListener('change', () => {
      const enabled = routerOnSel.value === 'true'
      routerHost.classList.toggle('hidden', !enabled)
      if (enabled) ensureRouterForm()
    })

    body.querySelector('#cfg-theme-seg').addEventListener('click', e => {
      const btn = e.target.closest('[data-theme-pref]')
      if (!btn) return
      const pref = btn.dataset.themePref
      applyTheme(pref, { persist: true })
      for (const b of body.querySelectorAll('[data-theme-pref]')) {
        b.classList.toggle('active', b.dataset.themePref === pref)
      }
    })
    body.querySelector('#cfg-cancel').onclick = hideModal
    body.querySelector('#cfg-save').onclick = async () => {
      try {
        const enabled = routerOnSel.value === 'true'
        const payload = {
          memory_mode: body.querySelector('#cfg-mem').value,
          max_auto_turns: Number(body.querySelector('#cfg-turns').value),
          dream_interval_hours: Number(body.querySelector('#cfg-dream').value),
        }
        if (enabled || routerForm || cfg.router) {
          const form = ensureRouterForm()
          const h = form.getHarness()
          const rawTimeout = form.getTimeoutRaw()
          const timeoutVal = rawTimeout ? Number(rawTimeout) : undefined
          payload.router = {
            enabled,
            adapter: h.adapter,
            command: h.command,
            model: h.model,
            effort: h.effort,
            extra_args: h.extra_args,
            timeout_ms: timeoutVal,
          }
        }
        await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) })
        hideModal()
        await refreshWorkspace()
        showToast('配置已保存', 'info')
      } catch (err) { showToast(err.message) }
    }
  })
}

function openPurgeSpaceModal(sp) {
  showModal('清空并删除雅集数据', `
    <div class="confirm-warning">
      确认永久删除目录「${escapeHtml(sp.name)}」在雅集中的全部数据吗？此操作不可撤销，删除后记录将无法找回。
    </div>
    <div class="confirm-path">${escapeHtml(sp.cwd)}</div>
    <div class="confirm-section">
      <div class="confirm-section-title">将会永久删除（无法恢复）：</div>
      <ul class="confirm-list">
        <li>该目录的全部聊天记录与媒体附件</li>
        <li>该目录的驻场 Bot 阵容、活会话与项目归属</li>
      </ul>
    </div>
    <div class="confirm-section">
      <div class="confirm-section-title">不会受影响：</div>
      <ul class="confirm-list">
        <li><strong>不会删除本地文件夹本身</strong>及目录内的任何代码与文件</li>
        <li>不会删除全局 Bot 配置（SOUL / taste）与共享项目记忆</li>
      </ul>
    </div>
    <div class="row-actions" style="justify-content:flex-end;margin-top:4px;">
      <button class="secondary-btn" id="purge-cancel" data-testid="btn-cancel-purge-space">取消</button>
      <button class="danger-btn" id="purge-confirm" data-testid="btn-confirm-purge-space">确认永久删除</button>
    </div>`, body => {
    body.querySelector('#purge-cancel').onclick = hideModal
    body.querySelector('#purge-confirm').onclick = async () => {
      try {
        await api(`/api/spaces/${encodeURIComponent(sp.id)}`, { method: 'DELETE' })
        state.draftsBySpace.delete(sp.id)
        hideModal()
        await refreshWorkspace()
        showToast(`已永久删除「${sp.name}」的雅集数据`, 'info', 3000)
      } catch (err) { showToast(err.message) }
    }
  })
}

function openQuickSwitchModal() {
  const spaces = state.workspace?.spaces ?? []
  showModal('快速切换空间', `
    <input id="qs-input" class="text-input full-width" placeholder="按名称、路径或项目过滤…" />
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
            <div style="font-weight:600">${escapeHtml(s.isLounge ? '茶室' : s.name)}</div>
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
  showModal(`新建项目文件 · ${sp.project}`, `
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
  const existing = state.workspace?.spaces.find(s => s.isLounge)
  if (existing && existing.roster?.length) {
    await selectSpace(existing.id)
    return
  }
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
    const harness = state.onboardingCliForm?.getHarness() ?? {
      adapter: 'acp',
      command: 'agy',
      model: '',
      permission: 'full',
      extra_args: ['acp', '--stdio', '--dangerously-skip-permissions'],
    }
    await api('/api/init', {
      method: 'POST',
      body: JSON.stringify({
        name: $('ob-name').value.trim() || 'muse',
        harness,
      }),
    })
    await refreshWorkspace()
    showToast('默认 Bot 初始化完成', 'info', 2500)
  } catch (err) {
    showToast(err.message)
  }
}

function wireEvents() {
  // System dark/light live updates
  systemDarkMedia.addEventListener('change', () => {
    if (state.themePref === 'system') applyTheme('system')
  })

  // Fixed-bound sidebar dragging [200px..360px]
  const splitter = $('sidebar-splitter')
  let draggingSidebar = false
  splitter.addEventListener('mousedown', e => {
    e.preventDefault()
    draggingSidebar = true
    splitter.classList.add('dragging')
    document.body.style.cursor = 'col-resize'
  })
  window.addEventListener('mousemove', e => {
    if (!draggingSidebar) return
    state.sidebarWidth = Math.round(Math.min(MAX_SIDEBAR_PX, Math.max(MIN_SIDEBAR_PX, e.clientX)))
    applySidebarLayout()
  })
  window.addEventListener('mouseup', () => {
    if (!draggingSidebar) return
    draggingSidebar = false
    splitter.classList.remove('dragging')
    document.body.style.cursor = ''
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(state.sidebarWidth)) } catch {}
  })
  window.addEventListener('resize', () => applySidebarLayout())

  // Re-measure single-line roster whenever available width changes
  new ResizeObserver(() => renderRoster()).observe($('roster-bar'))

  $('btn-collapse-left').onclick = () => setSidebarCollapsed(true)
  $('btn-expand-left').onclick = () => setSidebarCollapsed(false)

  $('ob-submit').onclick = () => void submitOnboarding()
  $('ob-redetect').onclick = async () => {
    await Promise.all([refreshWorkspace(), ensureCliCatalog({ refresh: true })])
    showToast('已重新检测本机 CLI 环境', 'info', 2000)
  }
  $('btn-lounge').onclick = openLounge
  $('cta-lounge').onclick = openLounge
  $('btn-open-dir').onclick = openDirectory
  $('cta-open-dir').onclick = openDirectory

  // Sidebar clicks & right-click context menu
  $('space-tree').addEventListener('click', async e => {
    const groupKey = e.target.closest('[data-toggle-group]')?.dataset.toggleGroup
    if (groupKey) {
      if (state.collapsedGroups.has(groupKey)) state.collapsedGroups.delete(groupKey)
      else state.collapsedGroups.add(groupKey)
      return renderSidebar()
    }
    const sid = e.target.closest('[data-space-id]')?.dataset.spaceId
    if (sid) await selectSpace(sid)
  })
  $('space-tree').addEventListener('contextmenu', e => {
    const item = e.target.closest('[data-space-id]')
    if (!item) return
    e.preventDefault()
    closePopovers()
    openSpaceContextMenu(item.dataset.spaceId, e.clientX, e.clientY)
  })
  $('space-ctx-menu').addEventListener('click', async e => {
    const btn = e.target.closest('[data-ctx-space]')
    if (!btn) return
    const sid = btn.dataset.ctxSpace
    const sp = state.workspace?.spaces.find(s => s.id === sid)
    closePopovers()
    if (!sp) return
    if ('ctxProj' in btn.dataset) {
      await api(`/api/spaces/${encodeURIComponent(sid)}/project`, {
        method: 'PUT',
        body: JSON.stringify({ project: btn.dataset.ctxProj || null }),
      })
      await refreshWorkspace()
      showToast(btn.dataset.ctxProj ? `已归属到项目「${btn.dataset.ctxProj}」` : '已取消项目归属', 'info', 2200)
    } else if (btn.dataset.ctxAct === 'copy') {
      navigator.clipboard?.writeText(sp.cwd).catch(() => {})
      showToast('路径已复制', 'info', 1800)
    } else if (btn.dataset.ctxAct === 'reveal') {
      void desktop?.revealPath?.(sp.cwd)
    } else if (btn.dataset.ctxAct === 'hide') {
      try {
        await api(`/api/spaces/${encodeURIComponent(sid)}/hidden`, {
          method: 'PUT',
          body: JSON.stringify({ hidden: true }),
        })
        state.draftsBySpace.delete(sid)
        await refreshWorkspace()
        showToast(`已从列表移除「${sp.name}」，记录与配置已保留，重新打开该目录即可恢复`, 'info', 3500)
      } catch (err) { showToast(err.message) }
    } else if (btn.dataset.ctxAct === 'purge') {
      openPurgeSpaceModal(sp)
    }
  })

  for (const btn of document.querySelectorAll('.footer-nav-btn')) {
    btn.onclick = () => {
      closePopovers()
      if (btn.dataset.modal === 'bots') openBotsModal()
      else if (btn.dataset.modal === 'projects') openProjectsModal()
      else if (btn.dataset.modal === 'settings') void openSettingsModal()
    }
  }

  // Topbar path button: clean hover, click -> copy + "路径已复制"
  $('btn-space-path').onclick = e => {
    const p = e.currentTarget.dataset.path
    if (!p) return
    if (e.altKey) return void desktop?.revealPath?.(p)
    navigator.clipboard?.writeText(p).catch(() => {})
    showToast('路径已复制', 'info', 1800)
  }
  $('btn-space-path').oncontextmenu = e => {
    e.preventDefault()
    const p = e.currentTarget.dataset.path
    if (p) void desktop?.revealPath?.(p)
  }

  // Topbar More popover
  $('btn-more').onclick = e => {
    e.stopPropagation()
    $('space-ctx-menu').classList.add('hidden')
    $('msg-ctx-menu').classList.add('hidden')
    $('more-menu').classList.toggle('hidden')
  }
  document.addEventListener('click', e => {
    if (!e.target.closest('#more-menu') && !e.target.closest('#btn-more')) {
      $('more-menu').classList.add('hidden')
    }
    if (!e.target.closest('#space-ctx-menu')) {
      $('space-ctx-menu').classList.add('hidden')
    }
    if (!e.target.closest('#msg-ctx-menu')) {
      $('msg-ctx-menu').classList.add('hidden')
    }
  })

  // Message right-click context menu
  $('message-list').addEventListener('contextmenu', e => {
    if (e.target.closest('textarea, input')) return
    const row = e.target.closest('[data-seq]')
    if (!row) return
    const seq = Number(row.dataset.seq)
    const msg = state.messages.find(m => m.seq === seq)
    if (!msg || msg.deleted || msg.from === 'system') return
    e.preventDefault()
    closePopovers()
    openMessageContextMenu(seq, e.clientX, e.clientY)
  })
  $('msg-ctx-menu').addEventListener('click', async e => {
    const btn = e.target.closest('[data-msg-ctx-act]')
    if (!btn || btn.disabled) return
    const act = btn.dataset.msgCtxAct
    const seq = Number(btn.dataset.msgCtxSeq)
    const msg = state.messages.find(m => m.seq === seq)
    closePopovers()
    if (!msg) return
    if (act === 'copy-sel') {
      navigator.clipboard?.writeText(state.ctxSelectionText || '').catch(() => {})
      showToast('已复制选中内容', 'info', 1600)
    } else if (act === 'copy-text') {
      navigator.clipboard?.writeText(msg.text || '').catch(() => {})
      showToast('已复制消息内容', 'info', 1600)
    } else if (act === 'copy-seq') {
      navigator.clipboard?.writeText(`#${seq}`).catch(() => {})
      showToast(`已复制 #${seq}`, 'info', 1600)
    } else if (act === 'delete') {
      await deleteMessage(seq)
    }
  })

  // Topbar Roster bar: click bot pill -> unified Bots Modal; click +N / 收起 -> toggle; click + Bot -> add modal
  $('roster-bar').addEventListener('click', e => {
    const sp = currentSpace()
    if (!sp) return
    if (e.target.closest('#btn-add-roster')) return openAddRosterModal()
    if (e.target.closest('#btn-roster-toggle')) {
      state.rosterExpanded = !state.rosterExpanded
      return renderRoster()
    }
    const botId = e.target.closest('[data-open-bot]')?.dataset.openBot
    if (botId) openBotsModal(botId)
  })

  $('btn-router-toggle').onclick = async () => {
    const r = state.workspace?.config.router
    if (!r?.adapter) {
      showToast('请先在「设置」中配置路由适配器后再开启智能路由')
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
    closePopovers()
    const sp = currentSpace()
    if (!sp) return
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/reset`, { method: 'POST', body: JSON.stringify({ fresh: true }) })
    showToast('已开启新话题，历史记录保留完整', 'info', 2500)
  }

  $('btn-reset').onclick = async () => {
    closePopovers()
    const sp = currentSpace()
    if (!sp) return
    await api(`/api/spaces/${encodeURIComponent(sp.id)}/reset`, { method: 'POST', body: JSON.stringify({ fresh: false }) })
    showToast('已重置会话，下次将携带近期交接上下文', 'info', 2500)
  }

  $('btn-compact').onclick = async () => {
    closePopovers()
    const sp = currentSpace()
    if (!sp) return
    try {
      const res = await api(`/api/spaces/${encodeURIComponent(sp.id)}/compact`, { method: 'POST', body: JSON.stringify({}) })
      showToast(`会话已压缩：${res.summary}`, 'info', 3000)
    } catch (err) { showToast(err.message) }
  }

  $('btn-dream').onclick = async () => {
    closePopovers()
    try {
      await api('/api/dream', { method: 'POST', body: JSON.stringify({ force: true }) })
      showToast('已触发 Bot 整理记忆', 'info', 2500)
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

  // Message stream & live area delegation
  const chatStage = $('chat-scroll')
  chatStage.addEventListener('input', e => {
    const ta = e.target.closest('[data-edit-input]')
    if (ta) autoResizeEditInput(ta)
  })
  chatStage.addEventListener('keydown', e => {
    const ta = e.target.closest('[data-edit-input]')
    if (!ta) return
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      cancelEditMessage()
      return
    }
    if ((e.key === 'Enter' && !e.shiftKey) || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
      e.preventDefault()
      void saveEditedMessage(Number(ta.dataset.editInput))
    }
  })
  chatStage.addEventListener('click', async e => {
    const editSeq = e.target.closest('[data-edit-msg]')?.dataset.editMsg
    if (editSeq) {
      e.stopPropagation()
      startEditMessage(Number(editSeq))
      return
    }
    if (e.target.closest('[data-cancel-edit]')) {
      e.stopPropagation()
      cancelEditMessage()
      return
    }
    const saveSeq = e.target.closest('[data-save-edit]')?.dataset.saveEdit
    if (saveSeq) {
      e.stopPropagation()
      await saveEditedMessage(Number(saveSeq))
      return
    }
    const copySeq = e.target.closest('[data-copy-seq]')?.dataset.copySeq
    if (copySeq) {
      e.stopPropagation()
      navigator.clipboard?.writeText(copySeq).catch(() => {})
      showToast(`已复制 ${copySeq}`, 'info', 1600)
      return
    }
    const toggleFold = e.target.closest('[data-toggle-fold]')?.dataset.toggleFold
    if (toggleFold) {
      const seq = Number(toggleFold)
      const msg = state.messages.find(m => m.seq === seq)
      const sp = currentSpace()
      const node = e.target.closest('[data-seq]')
      if (msg && sp && node) {
        state.botFoldOverrides.set(seq, !isBotMessageCollapsed(msg))
        node.outerHTML = renderMessageHtml(msg, sp, sp.roster.length <= 1)
      }
      return
    }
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
    saveCurrentDraft()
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
      saveCurrentDraft()
    }
  }
  $('btn-attach').onclick = async () => {
    const paths = await desktop?.pickAttachments?.()
    if (!paths?.length) return
    for (const p of paths) state.pendingAttachments.push({ path: p, name: p.split(/[\\/]/).pop() || p })
    renderPendingAttachments()
    saveCurrentDraft()
  }
  $('btn-send').onclick = () => void sendDraft({ interrupt: false })
  $('btn-interrupt').onclick = () => void sendDraft({ interrupt: true })
  $('btn-stop').onclick = async () => {
    if (!state.selectedSpaceId) return
    await api(`/api/spaces/${encodeURIComponent(state.selectedSpaceId)}/stop`, { method: 'POST', body: JSON.stringify({}) })
  }

  // Drag-and-drop attachments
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
      closePopovers()
      if (state.editingSeq !== null) cancelEditMessage()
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
  desktop?.onShortcut?.('shortcut:toggle-sidebar', () => {
    if (state.workspace?.initialized) setSidebarCollapsed(!state.sidebarCollapsed)
  })
  desktop?.onShortcut?.('yaji:focus-space', sid => { if (state.workspace?.initialized && sid) void selectSpace(sid) })
}

async function boot() {
  if (desktop?.platform) document.body.dataset.platform = desktop.platform
  applyTheme(state.themePref)
  applySidebarLayout()
  state.conn = await desktop.getConnection()
  if (state.conn?.platform) document.body.dataset.platform = state.conn.platform
  wireEvents()
  await refreshWorkspace()
  void ensureCliCatalog()
  void startEventStream()
}

void boot()
