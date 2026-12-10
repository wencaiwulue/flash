import { expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { join } from 'path'

async function writePlugin(
  root: string,
  name: string,
  agent: string,
): Promise<string> {
  const path = join(root, name)
  await mkdir(join(path, '.claude-plugin'), { recursive: true })
  await mkdir(join(path, 'hooks'), { recursive: true })
  await mkdir(join(path, 'commands'), { recursive: true })
  await mkdir(join(path, 'skills', `${name}-skill`), { recursive: true })
  await writeFile(
    join(path, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name, version: '1.0.0', settings: { agent } }),
  )
  await writeFile(
    join(path, 'hooks', 'hooks.json'),
    JSON.stringify({
      description: `${name} hooks`,
      hooks: {
        PreToolUse: [{
          matcher: '*',
          hooks: [{ type: 'command', command: `echo ${name}` }],
        }],
      },
    }),
  )
  await writeFile(
    join(path, 'commands', `${name}-command.md`),
    `---\ndescription: ${name} command\n---\nRun ${name}\n`,
  )
  await writeFile(
    join(path, 'skills', `${name}-skill`, 'SKILL.md'),
    `---\nname: ${name}-skill\ndescription: ${name} skill\n---\nUse ${name}\n`,
  )
  return path
}

test('isolates real plugin settings and hooks across cleanup and run boundaries', async () => {
  const queryEngineActual = await import('../src/QueryEngine.ts?actual')
  let getRegisteredHooks: typeof import('../src/bootstrap/state.ts').getRegisteredHooks
  let getParentManagedSettings: typeof import('../src/utils/settings/managedSettingsRuntime.ts').getParentManagedSettings
  let runHooks: string[] = []
  mock.module('../src/QueryEngine.ts', () => ({
    ...queryEngineActual,
    ask: async function* () {
      runHooks = (getRegisteredHooks()?.PreToolUse ?? []).flatMap(matcher =>
        matcher.hooks.map(hook =>
          'pluginName' in matcher
            ? `${matcher.pluginName}:${hook.type === 'command' ? hook.command : ''}`
            : `callback:${hook.type}`,
        ),
      )
    },
  }))
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?plugin-owner-scope')
  ;({ getRegisteredHooks } = await import('../src/bootstrap/state.ts'))
  ;({ getParentManagedSettings } = await import('../src/utils/settings/managedSettingsRuntime.ts'))
  const root = await mkdtemp(join('/tmp', 'sdk-plugin-scope-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(root, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const pluginA = await writePlugin(root, 'plugin-a', 'agent-A')
  const pluginB = await writePlugin(root, 'plugin-b', 'agent-B')
  const first = createSdkQuery({
    prompt: (async function* () {})(),
    options: {
      tools: [],
      plugins: [{ type: 'local', path: pluginA }],
    },
  })
  const second = createSdkQuery({
    prompt: 'run plugin B',
    options: {
      tools: [],
      plugins: [{ type: 'local', path: pluginB }],
    },
  })
  try {
    await first.reloadPlugins()
    expect((await first.getSettings()).effective.agent).toBe('agent-A')
    await first.return(undefined)

    await second.reloadPlugins()
    expect((await second.getSettings()).effective.agent).toBe('agent-B')
    await second.next()
    expect(runHooks).toEqual(['plugin-b:echo plugin-b'])
    expect(runHooks).not.toContain('plugin-a:echo plugin-a')
    expect(getParentManagedSettings()).toBeUndefined()
  } finally {
    await second.return(undefined).catch(() => {})
    await first.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(root, { recursive: true, force: true })
    mock.module('../src/QueryEngine.ts', () => queryEngineActual)
  }
})

test('keeps dynamic skill discovery in its owning query and out of host state', async () => {
  await import('../src/utils/sdkQuery.ts?dynamic-skill-scope')
  const { runWithParentSnapshot } = await import('../src/utils/sdkQueryScope.ts')
  const {
    addSkillDirectories,
    clearDynamicSkills,
    getDynamicSkills,
  } = await import('../src/skills/loadSkillsDir.ts')
  const root = await mkdtemp(join('/tmp', 'sdk-dynamic-skill-scope-'))
  const ownerA = {}
  const ownerB = {}
  const skillDirA = join(root, 'a', '.claude', 'skills')
  const skillDirB = join(root, 'b', '.claude', 'skills')
  await mkdir(join(skillDirA, 'dynamic-a'), { recursive: true })
  await mkdir(join(skillDirB, 'dynamic-b'), { recursive: true })
  await writeFile(
    join(skillDirA, 'dynamic-a', 'SKILL.md'),
    '---\nname: dynamic-a\ndescription: dynamic A\n---\nA\n',
  )
  await writeFile(
    join(skillDirB, 'dynamic-b', 'SKILL.md'),
    '---\nname: dynamic-b\ndescription: dynamic B\n---\nB\n',
  )
  try {
    clearDynamicSkills()
    await runWithParentSnapshot(undefined, async () => {
      await addSkillDirectories([skillDirA])
      expect(getDynamicSkills().map(skill => skill.name)).toEqual(['dynamic-a'])
    }, ownerA)
    await runWithParentSnapshot(undefined, async () => {
      await addSkillDirectories([skillDirB])
      expect(getDynamicSkills().map(skill => skill.name)).toEqual(['dynamic-b'])
    }, ownerB)
    await runWithParentSnapshot(undefined, () => {
      expect(getDynamicSkills().map(skill => skill.name)).toEqual(['dynamic-a'])
    }, ownerA)
    expect(getDynamicSkills()).toEqual([])
  } finally {
    await runWithParentSnapshot(undefined, () => clearDynamicSkills(), ownerA)
    await runWithParentSnapshot(undefined, () => clearDynamicSkills(), ownerB)
    clearDynamicSkills()
    await rm(root, { recursive: true, force: true })
  }
})

test('keeps concurrent real plugin reloads on their owning query snapshots', async () => {
  const { createSdkQuery } = await import('../src/utils/sdkQuery.ts?concurrent-plugin-owner-scope')
  const root = await mkdtemp(join('/tmp', 'sdk-concurrent-plugins-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(root, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const pluginA = await writePlugin(root, 'plugin-a', 'agent-A')
  const pluginB = await writePlugin(root, 'plugin-b', 'agent-B')
  const first = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], plugins: [{ type: 'local', path: pluginA }] },
  })
  const second = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], plugins: [{ type: 'local', path: pluginB }] },
  })
  try {
    await first.getSettings()
    await second.getSettings()
    const [firstReload, secondReload] = await Promise.all([
      first.reloadPlugins(),
      second.reloadPlugins(),
    ])
    expect(firstReload.plugins.map(plugin => plugin.name)).toEqual(['plugin-a'])
    expect(secondReload.plugins.map(plugin => plugin.name)).toEqual(['plugin-b'])
    const firstCommands = firstReload.commands.map(command => command.name)
    const secondCommands = secondReload.commands.map(command => command.name)
    expect(firstCommands).toContain('plugin-a:plugin-a-command')
    expect(firstCommands).toContain('plugin-a:plugin-a-skill')
    expect(firstCommands).not.toContain('plugin-b:plugin-b-command')
    expect(firstCommands).not.toContain('plugin-b:plugin-b-skill')
    expect(secondCommands).toContain('plugin-b:plugin-b-command')
    expect(secondCommands).toContain('plugin-b:plugin-b-skill')
    expect(secondCommands).not.toContain('plugin-a:plugin-a-command')
    expect(secondCommands).not.toContain('plugin-a:plugin-a-skill')
    expect((await first.getSettings()).effective.agent).toBe('agent-A')
    expect((await second.getSettings()).effective.agent).toBe('agent-B')
  } finally {
    await second.return(undefined).catch(() => {})
    await first.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(root, { recursive: true, force: true })
  }
})
