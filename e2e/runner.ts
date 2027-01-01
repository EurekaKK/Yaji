import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { formatExplain } from '../src/core/context.ts'
import { createRuntime } from '../src/core/runtime.ts'
import type { RuntimeEvent } from '../src/core/types.ts'
import type { Rule } from '../src/plugins/scripted-worker.ts'
import routing from './scenarios/01-routing-seq.ts'
import interrupt from './scenarios/02-interrupt-handoff.ts'
import memory from './scenarios/03-media-project-mem.ts'
import reload from './scenarios/04-self-reload.ts'
import dreaming from './scenarios/05-dreaming.ts'
import tty from './scenarios/06-chat-tty.ts'
import soloGroup from './scenarios/07-solo-group.ts'
import markdownErrors from './scenarios/08-markdown-errors.ts'
import queue from './scenarios/09-queue.ts'
import acp from './scenarios/10-acp.ts'
import initAssets from './scenarios/11-init-assets.ts'
import skillsProgressive from './scenarios/12-skills-progressive.ts'
import routeA from './scenarios/13-route-a.ts'
import router from './scenarios/14-router.ts'
import loungeNew from './scenarios/15-lounge-new.ts'
import fullCoverage from './scenarios/16-full-coverage.ts'
import serverApi from './scenarios/17-server-api.ts'
import botIdentityInit from './scenarios/18-bot-identity-init.ts'

const scenarios = [
  ['01-routing-seq', routing],
  ['02-interrupt-handoff', interrupt],
  ['03-media-project-mem', memory],
  ['04-self-reload', reload],
  ['05-dreaming', dreaming],
  ['06-chat-tty', tty],
  ['07-solo-group', soloGroup],
  ['08-markdown-errors', markdownErrors],
  ['09-queue', queue],
  ['10-acp', acp],
  ['11-init-assets', initAssets],
  ['12-skills-progressive', skillsProgressive],
  ['13-route-a', routeA],
  ['14-router', router],
  ['15-lounge-new', loungeNew],
  ['16-full-coverage', fullCoverage],
  ['17-server-api', serverApi],
  ['18-bot-identity-init', botIdentityInit],
] as const

const color = (n: number, text: string) => process.env.NO_COLOR === undefined ? `\x1b[${n}m${text}\x1b[0m` : text
const elapsed = (start: number) => `${Math.round(performance.now() - start)} ms`

async function fixture(root: string) {
  const home = join(root, 'home')
  const runtime = await createRuntime({ yajiHome: home })
  const { store, host } = runtime
  const events: RuntimeEvent[] = []
  const log = (label: string, message: string, tint = 90) =>
    console.log(`  ${color(tint, label.padEnd(10))} ${message.replaceAll(home, '~/.yaji').replaceAll(root, '<tmp>')}`)

  host.onMessage(event => {
    events.push(event)
    switch (event.type) {
      case 'message': {
        const m = event.message
        const human = m.from === 'human'
        log(`#${m.seq}`, `${color(human ? 36 : 35, m.from)} → ${m.to.join(', ') || 'all'}  ${m.text}`, human ? 36 : 35)
        for (const a of m.attachments ?? []) log('↳ media', `${a.path}  ${a.mime} · ${a.size} B`)
        break
      }
      case 'route': log('↳ wake', event.targets.join(' + ')); break
      case 'turn': {
        const { plan } = event
        log('explain', `${formatExplain(plan).split('\n')[0]} · ${plan.sections.length} sections`, 34)
        if (plan.request.prompt.startsWith('[Room update:')) log('↳ room', plan.request.prompt.split('\n')[0], 33)
        const gap = plan.request.prompt.split('\n').find(line => line.startsWith('Gap:'))
        if (gap) log('↳ gap', gap, 33)
        break
      }
      case 'history': log('↳ pulled', `${event.botId}  $ yaji history --from ${event.from} --to ${event.to}`, 33); break
      case 'no_reply': log('↳ silent', `${event.botId}  NO_REPLY`); break
      case 'activity': log('↳ doing', `${event.botId}  ${event.text}`); break
      case 'queue': log('↳ queued', `${event.botId}  ${event.count}`); break
      case 'turn_error': log('↳ failed', `${event.botId}  ${event.error}`, 33); break
      case 'interrupted': log('■ stopped', `${event.botId}  interrupted`, 33); break
      case 'dream':
        log('dream', `${event.botId} · ${event.mode} · ${event.summary}`, 35)
        if (event.mode === 'notify') {
          for (const line of event.diff) log('', color(line.startsWith('+') ? 32 : 31, line))
        }
        break
      case 'memory_changed':
        for (const file of event.files) {
          log('memory', `${event.botId}  ${file.path}`, 35)
          for (const line of file.lines) log('', color(line.startsWith('+') ? 32 : 31, line))
        }
        break
      case 'limit': log('limit', `${event.max} auto turns`, 33); break
    }
  })

  function space(name: string) {
    const cwd = join(root, name)
    mkdirSync(cwd)
    return store.ensureSpace(cwd)
  }
  function bot(id: string, rules: Rule[]) {
    const script = join(root, id + '.json')
    writeFileSync(script, JSON.stringify(rules))
    store.createBot(id, { adapter: 'scripted', model: 'v1', extra_args: ['--script', script] }, `You are ${id}.`, '', { id })
  }
  function check(name: string, pass: unknown) {
    assert.ok(pass, name)
    log('✓', name, 32)
  }
  return { ...runtime, root, bot, space, log, check, events }
}

export type Scene = Awaited<ReturnType<typeof fixture>>

export async function run(filter = '') {
  const selected = scenarios.filter(([name]) => name.includes(filter))
  if (!selected.length) throw new Error(`No scenario matches "${filter}"`)
  const start = performance.now()
  const results: string[] = []
  let passed = 0
  for (const [name, scenario] of selected) {
    const now = performance.now()
    const root = mkdtempSync(join(tmpdir(), 'yaji-'))
    const prior = process.env.TMPDIR
    process.env.TMPDIR = root // Include child session files in scenario cleanup.
    console.log(color(36, `\n━━ 雅集  /  ${name} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`))
    let success = false
    try {
      await using scene = await fixture(root)
      await scenario(scene)
      success = true
      passed++
    } catch (error) {
      console.error(error)
      process.exitCode = 1
    } finally {
      if (prior === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prior
      rmSync(root, { recursive: true, force: true })
    }
    results.push(`  ${name.padEnd(26)} ${success ? color(32, 'PASS') : color(31, 'FAIL')}  ${elapsed(now).padStart(8)}`)
  }
  console.log(`\n  Scenario                   Result      Time\n${results.join('\n')}\n\n  ${passed}/${selected.length} passed · ${elapsed(start)}\n`)
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { scenario: { type: 'string' } } })
  await run(values.scenario)
}
