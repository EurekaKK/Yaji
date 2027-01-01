import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const onboardHome = join(root, 'onboard-home')
  const home = join(root, 'home')
  const workDir = join(root, 'app-repo')
  const otherDir = join(root, 'docs-repo')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })

  const baseEnv = {
    ...process.env,
    YAJI_NODE_BIN: process.execPath,
    YAJI_DESKTOP_USER_DATA: join(root, 'electron-userdata'),
    YAJI_TEST_EXIT_ON_CLOSE: '1',
    YAJI_DREAM_DELAY_MS: '600000',
    YAJI_DISABLE_CLI_PROBE: '1',
  }

  let app
  try {
    console.log('\n━━ 雅集 Desktop  /  Electron Real Window E2E ━━━━━━━━━━━━━━━━━━')

    // 0. First-run Onboarding Gate on brand-new empty YAJI_HOME (cannot be dismissed by Escape).
    app = await electron.launch({
      args: [desktopDir],
      cwd: desktopDir,
      env: { ...baseEnv, YAJI_HOME: onboardHome },
    })
    const obWin = await app.firstWindow()
    await obWin.waitForLoadState('domcontentloaded')
    await obWin.getByTestId('onboarding-screen').waitFor({ state: 'visible', timeout: 10_000 })
    assert(await obWin.locator('#app').isHidden(), 'Main app shell must stay hidden until initialized')
    await obWin.keyboard.press('Escape')
    assert(await obWin.getByTestId('onboarding-screen').isVisible(), 'Escape must not dismiss onboarding screen')
    await obWin.getByTestId('ob-name').fill('Muse')
    const obForm = obWin.locator('#ob-cli-form')
    const obCliVals = await obForm.getByTestId('cli-select').locator('option').evaluateAll(opts => opts.map(o => o.value))
    assert(!obCliVals.includes('scripted'), `Onboarding CLI selector must hide internal scripted harness: ${obCliVals}`)
    await obForm.getByTestId('cli-select').selectOption('agy')
    await obForm.getByTestId('effort-select').selectOption('high')
    await obForm.getByTestId('adv-toggle').click()
    await obForm.getByTestId('adv-model-input').fill('gemini-helium')
    await obWin.getByTestId('ob-submit').click()
    await obWin.getByTestId('onboarding-screen').waitFor({ state: 'hidden', timeout: 8000 })
    await obWin.getByTestId('btn-lounge').click()
    await obWin.locator('#space-title', { hasText: '茶室' }).waitFor({ state: 'visible' })
    const obStore = new Store(onboardHome, { initialize: false })
    const obDef = obStore.getDefaultBotId()
    assert(obDef && /^b_[0-9a-f]{8}$/.test(obDef), `Expected neutral short ID, got ${obDef}`)
    assert.equal(obStore.getBotName(obDef), 'Muse')
    assert.equal(obStore.getHarness(obDef).adapter, 'acp')
    assert.equal(obStore.getHarness(obDef).command, 'agy')
    assert.equal(obStore.getHarness(obDef).model, 'gemini-helium')
    assert.equal(obStore.getHarness(obDef).effort, 'high')
    await obWin.getByTestId(`roster-pill-${obDef}`).waitFor({ state: 'visible' })
    log('✓ onboard', 'First-run full-screen onboarding gate unlocks workspace & seeds default bot Muse')
    await app.close()
    app = null

    // Seed isolated YAJI_HOME with neutral-ID scripted bots so main workbench tests run deterministically in seconds.
    const store = new Store(home)
    store.setUser('# User\n- Prefers concise answers.\n')
    const coderScript = join(root, 'coder.json')
    const reviewerScript = join(root, 'reviewer.json')
    const coderId = store.createBot('coder', { adapter: 'scripted', model: 'gpt-5.4', extra_args: ['--script', coderScript] }, 'Implement features.')
    const reviewerId = store.createBot('reviewer', { adapter: 'scripted', model: 'gemini-3.1-pro', extra_args: ['--script', reviewerScript] }, 'Review changes.')
    assert.match(coderId, /^b_[0-9a-f]{8}$/)
    assert.match(reviewerId, /^b_[0-9a-f]{8}$/)
    const tastePath = join(store.botDir(coderId), 'taste.md')
    writeFileSync(coderScript, JSON.stringify([
      {
        match: 'hello desktop',
        chunks: ["[[to: human]]\n## Ready\n**v0.3「随手聊」+ `/new`（`8936687`）。** 直接跑 **`yaji-dev`**。\nLiDAR 采样框：$a, b, Z_f, Z_s$ 与 \\(\\Tr(A)\\)，价格 $50 或 $5 and $10，环境变量 $HOME vs $PATH。\n\n$$\n\\mathbf{y} = \\diag(\\mathbf{x}) U \\mathbf{a} + \\mathbf{n}\n$$\n\nSummary:\n| Key | Val |\n| --- | --- |\n| ok | yes |\n\n```ts\nimport { x } from 'node:http'\nconst ok = \"const return true\"\n```"],
        delayMs: 35,
        write: { [tastePath]: '- Always verify in Electron.\n' },
        reply: "[[to: human]]\n## Ready\n**v0.3「随手聊」+ `/new`（`8936687`）。** 直接跑 **`yaji-dev`**。\nLiDAR 采样框：$a, b, Z_f, Z_s$ 与 \\(\\Tr(A)\\)，价格 $50 或 $5 and $10，环境变量 $HOME vs $PATH。\n\n$$\n\\mathbf{y} = \\diag(\\mathbf{x}) U \\mathbf{a} + \\mathbf{n}\n$$\n\nSummary:\n| Key | Val |\n| --- | --- |\n| ok | yes |\n\n```ts\nimport { x } from 'node:http'\nconst ok = \"const return true\"\n```",
      },
      {
        match: 'slow task',
        activities: ['running node --test /very/long/tool/use/command/path/that/must/truncate/cleanly/without/wrapping/the/bot/display/name/onto/multiple/lines --verbose --reporter=spec --watch=false'],
        delayMs: 2500,
        reply: '[[to: human]]\nabandoned',
      },
      { match: 'Interrupted in-flight turn', reply: '[[to: human]]\nResumed after interrupt.' },
      { match: 'revised after stop', reply: '[[to: human]]\nHandled revised prompt cleanly.' },
      { match: 'external cli ping', reply: '[[to: human]]\nSynced from CLI.' },
      { match: 'check image', reply: '[[to: human]]\nSaw {attachments}' },
      { match: 'delegate internal', reply: '[[to: reviewer]]\nInternal bot-to-bot handoff note.' },
      { match: '', reply: 'NO_REPLY' },
    ]))
    writeFileSync(reviewerScript, JSON.stringify([
      { match: 'Internal bot-to-bot handoff note.', reply: '[[to: human]]\nReviewed internal note and approved.' },
      { match: '', reply: 'NO_REPLY' },
    ]))
    store.createProject('atlas', '# Atlas Project\nShared architecture.')
    const workSpace = store.ensureSpace(workDir)
    const otherSpace = store.ensureSpace(otherDir)
    store.linkProject(workSpace, 'atlas')
    store.setRoster(workSpace, [coderId])
    store.setRoster(otherSpace, [reviewerId])

    const launchEnv = { ...baseEnv, YAJI_HOME: home }
    app = await electron.launch({
      args: [desktopDir],
      cwd: desktopDir,
      env: launchEnv,
    })
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')

    const winCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    assert(winCount >= 1, 'Expected Electron window')

    // 1. Sidebar: single-line spaces, collapsible groups, collapse/expand left sidebar, right-click Project switch, Lounge default-bot seeding.
    await win.getByTestId('space-item-app-repo').waitFor({ state: 'visible', timeout: 10_000 })
    await win.getByTestId('space-item-docs-repo').waitFor({ state: 'visible' })
    const treeText = await win.getByTestId('space-tree').textContent()
    assert(treeText?.includes('项目 · atlas'), 'Expected 项目 · atlas grouping')
    assert(!treeText?.includes('coder'), 'Sidebar space items should not show bot sublines')
    const groupText = (await win.getByTestId('group-proj:atlas').textContent())?.trim()
    assert.equal(groupText, '项目 · atlas', `Group header should not show count badge: ${groupText}`)
    await win.getByTestId('group-proj:atlas').click()
    assert.equal(await win.getByTestId('space-item-app-repo').isVisible(), false)
    await win.getByTestId('group-proj:atlas').click()
    await win.getByTestId('space-item-app-repo').waitFor({ state: 'visible' })
    await win.getByTestId('btn-collapse-left').click()
    await win.getByTestId('btn-expand-left').waitFor({ state: 'visible' })
    await win.getByTestId('btn-expand-left').click()
    await win.getByTestId('btn-collapse-left').waitFor({ state: 'visible' })
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('space-ctx-menu').locator('[data-ctx-proj="atlas"]').click()
    await win.locator('#toast-bar', { hasText: '已归属到项目' }).waitFor({ state: 'visible' })
    assert.equal(store.getSpace(otherSpace).project, 'atlas')
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('space-ctx-menu').locator('[data-ctx-proj=""]').click()
    await win.locator('#toast-bar', { hasText: '已取消项目归属' }).waitFor({ state: 'visible' })
    assert.equal(store.getSpace(otherSpace).project, undefined)
    // Test two-tier space removal:
    // (1) 从列表移除（保留数据）hides space while preserving history/roster, and re-opening restores everything.
    store.appendMessage(otherSpace, { from: 'human', to: [reviewerId], text: 'keep me after hide' })
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('ctx-hide-space').click()
    await win.getByTestId('space-item-docs-repo').waitFor({ state: 'hidden', timeout: 5000 })
    assert.equal(store.getSpace(otherSpace).hidden, true)
    assert.equal(store.readHistory(otherSpace).length, 1, 'Hiding a space must preserve chat history')
    assert.deepEqual(store.getRoster(otherSpace), [reviewerId], 'Hiding a space must preserve roster')
    // Re-opening the same directory restores it immediately with history & roster intact
    await win.evaluate(async cwd => {
      const conn = await window.yajiDesktop.getConnection()
      const res = await fetch(`${conn.url}/api/spaces/open`, {
        method: 'POST',
        headers: { authorization: `Bearer ${conn.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ cwd }),
      })
      if (!res.ok) throw new Error(await res.text())
    }, otherDir)
    await win.getByTestId('space-item-docs-repo').waitFor({ state: 'visible', timeout: 5000 })
    assert.equal(store.getSpace(otherSpace).hidden, undefined)
    // (2) 清空并删除雅集数据… requires explicit confirmation modal, deletes Yaji space data, and never touches local folder.
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('ctx-purge-space').click()
    await win.getByTestId('btn-cancel-purge-space').waitFor({ state: 'visible' })
    const confirmText = await win.locator('#modal-body').textContent()
    assert(confirmText?.includes('无法找回') && confirmText?.includes('不会删除本地文件夹'),
      `Expected clear irreversible warning & folder-safe reassurance, got: ${confirmText}`)
    await win.getByTestId('btn-cancel-purge-space').click()
    await win.getByTestId('modal-backdrop').waitFor({ state: 'hidden' })
    assert(store.listSpaces().includes(otherSpace), 'Cancel must keep space intact')
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('ctx-purge-space').click()
    await win.getByTestId('btn-confirm-purge-space').click()
    await win.getByTestId('space-item-docs-repo').waitFor({ state: 'hidden', timeout: 5000 })
    assert(!store.listSpaces().includes(otherSpace), 'Confirm purge must remove Yaji space data')
    assert(existsSync(otherDir), 'Purging Yaji data must never delete the user local directory')
    await win.getByTestId('btn-lounge').click()
    await win.locator('#space-title', { hasText: '茶室' }).waitFor({ state: 'visible' })
    await win.getByTestId(`roster-pill-${coderId}`).waitFor({ state: 'visible' })
    await win.getByTestId('space-item-app-repo').click()
    await win.locator('#space-title', { hasText: 'app-repo' }).waitFor({ state: 'visible' })
    await win.getByTestId('btn-space-path').click()
    await win.locator('#toast-bar', { hasText: '路径已复制' }).waitFor({ state: 'visible' })

    // Per-space composer draft & attachment isolation across space switches
    const tinyPngB64Draft = readFileSync(join(repoRoot, 'e2e/fixtures/tiny.png')).toString('base64')
    await win.getByTestId('composer-input').fill('app-repo draft text')
    await win.evaluate(b64 => {
      const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
      const file = new File([bin], 'draft-clip.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      document.getElementById('composer-input').dispatchEvent(ev)
    }, tinyPngB64Draft)
    await win.getByTestId('pending-attachments').locator('.pending-chip', { hasText: 'draft-clip.png' }).waitFor({ state: 'visible' })
    await win.getByTestId('btn-lounge').click()
    await win.locator('#space-title', { hasText: '茶室' }).waitFor({ state: 'visible' })
    assert.equal(await win.getByTestId('composer-input').inputValue(), '', 'Switching spaces must not leak previous space draft')
    assert.equal(await win.getByTestId('pending-attachments').locator('.pending-chip').count(), 0, 'Switching spaces must not leak previous attachments')
    await win.getByTestId('composer-input').fill('lounge draft text')
    await win.getByTestId('space-item-app-repo').click()
    await win.locator('#space-title', { hasText: 'app-repo' }).waitFor({ state: 'visible' })
    assert.equal(await win.getByTestId('composer-input').inputValue(), 'app-repo draft text', 'Returning to space must restore its own draft')
    await win.getByTestId('pending-attachments').locator('.pending-chip', { hasText: 'draft-clip.png' }).waitFor({ state: 'visible' })
    await win.getByTestId('pending-attachments').locator('[data-rm-attach="0"]').click()
    await win.getByTestId('composer-input').fill('')
    await win.getByTestId('btn-lounge').click()
    await win.locator('#space-title', { hasText: '茶室' }).waitFor({ state: 'visible' })
    assert.equal(await win.getByTestId('composer-input').inputValue(), 'lounge draft text', 'Lounge must preserve its own independent draft')
    await win.getByTestId('composer-input').fill('')
    await win.getByTestId('space-item-app-repo').click()
    await win.locator('#space-title', { hasText: 'app-repo' }).waitFor({ state: 'visible' })
    log('✓ sidebar', 'Single-line spaces, two-tier removal, per-space draft cache & Lounge seeding')

    // 2. Chat: Human right bubble (no "you" label), Bot left borderless prose + symmetric margins, Markdown/table/code, memory diff & image paste.
    await win.getByTestId('composer-input').fill('hello desktop')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot code', { hasText: "'node:http'" }).waitFor({ state: 'visible', timeout: 8000 })
    const codeText = await win.locator('.msg-row.bot pre code').first().textContent()
    assert(codeText?.includes("'node:http'") && !codeText.includes('&#39;'), `Broken code highlight: ${codeText}`)
    assert.equal(await win.locator('.msg-row.bot pre code .tok-str').count(), 2)
    assert.equal(await win.locator('.msg-row.bot table.md-table').count(), 1)
    const boldHtml = await win.locator('.msg-row.bot .md-p').first().innerHTML()
    assert(boldHtml.includes('<strong>') && boldHtml.includes('<code class="inline-code">/new</code>') &&
      boldHtml.includes('<strong><code class="inline-code">yaji-dev</code></strong>') && !boldHtml.includes('**'),
      `Broken bold-with-inline-code rendering: ${boldHtml}`)
    // Verify local KaTeX renders inline ($...$, \(...\)) & display ($$...$$) formulas while preserving currency & env vars
    assert.equal(await win.locator('.msg-row.bot .md-math-inline .katex').count(), 2, 'Expected 2 inline KaTeX formulas')
    assert.equal(await win.locator('.msg-row.bot .md-math-block .katex-display').count(), 1, 'Expected 1 display KaTeX block')
    assert.equal(await win.locator('.msg-row.bot .katex-error').count(), 0, 'Expected zero KaTeX parse errors')
    const botPlain = await win.locator('.msg-row.bot .bot-content').first().textContent()
    assert(botPlain?.includes('$50') && botPlain?.includes('$5 and $10') && botPlain?.includes('$HOME vs $PATH'),
      `Currency or env vars were corrupted by math parser: ${botPlain}`)
    await win.getByTestId('memory-diff-card').waitFor({ state: 'visible', timeout: 5000 })

    const geometry = await win.evaluate(() => {
      const list = document.getElementById('message-list').getBoundingClientRect()
      const humanBubble = document.querySelector('.msg-row.human .human-bubble').getBoundingClientRect()
      const botCol = document.querySelector('.msg-row.bot .bot-content').getBoundingClientRect()
      const botRail = document.querySelector('.msg-row.bot .bot-rail').getBoundingClientRect()
      const humanRowText = document.querySelector('.msg-row.human').textContent || ''
      return {
        humanRightGap: Math.abs(list.right - humanBubble.right),
        botLeftGap: Math.round(botCol.left - list.left),
        botRightGap: Math.round(list.right - botCol.right),
        railTopOffset: Math.round(botRail.top - botCol.top),
        railBottomOffset: Math.round(botCol.bottom - botRail.bottom),
        hasRedundantYou: /\byou\b/.test(humanRowText),
      }
    })
    assert(geometry.humanRightGap <= 2, `Expected human bubble flush right, got gap ${geometry.humanRightGap}`)
    assert(Math.abs(geometry.botLeftGap - geometry.botRightGap) <= 2,
      `Expected symmetric Bot margins, got left=${geometry.botLeftGap} right=${geometry.botRightGap}`)
    assert(geometry.railTopOffset >= 3 && geometry.railTopOffset <= 7 && geometry.railBottomOffset >= 2 && geometry.railBottomOffset <= 6,
      `Expected rail aligned strictly to body height, got top=${geometry.railTopOffset} bottom=${geometry.railBottomOffset}`)
    assert(!geometry.hasRedundantYou, 'Human bubble must not display redundant "you" label')

    // Human-addressed Bot message defaults expanded, can collapse into 1-line bar and re-expand cleanly
    const firstBotSeq = await win.locator('.msg-row.bot').first().getAttribute('data-seq')
    await win.getByTestId(`btn-fold-${firstBotSeq}`).click()
    await win.getByTestId(`bot-folded-${firstBotSeq}`).waitFor({ state: 'visible' })
    assert.equal(await win.locator(`.msg-row.bot[data-seq="${firstBotSeq}"]`).count(), 0, 'Folded human-addressed Bot message should hide body')
    await win.getByTestId(`bot-folded-${firstBotSeq}`).locator('.b2b-summary').click()
    await win.locator(`.msg-row.bot[data-seq="${firstBotSeq}"] .bot-content`).waitFor({ state: 'visible' })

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
    await win.locator('.msg-row.human img.attach-img').waitFor({ state: 'visible', timeout: 8000 })
    await win.locator('.msg-row.bot', { hasText: 'Saw ' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ chat', 'Human-right bubble, symmetric Bot borderless prose, syntax highlight, diff card & pasted image')

    // 3. Interrupt (/now) while busy (Plan B inline bot row) + verify long tool_use never wraps Bot name + collapsed group aggregates active dots.
    await win.getByTestId('composer-input').fill('slow task')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot.live-thinking .inline-status', { hasText: 'running node --test' }).waitFor({ state: 'visible', timeout: 5000 })
    const thinkingRailCount = await win.locator('.msg-row.bot.live-thinking .bot-rail').count()
    assert.equal(thinkingRailCount, 0, 'Live thinking Bot row without body text must not show a vertical rail')
    const liveHeadGeom = await win.evaluate(() => {
      const row = document.querySelector('.msg-row.bot.live-thinking')
      const from = row.querySelector('.msg-from')
      const status = row.querySelector('.inline-status')
      const head = row.querySelector('.msg-head')
      return {
        fromHeight: Math.round(from.getBoundingClientRect().height),
        statusEllipsized: status.scrollWidth > status.clientWidth,
        headFitsRow: head.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1,
      }
    })
    assert(liveHeadGeom.fromHeight <= 22, `Long tool_use status must never wrap Bot name, got height=${liveHeadGeom.fromHeight}px`)
    assert(liveHeadGeom.statusEllipsized, 'Expected long tool_use activity text to truncate cleanly with ellipsis')
    assert(liveHeadGeom.headFitsRow, 'Expected live Bot header to stay cleanly within message row bounds')
    await win.getByTestId('btn-interrupt').waitFor({ state: 'visible', timeout: 5000 })
    await win.getByTestId('group-proj:atlas').click()
    await win.getByTestId('group-dots-proj:atlas').locator('.status-dot.busy').waitFor({ state: 'visible', timeout: 3000 })
    await win.getByTestId('group-proj:atlas').click()
    await win.getByTestId('composer-input').fill('urgent redirect')
    await win.getByTestId('btn-interrupt').click()
    await win.locator('.msg-row.bot', { hasText: 'Resumed after interrupt.' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ /now', 'Mid-turn interrupt aborts Plan B live Bot row, and collapsed group aggregates busy dots')

    // 4. Roster hot-switch + Bot-to-Bot default collapse + overflow + Unified Bots Modal (rename, default-bot, CLI options) + Settings + More Menu.
    await win.getByTestId('btn-add-roster').click()
    await win.locator(`[data-add-bot="${reviewerId}"]`).click()
    await win.getByTestId(`roster-pill-${reviewerId}`).waitFor({ state: 'visible' })
    assert.deepEqual(store.getRoster(workSpace), [coderId, reviewerId])

    // Verify Bot pill shows display name & model only (not backend adapter "scripted")
    const pillText = await win.getByTestId(`roster-pill-${reviewerId}`).textContent()
    assert(pillText?.includes('reviewer') && pillText?.includes('gemini-3.1-pro') && !pillText.includes('scripted'),
      `Unexpected bot pill text: ${pillText}`)

    // Trigger bot-to-bot-only turn (coder -> reviewer) followed by reviewer -> human; verify b2b collapses by default & expands on click!
    await win.getByTestId('composer-input').fill('@coder delegate internal')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot', { hasText: 'Reviewed internal note and approved.' }).waitFor({ state: 'visible', timeout: 8000 })
    const b2bRow = win.locator('.b2b-row').first()
    await b2bRow.waitFor({ state: 'visible' })
    assert.equal(await b2bRow.locator('.b2b-body-wrap').count(), 0, 'Bot-to-bot message should be collapsed by default')
    await b2bRow.locator('.b2b-summary').click()
    await b2bRow.locator('.b2b-body-wrap', { hasText: 'Internal bot-to-bot handoff note.' }).waitFor({ state: 'visible' })
    await b2bRow.locator('.b2b-summary').click()
    assert.equal(await b2bRow.locator('.b2b-body-wrap').count(), 0, 'Bot-to-bot message should collapse back on second click')
    log('✓ b2b', 'Pure bot-to-bot turn collapsed by default and toggled cleanly on click')

    // Verify dynamic single-line Roster overflow (+N 展开 / 收起 ▴) keeps "+ Bot" unclipped even on narrow 940px window.
    const extraIds = ['architect-bot', 'qa-verifier', 'pm-advisor', 'docs-writer'].map(name =>
      store.createBot(name, { adapter: 'scripted', model: 'claude-sonnet-4-6', extra_args: ['--script', reviewerScript] }, name))
    store.setRoster(workSpace, [coderId, reviewerId, ...extraIds])
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(940, 620)
    })
    await win.getByTestId('btn-roster-toggle').waitFor({ state: 'visible', timeout: 8000 })
    const addBox = await win.getByTestId('btn-add-roster').boundingBox()
    const topBox = await win.getByTestId('topbar').boundingBox()
    assert(addBox && topBox && addBox.x + addBox.width <= topBox.x + topBox.width + 1,
      'Expected "+ Bot" to stay completely unclipped inside topbar during 6-bot overflow')
    await win.getByTestId('btn-roster-toggle').click()
    await win.locator('[data-testid="btn-roster-toggle"]', { hasText: '收起' }).waitFor({ state: 'visible' })
    await win.getByTestId(`roster-pill-${extraIds[3]}`).waitFor({ state: 'visible' })
    await win.getByTestId('btn-roster-toggle').click()
    store.setRoster(workSpace, [coderId, reviewerId])
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1380, 880)
    })
    await win.getByTestId('btn-roster-toggle').waitFor({ state: 'hidden', timeout: 5000 })
    log('✓ overflow', '6-Bot dynamic single-line fold/expand keeps "+ Bot" unclipped at 940×620')

    // Clicking topbar Bot pill opens unified Bots Master-Detail Modal pre-selected on reviewer
    await win.getByTestId(`roster-pill-${reviewerId}`).click()
    await win.getByTestId(`bot-nav-${reviewerId}`).waitFor({ state: 'visible' })
    // Verify New Bot hides internal "scripted" harness and dynamically swaps CLI-specific permission options
    await win.getByTestId('bot-nav-new').click()
    const newCliValues = await win.getByTestId('cli-select').locator('option').evaluateAll(opts => opts.map(o => o.value))
    assert(!newCliValues.includes('scripted'), `New Bot CLI selector must hide internal scripted harness: ${newCliValues}`)
    await win.getByTestId('cli-select').selectOption('agy')
    const agyPermVals = await win.getByTestId('perm-select').locator('option').evaluateAll(opts => opts.map(o => o.value))
    assert(agyPermVals.includes('full') && agyPermVals.includes('plan'), `Expected AGY native permissions, got ${agyPermVals}`)
    await win.getByTestId('cli-select').selectOption('codex')
    const codexPermVals = await win.getByTestId('perm-select').locator('option').evaluateAll(opts => opts.map(o => o.value))
    assert(codexPermVals.includes('workspace-write') && codexPermVals.includes('read-only'), `Expected Codex native permissions, got ${codexPermVals}`)
    // Verify default bot delete button is disabled
    await win.getByTestId(`bot-nav-${coderId}`).click()
    assert.equal(await win.locator(`[data-bot-del="${coderId}"]`).isDisabled(), true, 'Default bot delete button must be disabled')
    // Switch to reviewer: set as default, rename to Critic, and update model via Advanced override
    await win.getByTestId(`bot-nav-${reviewerId}`).click()
    await win.locator(`[data-bot-default="${reviewerId}"]`).click()
    await win.locator(`[data-bot-default="${reviewerId}"]`).waitFor({ state: 'hidden', timeout: 5000 })
    assert.equal(store.getDefaultBotId(), reviewerId)
    assert.equal(await win.locator(`[data-bot-del="${reviewerId}"]`).isDisabled(), true, 'New default bot delete button must be disabled')
    await win.getByTestId('edit-bot-name').fill('Critic')
    await win.getByTestId('adv-toggle').click()
    await win.getByTestId('adv-model-input').fill('v2-pro')
    await win.locator('#h-save').click()
    await win.locator(`[data-testid="roster-pill-${reviewerId}"] .bot-pill-name`, { hasText: 'Critic' }).waitFor({ state: 'visible' })
    await win.getByTestId(`roster-pill-${reviewerId}`).locator('.bot-pill-model', { hasText: 'v2-pro' }).waitFor({ state: 'visible' })
    assert.equal(store.getBotName(reviewerId), 'Critic')
    assert.equal(store.getHarness(reviewerId).model, 'v2-pro')

    // Settings modal: switch Light <-> Dark theme + verify Agent CLI list + configure Smart Router + verify invalid timeout toast above modal
    await win.getByTestId('nav-settings').click()
    await win.getByTestId('settings-cli-list').waitFor({ state: 'visible' })
    const cliListText = await win.getByTestId('settings-cli-list').textContent()
    assert(cliListText?.includes('Antigravity') && cliListText?.includes('Codex') && cliListText?.includes('Pi'),
      `Expected friendly CLI list in Settings, got: ${cliListText}`)
    // Default theme on fresh userData must be 跟随系统 (system)
    assert(await win.getByTestId('theme-seg').locator('[data-theme-pref="system"].active').isVisible(),
      'Expected default theme preference to be system (跟随系统)')
    await win.getByTestId('theme-seg').locator('[data-theme-pref="light"]').click()
    assert.equal(await win.evaluate(() => document.documentElement.dataset.theme), 'light')
    await win.getByTestId('theme-seg').locator('[data-theme-pref="dark"]').click()
    assert.equal(await win.evaluate(() => document.documentElement.dataset.theme), 'dark')
    await win.locator('#cfg-r-on').selectOption('true')
    await win.locator('#cfg-router-form').getByTestId('cli-select').selectOption('codex')
    await win.locator('#cfg-router-form').getByTestId('adv-toggle').click()
    await win.locator('#cfg-r-timeout').fill('0')
    await win.locator('#cfg-save').click()
    await win.locator('#toast-bar', { hasText: 'positive integer' }).waitFor({ state: 'visible', timeout: 5000 })
    await win.locator('#cfg-r-timeout').fill('10000')
    await win.locator('#cfg-save').click()
    await win.getByTestId('modal-backdrop').waitFor({ state: 'hidden', timeout: 5000 })
    await win.locator('[data-testid="btn-router-toggle"]', { hasText: '智能路由 · 开' }).waitFor({ state: 'visible', timeout: 5000 })
    assert.equal(store.getConfig().router?.enabled, true)
    assert.equal(store.getConfig().router?.adapter, 'codex')

    // Topbar More popover (pure GUI language, zero /commands) -> 开启新话题
    await win.getByTestId('btn-more').click()
    await win.getByTestId('btn-new-topic').click()
    await win.locator('#toast-bar', { hasText: '开启新话题' }).waitFor({ state: 'visible' })
    assert(store.getSessions(workSpace).fresh?.[coderId], 'Expected fresh anchor from 开启新话题')
    log('✓ controls', 'Unified Bots modal (rename/default/CLI options), Theme, Smart Router & pure-GUI overflow menu')

    // 5. Right inspector panel (记忆 | 上下文): direct memory edit + context preview.
    await win.getByTestId('btn-toggle-drawer').click()
    await win.getByTestId('drawer').waitFor({ state: 'visible' })
    await win.getByTestId('memory-file-select').selectOption(`bots/${coderId}/taste.md`)
    await win.getByTestId('memory-editor').fill('- Always verify in Electron.\n- Edited from drawer.\n')
    await win.getByTestId('btn-memory-save').click()
    await win.locator('#memory-save-state', { hasText: '已保存' }).waitFor({ state: 'visible', timeout: 5000 })
    assert(readFileSync(tastePath, 'utf8').includes('Edited from drawer.'))

    await win.getByTestId('tab-explain').click()
    await win.getByTestId('explain-draft').fill('@coder inspect context')
    await win.getByTestId('btn-run-explain').click()
    await win.getByTestId('explain-result').locator('code', { hasText: 'cold-start' }).waitFor({ state: 'visible' })
    log('✓ drawer', 'Memory file direct edit persisted + Context breakdown rendered')

    // 6. Cross-process sync: external CLI rename + CLI send update desktop automatically!
    const extRename = spawnSync(process.execPath, [cliPath, 'bot', 'rename', 'coder', 'Builder'], {
      cwd: workDir,
      env: { ...process.env, YAJI_HOME: home, YAJI_SUPERVISED: '0' },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(extRename.status, 0, extRename.stderr)
    await win.locator(`[data-testid="roster-pill-${coderId}"] .bot-pill-name`, { hasText: 'Builder' }).waitFor({ state: 'visible', timeout: 8000 })
    const ext = spawnSync(process.execPath, [cliPath, 'send', '--cwd', workDir, '@Builder external cli ping'], {
      cwd: workDir,
      env: { ...process.env, YAJI_HOME: home, YAJI_SUPERVISED: '0' },
      encoding: 'utf8',
      timeout: 8000,
    })
    assert.equal(ext.status, 0, ext.stderr)
    await win.locator('.msg-row.bot', { hasText: 'Synced from CLI.' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ sync', 'External CLI bot rename and message appeared live in desktop window without reload')

    // 6b. Stop -> Inline Edit & Resend latest human message -> Soft-delete both human & bot messages.
    await win.getByTestId('composer-input').fill('@Builder slow task')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot.live-thinking .inline-status', { hasText: 'running node --test' }).waitFor({ state: 'visible', timeout: 5000 })
    const stoppedHumanSeq = Number(await win.locator('.msg-row.human').last().getAttribute('data-seq'))
    assert(stoppedHumanSeq > 0, 'Expected valid stopped human seq')
    await win.getByTestId('btn-stop').click()
    await win.locator('#toast-bar', { hasText: 'Builder 已停止' }).waitFor({ state: 'visible', timeout: 5000 })
    await win.getByTestId(`btn-edit-msg-${stoppedHumanSeq}`).waitFor({ state: 'attached', timeout: 5000 })
    assert.equal(await win.locator('[data-edit-msg]').count(), 1, 'Only the latest unreplied human message may offer edit')
    await win.locator(`.msg-row.human[data-seq="${stoppedHumanSeq}"]`).hover()
    await win.getByTestId(`btn-edit-msg-${stoppedHumanSeq}`).click()
    const editBox = win.getByTestId(`edit-msg-input-${stoppedHumanSeq}`)
    await editBox.waitFor({ state: 'visible' })
    assert.equal(await editBox.inputValue(), '@Builder slow task', 'Group chat inline edit must pre-fill @recipient')
    await editBox.fill('@Builder revised after stop')
    await win.getByTestId(`btn-save-edit-${stoppedHumanSeq}`).click()
    await win.getByTestId(`edited-tag-${stoppedHumanSeq}`).waitFor({ state: 'visible', timeout: 5000 })
    await win.locator('.msg-row.bot', { hasText: 'Handled revised prompt cleanly.' }).waitFor({ state: 'visible', timeout: 8000 })
    assert.equal(await win.locator(`[data-edit-msg="${stoppedHumanSeq}"]`).count(), 0, 'Replied human message must no longer offer edit')
    const revisedBotSeq = stoppedHumanSeq + 1
    // Soft-delete both the edited human message and its Bot reply directly via right-click context menu (no extra confirmation)
    await win.locator(`.msg-row.human[data-seq="${stoppedHumanSeq}"] .human-bubble`).click({ button: 'right' })
    await win.getByTestId('msg-ctx-menu').waitFor({ state: 'visible' })
    await win.getByTestId('ctx-del-msg').click()
    await win.getByTestId(`deleted-msg-${stoppedHumanSeq}`).waitFor({ state: 'visible', timeout: 5000 })
    await win.locator(`.msg-row.bot[data-seq="${revisedBotSeq}"] .bot-content`).click({ button: 'right' })
    await win.getByTestId('msg-ctx-menu').waitFor({ state: 'visible' })
    await win.getByTestId('ctx-del-msg').click()
    await win.getByTestId(`deleted-msg-${revisedBotSeq}`).waitFor({ state: 'visible', timeout: 5000 })
    const afterDelHistory = store.readHistory(workSpace, { from: stoppedHumanSeq, to: revisedBotSeq })
    assert.equal(afterDelHistory.length, 2)
    assert(afterDelHistory.every(m => m.deleted === true && m.text === '已删除'), 'Soft-deleted rows must persist in chat.jsonl')
    assert.equal(store.nextSeq(workSpace), revisedBotSeq + 1, 'Seq must remain strictly monotonic after soft-delete')
    log('✓ edit/del', 'Stop -> inline edit & resend (with @mention & handoff) + human/bot soft-delete verified')

    // 7. Close & relaunch Electron: verify zero UI-private domain state (including soft-deleted placeholders).
    await app.close()
    app = await electron.launch({
      args: [desktopDir],
      cwd: desktopDir,
      env: launchEnv,
    })
    const win2 = await app.firstWindow()
    await win2.waitForLoadState('domcontentloaded')
    await win2.getByTestId('space-item-app-repo').click()
    await win2.locator('.msg-row.bot', { hasText: 'Synced from CLI.' }).waitFor({ state: 'visible', timeout: 8000 })
    await win2.getByTestId(`deleted-msg-${stoppedHumanSeq}`).waitFor({ state: 'visible', timeout: 5000 })
    await win2.getByTestId(`deleted-msg-${revisedBotSeq}`).waitFor({ state: 'visible', timeout: 5000 })
    await win2.locator(`[data-testid="roster-pill-${coderId}"] .bot-pill-name`, { hasText: 'Builder' }).waitFor({ state: 'visible' })
    await win2.locator(`[data-testid="roster-pill-${reviewerId}"] .bot-pill-name`, { hasText: 'Critic' }).waitFor({ state: 'visible' })
    assert.match((await win2.getByTestId('btn-router-toggle').textContent()) || '', /智能路由 · 开/)
    log('✓ restart', 'Full state (renamed bots, default_bot, roster, router, history & soft-deletes) restored after relaunch')

    await app.close()
    app = null

    const ps = spawnSync('pgrep', ['-f', home], { encoding: 'utf8' })
    assert.equal(ps.stdout.trim(), '', `Expected zero leftover processes for ${home}, found: ${ps.stdout}`)
    log('✓ cleanup', 'Electron exit reaped local engine cleanly with zero orphan processes')
    console.log('\n  Desktop E2E PASSED (11/11 checks)\n')
  } finally {
    if (app) await app.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
