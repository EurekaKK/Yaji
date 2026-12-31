import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'
import { Store } from '../../src/core/store.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(__dirname, '..')
const repoRoot = resolve(desktopDir, '..')
const cliPath = join(repoRoot, 'src/cli.ts')

function log(label, msg) {
  console.log(`  \x1b[32m${label.padEnd(10)}\x1b[0m ${msg}`)
}

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'yaji-desktop-e2e-'))
  const home = join(root, 'home')
  const workDir = join(root, 'app-repo')
  const otherDir = join(root, 'docs-repo')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })

  // Seed isolated YAJI_HOME with scripted bots so tests run deterministically in seconds.
  const store = new Store(home)
  store.setUser('# User\n- Prefers concise answers.\n')
  const coderScript = join(root, 'coder.json')
  const reviewerScript = join(root, 'reviewer.json')
  const tastePath = join(store.botDir('coder'), 'taste.md')
  writeFileSync(coderScript, JSON.stringify([
    {
      match: 'hello desktop',
      chunks: ["[[to: human]]\n## Ready\nSummary:\n| Key | Val |\n| --- | --- |\n| ok | yes |\n\n```ts\nimport { x } from 'node:http'\nconst ok = \"const return true\"\n```"],
      delayMs: 35,
      write: { [tastePath]: '- Always verify in Electron.\n' },
      reply: "[[to: human]]\n## Ready\nSummary:\n| Key | Val |\n| --- | --- |\n| ok | yes |\n\n```ts\nimport { x } from 'node:http'\nconst ok = \"const return true\"\n```",
    },
    { match: 'slow task', chunks: ['working slowly…'], delayMs: 2500, reply: '[[to: human]]\nabandoned' },
    { match: 'Interrupted in-flight turn', reply: '[[to: human]]\nResumed after interrupt.' },
    { match: 'external cli ping', reply: '[[to: human]]\nSynced from CLI.' },
    { match: 'check image', reply: '[[to: human]]\nSaw {attachments}' },
    { match: 'after new', reply: '[[to: human]]\nFresh topic reply.' },
    { match: '', reply: 'NO_REPLY' },
  ]))
  writeFileSync(reviewerScript, JSON.stringify([
    { match: '', reply: 'NO_REPLY' },
  ]))
  store.createBot('coder', { adapter: 'scripted', model: 'v1', extra_args: ['--script', coderScript] }, 'Implement features.')
  store.createBot('reviewer', { adapter: 'scripted', model: 'v1', extra_args: ['--script', reviewerScript] }, 'Review changes.')
  store.createProject('atlas', '# Atlas Project\nShared architecture.')
  const workSpace = store.ensureSpace(workDir)
  const otherSpace = store.ensureSpace(otherDir)
  store.linkProject(workSpace, 'atlas')
  store.setRoster(workSpace, ['coder'])
  store.setRoster(otherSpace, ['reviewer'])

  const launchEnv = {
    ...process.env,
    YAJI_HOME: home,
    YAJI_NODE_BIN: process.execPath,
    YAJI_TEST_EXIT_ON_CLOSE: '1',
    YAJI_DREAM_DELAY_MS: '600000',
  }

  let app
  let enginePid = 0
  try {
    console.log('\n━━ 雅集 Desktop  /  Electron Real Window E2E ━━━━━━━━━━━━━━━━━━')
    app = await electron.launch({
      args: [desktopDir],
      cwd: desktopDir,
      env: launchEnv,
    })
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')

    // Capture engine PID from main process to verify clean shutdown later.
    enginePid = await app.evaluate(({ BrowserWindow }) => {
      return BrowserWindow.getAllWindows().length
    })
    assert(enginePid >= 1, 'Expected Electron window')

    // 1. Multi-space sidebar grouped by Project + Lounge button.
    await win.getByTestId('space-item-app-repo').waitFor({ state: 'visible', timeout: 10_000 })
    await win.getByTestId('space-item-docs-repo').waitFor({ state: 'visible' })
    const treeText = await win.getByTestId('space-tree').textContent()
    assert(treeText?.includes('Project · atlas'), 'Expected Project · atlas grouping')
    await win.getByTestId('space-item-app-repo').click()
    await win.getByTestId('btn-lounge').click()
    await win.locator('#space-title', { hasText: '茶室 Lounge' }).waitFor({ state: 'visible' })
    await win.getByTestId('space-item-app-repo').click()
    await win.locator('#space-title', { hasText: 'app-repo' }).waitFor({ state: 'visible' })
    log('✓ sidebar', 'Multi-space Project grouping, Lounge init and space switching')

    // 2. Chat streaming, Markdown rendering (quotes + table without blank line), memory_changed diff card & pasted image attachment.
    await win.getByTestId('composer-input').fill('hello desktop')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-card.bot code', { hasText: "'node:http'" }).waitFor({ state: 'visible', timeout: 8000 })
    const codeText = await win.locator('.msg-card.bot pre code').first().textContent()
    assert(codeText?.includes("'node:http'") && !codeText.includes('&#39;'), `Broken code highlight: ${codeText}`)
    const strCount = await win.locator('.msg-card.bot pre code .tok-str').count()
    assert.equal(strCount, 2, 'Expected both single-quoted and double-quoted strings highlighted as tok-str')
    assert.equal(await win.locator('.msg-card.bot table.md-table').count(), 1, 'Expected table parsed directly after paragraph')
    await win.getByTestId('memory-diff-card').waitFor({ state: 'visible', timeout: 5000 })

    // Simulate clipboard image paste into composer & verify inline thumbnail renders.
    const tinyPngB64 = readFileSync(join(repoRoot, 'e2e/fixtures/tiny.png')).toString('base64')
    await win.evaluate(b64 => {
      const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
      const file = new File([bin], 'clip.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      document.getElementById('composer-input').dispatchEvent(ev)
    }, tinyPngB64)
    await win.getByTestId('pending-attachments').locator('.pending-chip', { hasText: 'clip.png' }).waitFor({ state: 'visible' })
    await win.getByTestId('composer-input').fill('check image')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-card.human img.attach-img').waitFor({ state: 'visible', timeout: 8000 })
    await win.locator('.msg-card.bot', { hasText: 'Saw ' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ chat', 'Streaming reply, syntax-highlighted Markdown, pasted image preview and memory_changed diff card')

    // 3. Interrupt (/now) while busy.
    await win.getByTestId('composer-input').fill('slow task')
    await win.getByTestId('btn-send').click()
    await win.getByTestId('btn-interrupt').waitFor({ state: 'visible', timeout: 5000 })
    await win.getByTestId('composer-input').fill('urgent redirect')
    await win.getByTestId('btn-interrupt').click()
    await win.locator('.msg-card.bot', { hasText: 'Resumed after interrupt.' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ /now', 'Mid-turn interrupt button aborts in-flight work and resumes with anchor')

    // 4. Roster hot-switch (1-on-1 → group) + Global Harness edit + Smart Router toggle + /new.
    await win.getByTestId('btn-add-roster').click()
    await win.locator('[data-add-bot="reviewer"]').click()
    await win.getByTestId('roster-pill-reviewer').waitFor({ state: 'visible' })
    assert.deepEqual(store.getRoster(workSpace), ['coder', 'reviewer'])
    await win.locator('[data-edit-bot="reviewer"]').click()
    await win.locator('#h-model').fill('v2')
    await win.locator('#h-save').click()
    await win.locator('.bot-pill-model', { hasText: 'scripted/v2' }).waitFor({ state: 'visible' })
    assert.equal(store.getHarness('reviewer').model, 'v2')
    // Configure router via Settings modal: verify invalid timeout toast floats ABOVE modal, then save & verify disable.
    await win.getByTestId('nav-settings').click()
    await win.locator('#cfg-r-adapter').selectOption('scripted')
    await win.locator('#cfg-r-on').selectOption('true')
    await win.locator('#cfg-r-timeout').fill('0')
    await win.locator('#cfg-save').click()
    await win.locator('#toast-bar', { hasText: 'positive integer' }).waitFor({ state: 'visible', timeout: 5000 })
    const toastAboveModal = await win.evaluate(() => {
      const toast = document.getElementById('toast-bar')
      const r = toast.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return hit === toast || toast.contains(hit)
    })
    assert(toastAboveModal, 'Expected toast-bar to float above modal-backdrop')
    await win.locator('#cfg-r-timeout').fill('10000')
    await win.locator('#cfg-save').click()
    await win.getByTestId('modal-backdrop').waitFor({ state: 'hidden', timeout: 5000 })
    await win.locator('[data-testid="btn-router-toggle"]', { hasText: 'router:on' }).waitFor({ state: 'visible', timeout: 5000 })
    assert.equal(store.getConfig().router?.enabled, true)
    await win.getByTestId('btn-new-topic').click()
    await win.locator('#toast-bar', { hasText: '新话题' }).waitFor({ state: 'visible' })
    assert(store.getSessions(workSpace).fresh?.coder, 'Expected fresh anchor from /new')
    log('✓ controls', 'Roster hot-switch, Global Harness edit, Smart Router and /new persisted to YAJI_HOME')

    // 5. Right inspector drawer: pure-text memory editing + /explain preview.
    await win.getByTestId('btn-toggle-drawer').click()
    await win.getByTestId('drawer').waitFor({ state: 'visible' })
    await win.getByTestId('memory-file-select').selectOption('bots/coder/taste.md')
    await win.getByTestId('memory-editor').fill('- Always verify in Electron.\n- Edited from drawer.\n')
    await win.getByTestId('btn-memory-save').click()
    await win.locator('#memory-save-state', { hasText: '已保存' }).waitFor({ state: 'visible', timeout: 5000 })
    assert(readFileSync(tastePath, 'utf8').includes('Edited from drawer.'))

    await win.getByTestId('tab-explain').click()
    await win.getByTestId('explain-draft').fill('@coder inspect context')
    await win.getByTestId('btn-run-explain').click()
    await win.getByTestId('explain-result').locator('code', { hasText: 'cold-start' }).waitFor({ state: 'visible' })
    log('✓ drawer', 'Memory file direct edit persisted + /explain context breakdown rendered')

    // 6. Cross-process sync: external CLI `yaji send` streams into desktop automatically.
    const ext = spawnSync(process.execPath, [cliPath, 'send', '--cwd', workDir, '@coder external cli ping'], {
      cwd: workDir,
      env: { ...process.env, YAJI_HOME: home, YAJI_SUPERVISED: '0' },
      encoding: 'utf8',
      timeout: 8000,
    })
    assert.equal(ext.status, 0, ext.stderr)
    await win.locator('.msg-card.bot', { hasText: 'Synced from CLI.' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ sync', 'External CLI message appeared live in desktop window without reload')

    // 7. Close & relaunch Electron: verify zero UI-private state (100% restored from YAJI_HOME).
    await app.close()
    app = await electron.launch({
      args: [desktopDir],
      cwd: desktopDir,
      env: launchEnv,
    })
    const win2 = await app.firstWindow()
    await win2.waitForLoadState('domcontentloaded')
    await win2.getByTestId('space-item-app-repo').click()
    await win2.locator('.msg-card.bot', { hasText: 'Synced from CLI.' }).waitFor({ state: 'visible', timeout: 8000 })
    await win2.getByTestId('roster-pill-reviewer').waitFor({ state: 'visible' })
    assert.equal(await win2.getByTestId('btn-router-toggle').textContent(), 'router:on')
    log('✓ restart', 'Full state restored from YAJI_HOME after relaunch (zero UI-private state)')

    await app.close()
    app = null

    // Verify no lingering `cli.ts serve` engine child remains for this isolated YAJI_HOME.
    const ps = spawnSync('pgrep', ['-f', home], { encoding: 'utf8' })
    assert.equal(ps.stdout.trim(), '', `Expected zero leftover processes for ${home}, found: ${ps.stdout}`)
    log('✓ cleanup', 'Electron exit reaped local engine cleanly with zero orphan processes')
    console.log('\n  Desktop E2E PASSED (7/7 checks)\n')
  } finally {
    if (app) await app.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
