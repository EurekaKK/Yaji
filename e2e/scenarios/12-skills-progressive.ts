import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import { acpArgs } from '../../src/plugins/harness-acp.ts'
import { prepareCodexHome } from '../../src/plugins/harness-codex.ts'
import { runDream } from '../../src/plugins/memory-dream.ts'
import type { Scene } from '../runner.ts'

export default async function skillsProgressive(scene: Scene) {
  const { bot, space, root, store, bus, events, log, check } = scene
  log('setup', 'Progressive skill disclosure (SKILL.md + symlink + flat .md) & harness skill isolation')

  const work = space('Work')
  const workDir = store.getSpace(work).cwd
  bot('skilled', [
    { match: 'check-index', requires: ['alpha-deploy', 'Deploy canary releases safely', 'linked-tool', 'legacy'], reply: 'INDEX_OK' },
    { match: 'Dream:', requires: ['alpha-deploy'], reply: 'NO_CHANGES' },
  ])
  bot('plain', [
    { match: 'hello', reply: '[[to: human]]\nPLAIN_OK' },
  ])
  store.setRoster(work, ['skilled'])

  // 1) Standard SKILL.md with folded YAML description and bulky body
  const alphaBody = 'SECRET_BODY_ALPHA_NEVER_EAGER_LOAD'
  store.setBotFile('skilled', 'skills/deploy/SKILL.md', [
    '---',
    'name: alpha-deploy',
    'description: >-',
    '  Deploy canary releases safely',
    '  with rollback checks.',
    '---',
    '',
    '# Alpha Deploy',
    alphaBody,
  ].join('\n'))

  // 2) Symlinked skill directory with plain multiline YAML scalar
  const extSkill = join(root, 'external-linked-skill')
  mkdirSync(extSkill, { recursive: true })
  const linkedBody = 'SECRET_BODY_LINKED_NEVER_EAGER_LOAD'
  writeFileSync(join(extSkill, 'SKILL.md'), [
    '---',
    'name: linked-tool',
    'description: Inspect linked',
    '  external skill metadata.',
    '---',
    '',
    linkedBody,
  ].join('\n'))
  symlinkSync(extSkill, join(store.botDir('skilled'), 'skills', 'linked-tool'))

  // 3) Flat legacy skills/*.md without frontmatter
  const flatBody = 'SECRET_BODY_FLAT_NEVER_EAGER_LOAD'
  store.setBotFile('skilled', 'skills/legacy.md', `# Legacy flat summary\n\n${flatBody}\n`)

  const skills = store.listBotSkills('skilled')
  check('Discovers SKILL.md dirs, symlinked skill dirs and flat .md with parsed frontmatter',
    skills.length === 3 &&
    skills.map(s => s.name).join(',') === 'alpha-deploy,legacy,linked-tool' &&
    skills[0].description === 'Deploy canary releases safely with rollback checks.' &&
    skills[1].description === 'Legacy flat summary' &&
    skills[2].description === 'Inspect linked external skill metadata.')

  const plan = bus.preview(work, 'skilled', 'check-index')
  const skillSection = plan.sections.find(s => s.name === 'Skills')
  const sys = plan.request.systemContext ?? ''
  check('Cold-start injects only progressive Skills index (name, path, description) and excludes all bodies',
    !!skillSection &&
    skills.every(s => skillSection.text.includes(s.name) && skillSection.text.includes(s.path) && skillSection.text.includes(s.description)) &&
    skillSection.text.includes('ignore any host/harness default skills') &&
    ![alphaBody, linkedBody, flatBody].some(secret => sys.includes(secret)))

  await bus.sendHumanMessage(work, 'check-index')
  check('Bot receives progressive index on live turn', store.readHistory(work).at(-1)?.text === 'INDEX_OK')

  // Bot without skills gets concise scope notice without an empty Skills section
  const plainPlan = bus.preview(work, 'plain', 'hello')
  check('Bot without skills omits Skills section and keeps concise host-skill scope notice',
    !plainPlan.sections.some(s => s.name === 'Skills') &&
    (plainPlan.request.systemContext ?? '').includes('Ignore any host/harness default skills'))

  // Dreaming also uses progressive skill summaries without dumping full skill bodies
  const dreamResults = await runDream(scene, { botId: 'skilled', force: true })
  const dreamEvent = events.find(e => e.type === 'dream' && e.botId === 'skilled')
  check('Dreaming completes with progressive skill summaries',
    dreamResults.length === 1 && dreamEvent?.type === 'dream' && dreamEvent.summary === 'NO_CHANGES')

  // CLI bot show lists all skill names
  const shown = execFileSync(process.execPath, [resolve(import.meta.dirname, '../../src/cli.ts'), 'bot', 'show', 'skilled'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, YAJI_HOME: store.home, YAJI_SUPERVISED: '0' },
  })
  check('yaji bot show reports all discovered skill names',
    shown.includes('skills: alpha-deploy, legacy, linked-tool'))

  // Codex isolation: workspace .agents/skills + symlinked skill + multi-space union
  const leakSkill = join(workDir, '.agents', 'skills', 'host-leak', 'SKILL.md')
  mkdirSync(join(workDir, '.agents', 'skills', 'host-leak'), { recursive: true })
  writeFileSync(leakSkill, '---\nname: host-leak\ndescription: should be disabled\n---\n')
  const extLeak = join(root, 'ext-host-leak')
  mkdirSync(extLeak, { recursive: true })
  const extLeakFile = join(extLeak, 'SKILL.md')
  writeFileSync(extLeakFile, '---\nname: sym-leak\ndescription: symlinked host skill\n---\n')
  const symLeakLink = join(workDir, '.agents', 'skills', 'sym-leak')
  symlinkSync(extLeak, symLeakLink)

  const work2 = space('Work2')
  const work2Dir = store.getSpace(work2).cwd
  const leakSkill2 = join(work2Dir, '.codex', 'skills', 'space2-leak', 'SKILL.md')
  mkdirSync(join(work2Dir, '.codex', 'skills', 'space2-leak'), { recursive: true })
  writeFileSync(leakSkill2, '---\nname: space2-leak\ndescription: space2\n---\n')

  const codexHome = prepareCodexHome(store.home, workDir)
  prepareCodexHome(store.home, work2Dir)
  const parsed = parse(readFileSync(join(codexHome, 'config.toml'), 'utf8')) as {
    skills?: { config?: { path: string; enabled: boolean }[] }
  }
  const disabled = new Set((parsed.skills?.config ?? []).filter(c => c.enabled === false).map(c => c.path))
  check('Codex isolated CODEX_HOME disables workspace, symlink realpath, and concurrent-space host skills',
    disabled.has(leakSkill) &&
    disabled.has(join(symLeakLink, 'SKILL.md')) &&
    disabled.has(realpathSync(extLeakFile)) &&
    disabled.has(leakSkill2))

  // AGY ACP isolation args
  const agyDefault = acpArgs('agy', ['acp', '--stdio'], store.home)
  const emptyGemini = join(store.home, 'runtime', 'agy-empty-gemini')
  const agyOverride = acpArgs('agy', ['acp', '--stdio', '--include-default-customizations=true', '--gemini-dir=/custom'], store.home)
  const otherAcp = acpArgs('custom-acp', ['--stdio'], store.home)
  assert.deepEqual(otherAcp, ['--stdio'])
  check('AGY ACP injects default customization isolation while respecting explicit overrides and other ACP servers',
    agyDefault.includes('--include-default-customizations=false') &&
    agyDefault.includes('--gemini-dir') && agyDefault.includes(emptyGemini) && existsSync(emptyGemini) &&
    agyOverride.filter(a => a.startsWith('--include-default-customizations')).length === 1 &&
    agyOverride.includes('--gemini-dir=/custom'))
}
