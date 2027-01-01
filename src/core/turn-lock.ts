import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { type Store, update } from './store.ts'

interface Owner { pid: number; token: string; ts: string; seq?: number }
interface Turn { seq?: number; controller: AbortController; interrupt?: boolean }

// The short sessions.toml mutex only guards changes of ownership. Never wait for a turn inside it.
export function lockTurn(store: Store, space: string, bot: string, turn: Turn) {
  store.botDir(bot) // Validate the id before interpolating it into filenames.
  const dir = store.spaceDir(space)
  const path = join(dir, `.turn-${bot}.lock`)
  const sessions = join(dir, 'sessions.toml')
  const owner: Owner = { pid: process.pid, token: randomUUID(), ts: new Date().toISOString(), seq: turn.seq }
  const marker = (o: Owner) => join(dir, `.send-${o.pid}-${o.seq}-${bot}`)
  const { signal } = turn.controller
  let interrupted: number | undefined
  function read(): Owner | undefined {
    try { return JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Invalid turn lock: ${path}`, { cause: error })
    }
  }
  function claim() {
    signal.throwIfAborted()
    return update(sessions, () => {
      const prior = read()
      if (prior) {
        if (!Number.isSafeInteger(prior.pid) || prior.pid <= 0) throw new Error(`Invalid turn lock: ${path}`)
        let alive = true
        try { process.kill(prior.pid, 0) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
          alive = false
        }
        if (alive) {
          if (turn.interrupt && turn.seq && prior.seq && prior.seq < turn.seq && interrupted !== prior.seq) {
            writeFileSync(marker(prior), 'stop', { flag: 'r+' })
            interrupted = prior.seq
          }
          return
        }
        if (prior.seq) rmSync(marker(prior), { force: true })
        rmSync(path)
      }
      writeFileSync(path, JSON.stringify(owner), { flag: 'wx' })
      let watcher: ReturnType<typeof watch> | undefined
      try {
        if (turn.seq) {
          const file = marker(owner)
          writeFileSync(file, '')
          watcher = watch(file, () => {
            if (statSync(file, { throwIfNoEntry: false })?.size) turn.controller.abort()
          })
        }
      } catch (error) {
        if (turn.seq) rmSync(marker(owner), { force: true })
        rmSync(path, { force: true })
        throw error
      }
      return {
        interrupted,
        [Symbol.dispose]() {
          watcher?.close()
          update(sessions, () => {
            if (turn.seq) rmSync(marker(owner), { force: true })
            if (read()?.token === owner.token) rmSync(path)
          })
        },
      }
    })
  }
  async function wait() {
    const timeout = Number(process.env.YAJI_LOCK_TIMEOUT_MS ?? 30_000)
    const deadline = Date.now() + (Number.isFinite(timeout) ? timeout : 30_000)
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for ${store.getBotName(bot)} session lock: ${path}`)
      await delay(Math.min(50, remaining), undefined, { signal })
      const lock = claim()
      if (lock) return lock
    }
  }
  return claim() ?? wait()
}
