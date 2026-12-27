import { join } from 'node:path'
import { scripted } from '../plugins/harness-scripted.ts'
import { memoryDream } from '../plugins/memory-dream.ts'
import { Bus } from './bus.ts'
import { Host } from './plugin.ts'
import { Store } from './store.ts'
import type { YajiPlugin } from './types.ts'

export async function createRuntime({ yajiHome, plugins = [] }: { yajiHome?: string; plugins?: YajiPlugin[] } = {}) {
  const store = new Store(yajiHome)
  const host = new Host()
  for (const plugin of [scripted(store.home), memoryDream, ...plugins]) await plugin.setup(host)
  await host.load(join(store.home, 'plugins'))
  return { store, host, bus: new Bus(store, host) }
}

export type Runtime = Awaited<ReturnType<typeof createRuntime>>
