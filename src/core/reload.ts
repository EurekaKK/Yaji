import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export const RELOAD_EXIT_CODE = 75
export const CLI_ERROR_EXIT_CODE = 76
export const sourceDir = process.env.YAJI_REPO || resolve(import.meta.dirname, '../..')

export function releaseTarget(home: string, name: 'current' | 'prev') {
  const path = join(home, 'runtime', name)
  return existsSync(join(path, 'src/cli.ts')) ? realpathSync(path) : undefined
}

function link(target: string, dest: string) {
  const temp = `${dest}.${randomUUID()}`
  symlinkSync(target, temp)
  try { renameSync(temp, dest) } finally { rmSync(temp, { force: true }) }
}

export function defaultHome(dev = process.env.YAJI_CHANNEL === 'dev') {
  return process.env.YAJI_HOME || join(homedir(), dev ? '.yaji-dev' : '.yaji')
}

export function ensureRuntimeBin(home: string) {
  const dev = process.env.YAJI_CHANNEL === 'dev'
  const dir = join(home, 'runtime/bin')
  const target = resolve(sourceDir, dev ? 'src/dev.ts' : 'src/supervisor.ts')
  const names = dev ? ['yaji', 'yaji-dev'] : ['yaji']
  for (const name of names) {
    const path = join(dir, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isSymbolicLink()) throw new Error(`File already exists: ${path}`)
    if (stat && readlinkSync(path) === target) continue
    mkdirSync(dir, { recursive: true })
    link(target, path)
  }
}

export function activate(home: string, release: string) {
  const runtime = join(home, 'runtime')
  link(release, join(runtime, 'current'))
  writeFileSync(join(runtime, '.reload'), basename(release))
}

function publish(home: string, repo: string) {
  const runtime = join(home, 'runtime')
  const releases = join(runtime, 'releases')
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const release = join(releases, id)
  mkdirSync(release, { recursive: true })
  try {
    for (const name of ['src', 'e2e', 'package.json', 'tsconfig.json', 'docs']) {
      const path = join(repo, name)
      if (name === 'docs' && !existsSync(path)) continue
      cpSync(path, join(release, name), { recursive: true })
    }
    if (!existsSync(join(release, 'src/cli.ts'))) throw new Error('Missing src/cli.ts')
    symlinkSync(resolve(repo, 'node_modules'), join(release, 'node_modules'))
  } catch (error) {
    rmSync(release, { recursive: true, force: true })
    throw error
  }

  const previous = releaseTarget(home, 'current')
  if (previous) link(previous, join(runtime, 'prev'))
  activate(home, resolve(release))
  const keep = new Set([releaseTarget(home, 'current'), releaseTarget(home, 'prev')])
  const ids = readdirSync(releases).filter(name => /^\d+-[\da-f]{8}$/.test(name)).sort().reverse()
  for (const old of ids.slice(5)) {
    const path = join(releases, old)
    if (!keep.has(realpathSync(path))) rmSync(path, { recursive: true })
  }
  return id
}

export function selfReload({ home, fromDir, preflightCmd }: {
  home: string; fromDir: string; preflightCmd?: string
}) {
  const command = preflightCmd ?? process.env.YAJI_PREFLIGHT_CMD ?? 'pnpm typecheck && pnpm e2e'
  const result = spawnSync(command, { cwd: fromDir, shell: true, stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(`preflight failed (${result.error?.message ?? result.signal ?? 'exit ' + result.status})`)
  }
  return publish(home, fromDir)
}

export function installBin({
  dev = process.env.YAJI_CHANNEL === 'dev',
  home = defaultHome(dev),
  binDir = dev ? join(home, 'bin') : join(homedir(), '.local/bin'),
  repoDir = sourceDir,
}: { dev?: boolean; home?: string; binDir?: string; repoDir?: string } = {}) {
  mkdirSync(binDir, { recursive: true })
  const name = dev ? 'yaji-dev' : 'yaji'
  const path = join(binDir, name)
  if (existsSync(path) && !lstatSync(path).isSymbolicLink()) throw new Error(`File already exists: ${path}`)
  if (!releaseTarget(home, 'current')) publish(home, repoDir)
  link(resolve(repoDir, dev ? 'src/dev.ts' : 'src/supervisor.ts'), path)
  return { path, home, channel: dev ? 'dev' : 'prod' } as const
}
