import { join } from 'node:path'
import { diff } from 'node:util'
import { markdown, readText } from '../core/store.ts'
import type { MemoryDiff, TurnContext, YajiPlugin } from '../core/types.ts'

const guidance = {
  confirm: 'Ask the human before editing long-term memory.',
  notify: 'Write useful updates directly. Changes will be shown to the human.',
  silent: 'Update and prune memory directly without announcing changes.',
}

function paths({ store, botId, space }: TurnContext) {
  const taste = join(store.botDir(botId), 'taste.md')
  const project = space.project && store.projectDir(space.project)
  const dirs = project ? ['memory', 'decisions'].map(dir => join(project, dir)) : []
  return { taste, dirs }
}

function snapshot(ctx: TurnContext) {
  const { taste, dirs } = paths(ctx)
  const files = new Map([[taste, readText(taste)]])
  for (const dir of dirs) {
    for (const [name, text] of Object.entries(markdown(dir))) files.set(join(dir, name), text)
  }
  return files
}

function lines(text = '') {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : []
}

export const memoryDream: YajiPlugin = {
  name: 'memory-dream',
  setup(host) {
    const snapshots = new WeakMap<TurnContext, ReturnType<typeof snapshot>>()
    host.onBeforeContext(ctx => {
      const { taste, dirs } = paths(ctx)
      const mode = ctx.settings.memory_mode
      return [{
        name: 'Memory', source: ctx.store.configPath,
        text: [`Memory (${mode}): ${guidance[mode]}`, `Bot taste: ${taste}`, ...dirs.map(dir => `Project: ${dir}`)].join('\n'),
      }]
    })
    host.onTurnStart(plan => {
      if (plan.settings.memory_mode === 'notify') snapshots.set(plan, snapshot(plan))
    })
    host.onTurnEnd(plan => {
      const before = snapshots.get(plan)
      if (!before) return
      const after = snapshot(plan)
      const files: MemoryDiff[] = []
      for (const path of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(path) === after.get(path)) continue
        const edits = diff(lines(before.get(path)), lines(after.get(path)))
          .filter(([op]) => op !== 0).map(([op, line]) => `${op === 1 ? '-' : '+'} ${line}`)
        if (edits.length) files.push({ path, lines: edits })
      }
      if (files.length) host.emitEvent({ type: 'memory_changed', botId: plan.botId, files })
    })
  },
}
