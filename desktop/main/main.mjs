import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, Notification, shell } from 'electron'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../..')
const cliPath = join(repoRoot, 'src/cli.ts')

const isDev = process.argv.includes('--dev') || process.env.YAJI_CHANNEL === 'dev'
const nodeBin = process.env.YAJI_NODE_BIN || 'node'

if (isDev && !process.env.YAJI_DESKTOP_USER_DATA) app.setName('Yaji Dev')
if (process.env.YAJI_DESKTOP_USER_DATA) {
  app.setPath('userData', process.env.YAJI_DESKTOP_USER_DATA)
} else if (isDev) {
  app.setPath('userData', join(app.getPath('appData'), 'yaji-desktop-dev'))
}

let mainWindow = null
let serverChild = null
let connection = null
let shuttingDown = false

function resolveMergedPath() {
  const existing = (process.env.PATH || '').split(delimiter).filter(Boolean)
  if (process.platform === 'win32') return process.env.PATH
  const extra = []
  try {
    const shellBin = process.env.SHELL || '/bin/zsh'
    const res = spawnSync(shellBin, ['-lc', 'printf "%s" "$PATH"'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (res.status === 0 && res.stdout) {
      extra.push(...res.stdout.split(delimiter).filter(Boolean))
    }
  } catch {
    // Fallback to common user/Homebrew binary paths below.
  }
  extra.push(join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin')
  const seen = new Set()
  const merged = []
  for (const entry of [...existing, ...extra]) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    merged.push(entry)
  }
  return merged.join(delimiter)
}

function spawnEngine() {
  return new Promise((resolveReady, rejectReady) => {
    const token = randomBytes(24).toString('hex')
    const args = [cliPath, 'serve', '--token', token]
    if (isDev) args.push('--dev')
    const mergedPath = resolveMergedPath()
    const env = {
      ...process.env,
      ...(mergedPath ? { PATH: mergedPath } : {}),
      YAJI_SUPERVISED: '0',
      ...(isDev ? { YAJI_CHANNEL: 'dev' } : {}),
    }
    const child = spawn(nodeBin, args, { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
    serverChild = child
    let settled = false
    let stderr = ''
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        rejectReady(new Error(`Yaji engine startup timed out.\n${stderr}`))
      }
    }, 15_000)

    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (settled) return
      try {
        const parsed = JSON.parse(line)
        if (parsed?.url && parsed?.token) {
          settled = true
          clearTimeout(timer)
          resolveReady(parsed)
        }
      } catch {
        // Ignore non-JSON preamble lines.
      }
    })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-4096)
    })
    child.once('error', err => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        rejectReady(err)
      }
    })
    child.once('exit', (code, signal) => {
      serverChild = null
      if (!settled) {
        settled = true
        clearTimeout(timer)
        rejectReady(new Error(`Yaji engine exited early (${signal ?? code}).\n${stderr}`))
      }
    })
  })
}

async function stopEngine() {
  const child = serverChild
  if (!child || child.exitCode !== null) return
  serverChild = null
  const exited = new Promise(done => child.once('close', done))
  try { child.kill('SIGTERM') } catch {}
  const killer = setTimeout(() => {
    try { child.kill('SIGKILL') } catch {}
  }, 3000)
  try { await exited } finally { clearTimeout(killer) }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 940,
    minHeight: 620,
    title: connection?.channel === 'dev' ? '雅集 Yaji [dev]' : '雅集 Yaji',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d21' : '#faf9f6',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 14 } : undefined,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.loadFile(join(__dirname, '../renderer/index.html'))
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  mainWindow = win
  return win
}

function buildMenu() {
  const send = channel => () => mainWindow?.webContents.send(channel)
  const template = [
    ...(process.platform === 'darwin' ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open Directory…', accelerator: 'CmdOrCtrl+O', click: send('shortcut:open-dir') },
        { label: 'Quick Switch Space', accelerator: 'CmdOrCtrl+K', click: send('shortcut:quick-switch') },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: send('shortcut:toggle-sidebar') },
        { label: 'Toggle Inspector Panel', accelerator: 'CmdOrCtrl+\\', click: send('shortcut:toggle-drawer') },
        { type: 'separator' },
        { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function registerIpc() {
  ipcMain.handle('yaji:connection', () => ({ ...connection, platform: process.platform }))
  ipcMain.handle('yaji:set-theme', (_e, source) => {
    if (source === 'system' || source === 'light' || source === 'dark') {
      nativeTheme.themeSource = source
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1b1d21' : '#faf9f6')
      }
    }
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  })
  ipcMain.handle('yaji:open-directory', async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择工作目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    return res.canceled ? null : res.filePaths[0] ?? null
  })
  ipcMain.handle('yaji:pick-attachments', async () => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择附件',
      properties: ['openFile', 'multiSelections'],
    })
    return res.canceled ? [] : res.filePaths
  })
  ipcMain.handle('yaji:reveal-path', async (_e, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath) return false
    if (!existsSync(targetPath)) return false
    shell.showItemInFolder(targetPath)
    return true
  })
  ipcMain.handle('yaji:open-target', async (_e, target) => {
    if (typeof target !== 'string' || !target) return false
    if (/^https?:\/\//i.test(target)) {
      await shell.openExternal(target)
      return true
    }
    if (/^file:\/\//i.test(target)) {
      try {
        const clean = fileURLToPath(target.split('#')[0])
        if (existsSync(clean)) {
          shell.showItemInFolder(clean)
          return true
        }
      } catch {}
    }
    if (existsSync(target)) {
      const err = await shell.openPath(target)
      return !err
    }
    return false
  })
  ipcMain.handle('yaji:notify', (_e, { title, body, spaceId }) => {
    if (!Notification.isSupported() || mainWindow?.isFocused()) return false
    const note = new Notification({ title: title || '雅集 Yaji', body: body || '' })
    note.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
        if (spaceId) mainWindow.webContents.send('yaji:focus-space', spaceId)
      }
    })
    note.show()
    return true
  })
}

async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  await stopEngine()
}

app.whenReady().then(async () => {
  try {
    connection = await spawnEngine()
    registerIpc()
    buildMenu()
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  } catch (error) {
    dialog.showErrorBox('Yaji 启动失败', error instanceof Error ? error.message : String(error))
    await shutdown()
    app.exit(1)
  }
})

app.on('before-quit', event => {
  if (serverChild && !shuttingDown) {
    event.preventDefault()
    void shutdown().finally(() => app.exit(0))
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || process.env.YAJI_TEST_EXIT_ON_CLOSE === '1') {
    app.quit()
  }
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    void shutdown().finally(() => app.exit(0))
  })
}
