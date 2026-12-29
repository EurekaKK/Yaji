import { join } from 'node:path'
import { acpPlugin } from '../plugins/harness-acp.ts'
import { agyPlugin } from '../plugins/harness-agy.ts'
import { codexPlugin } from '../plugins/harness-codex.ts'
import { piPlugin } from '../plugins/harness-pi.ts'
import { scripted } from '../plugins/harness-scripted.ts'
import { memoryDream } from '../plugins/memory-dream.ts'
import { router } from '../plugins/router.ts'
import { Bus } from './bus.ts'
import { Host } from './plugin.ts'
import { ensureRuntimeBin } from './reload.ts'
import { Store } from './store.ts'
import type { YajiPlugin } from './types.ts'

export async function createRuntime({ yajiHome, plugins = [] }: { yajiHome?: string; plugins?: YajiPlugin[] } = {}) {
  const store = new Store(yajiHome)
  ensureRuntimeBin(store.home)
  const host = new Host()
  const builtins = [scripted(store.home), codexPlugin(store.home), piPlugin(store.home), agyPlugin, acpPlugin, memoryDream, router]
  for (const plugin of [...builtins, ...plugins]) await plugin.setup(host)
  await host.load(join(store.home, 'plugins'))
  const dispose = () => host.dispose()
  return { store, host, bus: new Bus(store, host), dispose, [Symbol.asyncDispose]: dispose }
}

export type Runtime = Awaited<ReturnType<typeof createRuntime>>
