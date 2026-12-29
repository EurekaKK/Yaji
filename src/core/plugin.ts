import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  ContextHook, HarnessAdapter, Listener, PluginHost, RouteHook, RuntimeEvent, TurnHook, YajiPlugin,
} from './types.ts'

export class Host implements PluginHost {
  private adapters = new Map<string, HarnessAdapter>()
  private listeners: Listener[] = []
  readonly routes: RouteHook[] = []
  readonly context: ContextHook[] = []
  readonly start: TurnHook[] = []
  readonly end: TurnHook[] = []

  registerHarness(adapter: HarnessAdapter) { this.adapters.set(adapter.name, adapter) }
  async dispose() {
    await Promise.all([...this.adapters.values()].map(async adapter => adapter.dispose?.()))
  }
  harness(name: string) {
    const adapter = this.adapters.get(name)
    if (!adapter) throw new Error(`Unknown harness: ${name}`)
    return adapter
  }
  onRoute(hook: RouteHook) { this.routes.push(hook) }
  onBeforeContext(hook: ContextHook) { this.context.push(hook) }
  onTurnStart(hook: TurnHook) { this.start.push(hook) }
  onTurnEnd(hook: TurnHook) { this.end.push(hook) }
  onMessage(listener: Listener) { this.listeners.push(listener) }
  emitEvent(event: RuntimeEvent) {
    for (const listener of this.listeners) listener(event)
  }

  async load(dir: string) {
    for (const file of readdirSync(dir).sort()) {
      if (!/\.(ts|mjs)$/.test(file) || file.endsWith('.d.ts')) continue
      const plugin: YajiPlugin = (await import(pathToFileURL(join(dir, file)).href)).default
      await plugin.setup(this)
    }
  }
}
