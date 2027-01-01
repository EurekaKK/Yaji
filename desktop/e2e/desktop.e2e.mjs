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

  const store = new Store(home)
  store.setUser('# User\n- Prefers concise answers.\n')
  const coderScript = join(root, 'coder.json')
  const reviewerScript = join(root, 'reviewer.json')
  const tastePath = join(store.botDir('coder'), 'taste.md')
  writeFileSync(coderScript, JSON.stringify([
    {
      match: 'hello desktop',
      chunks: ["[[to: human]]\n## Ready\n**v0.3「随手聊」+ `/new`（`8936687`）。** 直接跑 **`yaji-dev`**。\nSummary:\n| Key | Val |\n| --- | --- |\n| ok | yes |\n\n```ts\nimport { x } from 'node:http'\nconst ok = \"const return true\"\n```"],
      delayMs: 35,
      write: { [tastePath]: '- Always verify in Electron.\n' },
      reply: "[[to: human]]\n## Ready\n**v0.3「随手聊」+ `/new`（`8936687`）。** 直接跑 **`yaji-dev`**。\nSummary:\n| Key | Val |\n| --- | --- |\n| ok | yes |\n\n```ts\nimport { x } from 'node:http'\nconst ok = \"const return true\"\n```",
    },
    { match: 'slow task', delayMs: 2500, reply: '[[to: human]]\nabandoned' },
    { match: 'Interrupted in-flight turn', reply: '[[to: human]]\nResumed after interrupt.' },
    { match: 'external cli ping', reply: '[[to: human]]\nSynced from CLI.' },
    { match: 'check image', reply: '[[to: human]]\nSaw {attachments}' },
    { match: 'delegate internal', reply: '[[to: reviewer]]\nInternal bot-to-bot handoff note.' },
    { match: '', reply: 'NO_REPLY' },
  ]))
  writeFileSync(reviewerScript, JSON.stringify([
    { match: 'Internal bot-to-bot handoff note.', reply: '[[to: human]]\nReviewed internal note and approved.' },
    { match: '', reply: 'NO_REPLY' },
  ]))
  store.createBot('coder', { adapter: 'scripted', model: 'gpt-5.4', extra_args: ['--script', coderScript] }, 'Implement features.')
  store.createBot('reviewer', { adapter: 'scripted', model: 'gemini-3.1-pro', extra_args: ['--script', reviewerScript] }, 'Review changes.')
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
    YAJI_DISABLE_CLI_PROBE: '1',
  }

  let app
  try {
    console.log('\n━━ 雅集 Desktop  /  Electron Real Window E2E ━━━━━━━━━━━━━━━━━━')
    app = await electron.launch({
      args: [desktopDir],
      cwd: desktopDir,
      env: launchEnv,
    })
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')

    // 1. Sidebar: single-line spaces, collapsible groups, collapse/expand left sidebar, right-click Project switch, Lounge.
    await win.getByTestId('space-item-app-repo').waitFor({ state: 'visible', timeout: 10_000 })
    await win.getByTestId('space-item-docs-repo').waitFor({ state: 'visible' })
    const treeText = await win.getByTestId('space-tree').textContent()
    assert(treeText?.includes('项目 · atlas'), 'Expected 项目 · atlas grouping')
    assert(!treeText?.includes('coder'), 'Sidebar space items should not show bot sublines')
    // Collapse & expand sidebar group via chevron button; no count badge when expanded
    const groupText = (await win.getByTestId('group-proj:atlas').textContent())?.trim()
    assert.equal(groupText, '项目 · atlas', `Group header should not show count badge: ${groupText}`)
    await win.getByTestId('group-proj:atlas').click()
    assert.equal(await win.getByTestId('space-item-app-repo').isVisible(), false)
    await win.getByTestId('group-proj:atlas').click()
    await win.getByTestId('space-item-app-repo').waitFor({ state: 'visible' })
    // Collapse & reopen left sidebar
    await win.getByTestId('btn-collapse-left').click()
    await win.getByTestId('btn-expand-left').waitFor({ state: 'visible' })
    await win.getByTestId('btn-expand-left').click()
    await win.getByTestId('btn-collapse-left').waitFor({ state: 'visible' })
    // Right-click docs-repo -> assign to atlas, then unlink back
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('space-ctx-menu').locator('[data-ctx-proj="atlas"]').click()
    await win.locator('#toast-bar', { hasText: '已归属到项目' }).waitFor({ state: 'visible' })
    assert.equal(store.getSpace(otherSpace).project, 'atlas')
    await win.getByTestId('space-item-docs-repo').click({ button: 'right' })
    await win.getByTestId('space-ctx-menu').locator('[data-ctx-proj=""]').click()
    await win.locator('#toast-bar', { hasText: '已取消项目归属' }).waitFor({ state: 'visible' })
    assert.equal(store.getSpace(otherSpace).project, undefined)
    // Switch Lounge <-> Directory + clean path copy
    await win.getByTestId('btn-lounge').click()
    await win.locator('#space-title', { hasText: '茶室' }).waitFor({ state: 'visible' })
    await win.getByTestId('space-item-app-repo').click()
    await win.locator('#space-title', { hasText: 'app-repo' }).waitFor({ state: 'visible' })
    await win.getByTestId('btn-space-path').click()
    await win.locator('#toast-bar', { hasText: '路径已复制' }).waitFor({ state: 'visible' })
    log('✓ sidebar', 'Single-line spaces, collapsible groups, left-panel toggle, right-click project menu & Lounge')

    // 2. Chat: Human right bubble (no "you" label), Bot left borderless prose + symmetric margins, Markdown/table/code, memory diff & image paste.
    await win.getByTestId('composer-input').fill('hello desktop')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot code', { hasText: "'node:http'" }).waitFor({ state: 'visible', timeout: 8000 })
    const codeText = await win.locator('.msg-row.bot pre code').first().textContent()
    assert(codeText?.includes("'node:http'") && !codeText.includes('&#39;'), `Broken code highlight: ${codeText}`)
    assert.equal(await win.locator('.msg-row.bot pre code .tok-str').count(), 2)
    assert.equal(await win.locator('.msg-row.bot table.md-table').count(), 1)
    // Bold spanning inline code (`**... \`/new\` ...**` and `**\`yaji-dev\`**`) must render as <strong> without literal **
    const boldHtml = await win.locator('.msg-row.bot .md-p').first().innerHTML()
    assert(boldHtml.includes('<strong>') && boldHtml.includes('<code class="inline-code">/new</code>') &&
      boldHtml.includes('<strong><code class="inline-code">yaji-dev</code></strong>') && !boldHtml.includes('**'),
      `Broken bold-with-inline-code rendering: ${boldHtml}`)
    await win.getByTestId('memory-diff-card').waitFor({ state: 'visible', timeout: 5000 })

    // Verify Human bubble is right-aligned with no "you"/"你" header, and Bot prose has symmetric left/right margins.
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

    // 3. Interrupt (/now) while busy (Plan B inline bot row) + verify collapsed group aggregates active dots.
    await win.getByTestId('composer-input').fill('slow task')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot.live-thinking').waitFor({ state: 'visible', timeout: 5000 })
    // While thinking with no output text yet, live-thinking row must NOT render a dangling rail line
    const thinkingRailCount = await win.locator('.msg-row.bot.live-thinking .bot-rail').count()
    assert.equal(thinkingRailCount, 0, 'Live thinking Bot row without body text must not show a vertical rail')
    await win.getByTestId('btn-interrupt').waitFor({ state: 'visible', timeout: 5000 })
    await win.getByTestId('group-proj:atlas').click()
    await win.getByTestId('group-dots-proj:atlas').locator('.status-dot.busy').waitFor({ state: 'visible', timeout: 3000 })
    await win.getByTestId('group-proj:atlas').click()
    await win.getByTestId('composer-input').fill('urgent redirect')
    await win.getByTestId('btn-interrupt').click()
    await win.locator('.msg-row.bot', { hasText: 'Resumed after interrupt.' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ /now', 'Mid-turn interrupt aborts Plan B live Bot row, and collapsed group aggregates busy dots')

    // 4. Roster hot-switch + Bot-to-Bot default collapse + Unified Bots Master-Detail Modal + Settings Theme & Router + More Menu.
    await win.getByTestId('btn-add-roster').click()
    await win.locator('[data-add-bot="reviewer"]').click()
    await win.getByTestId('roster-pill-reviewer').waitFor({ state: 'visible' })
    assert.deepEqual(store.getRoster(workSpace), ['coder', 'reviewer'])

    // Verify Bot pill shows model name only (not backend adapter "scripted")
    const pillText = await win.getByTestId('roster-pill-reviewer').textContent()
    assert(pillText?.includes('gemini-3.1-pro') && !pillText.includes('scripted'), `Unexpected bot pill text: ${pillText}`)

    // Trigger bot-to-bot-only turn (coder -> reviewer) followed by reviewer -> human; verify b2b collapses by default & expands on click!
    await win.getByTestId('composer-input').fill('@coder delegate internal')
    await win.getByTestId('btn-send').click()
    await win.locator('.msg-row.bot', { hasText: 'Reviewed internal note and approved.' }).waitFor({ state: 'visible', timeout: 8000 })
    const b2bRow = win.locator('.b2b-row').first()
    await b2bRow.waitFor({ state: 'visible' })
    assert.equal(await b2bRow.locator('.b2b-body-wrap').count(), 0, 'Bot-to-bot message should be collapsed by default')
    await b2bRow.locator('.b2b-summary').click()
    await b2bRow.locator('.b2b-body-wrap', { hasText: 'Internal bot-to-bot handoff note.' }).waitFor({ state: 'visible' })
    log('✓ b2b', 'Pure bot-to-bot turn collapsed by default and expanded cleanly on click')

    // Verify dynamic single-line Roster overflow (+N 展开 / 收起 ▴) keeps "+ Bot" unclipped even on narrow 940px window.
    for (const extra of ['architect-bot', 'qa-verifier', 'pm-advisor', 'docs-writer']) {
      store.createBot(extra, { adapter: 'scripted', model: 'claude-sonnet-4-6', extra_args: ['--script', reviewerScript] }, extra)
    }
    store.setRoster(workSpace, ['coder', 'reviewer', 'architect-bot', 'qa-verifier', 'pm-advisor', 'docs-writer'])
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
    await win.getByTestId('roster-pill-docs-writer').waitFor({ state: 'visible' })
    await win.getByTestId('btn-roster-toggle').click()
    store.setRoster(workSpace, ['coder', 'reviewer'])
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1380, 880)
    })
    await win.getByTestId('btn-roster-toggle').waitFor({ state: 'hidden', timeout: 5000 })
    log('✓ overflow', '6-Bot dynamic single-line fold/expand keeps "+ Bot" unclipped at 940×620')

    // Clicking topbar Bot pill opens unified Bots Master-Detail Modal pre-selected on reviewer
    await win.getByTestId('roster-pill-reviewer').click()
    await win.getByTestId('bot-nav-reviewer').waitFor({ state: 'visible' })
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
    // Switch back to reviewer and update model via Advanced override
    await win.getByTestId('bot-nav-reviewer').click()
    await win.getByTestId('adv-toggle').click()
    await win.getByTestId('adv-model-input').fill('v2-pro')
    await win.locator('#h-save').click()
    await win.getByTestId('roster-pill-reviewer').locator('.bot-pill-model', { hasText: 'v2-pro' }).waitFor({ state: 'visible' })
    assert.equal(store.getHarness('reviewer').model, 'v2-pro')

    // Settings modal: switch Light <-> Dark theme + verify Agent CLI list + configure Smart Router + verify invalid timeout toast above modal
    await win.getByTestId('nav-settings').click()
    await win.getByTestId('settings-cli-list').waitFor({ state: 'visible' })
    const cliListText = await win.getByTestId('settings-cli-list').textContent()
    assert(cliListText?.includes('Antigravity') && cliListText?.includes('Codex') && cliListText?.includes('Pi'),
      `Expected friendly CLI list in Settings, got: ${cliListText}`)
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
    assert(store.getSessions(workSpace).fresh?.coder, 'Expected fresh anchor from 开启新话题')
    log('✓ controls', 'Unified Bots modal, Light/Dark theme switch, Smart Router & pure-GUI overflow menu')

    // 5. Right inspector panel (记忆 | 上下文): direct memory edit + context preview.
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
    log('✓ drawer', 'Memory file direct edit persisted + Context breakdown rendered')

    // 6. Cross-process sync: external CLI `yaji send` streams into desktop automatically.
    const ext = spawnSync(process.execPath, [cliPath, 'send', '--cwd', workDir, '@coder external cli ping'], {
      cwd: workDir,
      env: { ...process.env, YAJI_HOME: home, YAJI_SUPERVISED: '0' },
      encoding: 'utf8',
      timeout: 8000,
    })
    assert.equal(ext.status, 0, ext.stderr)
    await win.locator('.msg-row.bot', { hasText: 'Synced from CLI.' }).waitFor({ state: 'visible', timeout: 8000 })
    log('✓ sync', 'External CLI message appeared live in desktop window without reload')

    // 7. Close & relaunch Electron: verify zero UI-private domain state.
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
    await win2.getByTestId('roster-pill-reviewer').waitFor({ state: 'visible' })
    assert.match((await win2.getByTestId('btn-router-toggle').textContent()) || '', /智能路由 · 开/)
    log('✓ restart', 'Full state restored from YAJI_HOME after relaunch')

    await app.close()
    app = null

    const ps = spawnSync('pgrep', ['-f', home], { encoding: 'utf8' })
    assert.equal(ps.stdout.trim(), '', `Expected zero leftover processes for ${home}, found: ${ps.stdout}`)
    log('✓ cleanup', 'Electron exit reaped local engine cleanly with zero orphan processes')
    console.log('\n  Desktop E2E PASSED (9/9 checks)\n')
  } finally {
    if (app) await app.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
