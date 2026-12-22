import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { SandboxManager as BaseSandboxManager } from '@anthropic-ai/sandbox-runtime'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as settings from '../src/utils/settings/settings.ts'

const spies: Array<{ mockRestore: () => void }> = []
spies.push(
  spyOn(BaseSandboxManager, 'checkDependencies').mockReturnValue({
    errors: [],
    warnings: [],
  }),
  spyOn(BaseSandboxManager, 'isSupportedPlatform').mockReturnValue(true),
)

Object.assign(globalThis, {
  MACRO: {
    VERSION: '1.0.0',
    BUILD_TIME: '',
    PACKAGE_URL: '',
    NATIVE_PACKAGE_URL: '',
    VERSION_CHANGELOG: '',
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
  },
})

const { SandboxManager } = await import(
  '../src/utils/sandbox/sandbox-adapter.ts'
)
const {
  setAdditionalDirectoriesForClaudeMd,
  setCwdState,
  setOriginalCwd,
} = await import('../src/bootstrap/state.ts')
const { finalizeQueryScope, runWithParentSnapshot } = await import(
  '../src/utils/sdkQueryScope.ts'
)

const ownerA = {}
const ownerB = {}
let root: string
let previousConfigDir: string | undefined
let previousHome: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sdk-query-sandbox-scope-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
  process.env.HOME = join(root, 'home')
  setOriginalCwd(root)
  setCwdState(root)
  setAdditionalDirectoriesForClaudeMd([])
  const currentSettings = { sandbox: { enabled: true } }
  spies.push(
    spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(currentSettings),
    spyOn(settings, 'getInitialSettings').mockReturnValue(currentSettings),
    spyOn(settings, 'getSettingsForSource').mockReturnValue(null),
  )
})

afterEach(async () => {
  finalizeQueryScope(ownerA)
  finalizeQueryScope(ownerB)
  setAdditionalDirectoriesForClaudeMd([])
  await SandboxManager.reset()
  while (spies.length > 2) spies.pop()?.mockRestore()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(root, { recursive: true, force: true })
})

async function makeDirectory(name: string): Promise<string> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  return directory
}

test('A cleanup cannot leave its allowWrite in B real runtime reads', async () => {
  const directoryA = await makeDirectory('repo-a')
  await runWithParentSnapshot(undefined, () => {
    setAdditionalDirectoriesForClaudeMd([directoryA])
    SandboxManager.refreshConfig()
    expect(SandboxManager.getFsWriteConfig().allowOnly).toContain(directoryA)
  }, ownerA)

  finalizeQueryScope(ownerA)
  const allowWriteB = await runWithParentSnapshot(undefined, () => {
    setAdditionalDirectoriesForClaudeMd([])
    return SandboxManager.getFsWriteConfig().allowOnly
  }, ownerB)
  expect(allowWriteB).not.toContain(directoryA)
})

test('concurrent A and B execution reads select their own runtime config', async () => {
  const directoryA = await makeDirectory('repo-a')
  const directoryB = await makeDirectory('repo-b')
  let readyCount = 0
  let releaseReads!: () => void
  const bothReady = new Promise<void>(resolve => {
    releaseReads = resolve
  })

  async function refreshThenRead(
    owner: object,
    directory: string,
  ): Promise<string[]> {
    return runWithParentSnapshot(undefined, async () => {
      setAdditionalDirectoriesForClaudeMd([directory])
      SandboxManager.refreshConfig()
      readyCount++
      if (readyCount === 2) releaseReads()
      await bothReady
      return SandboxManager.getFsWriteConfig().allowOnly
    }, owner)
  }

  const [allowWriteA, allowWriteB] = await Promise.all([
    refreshThenRead(ownerA, directoryA),
    refreshThenRead(ownerB, directoryB),
  ])
  expect(allowWriteA).toContain(directoryA)
  expect(allowWriteA).not.toContain(directoryB)
  expect(allowWriteB).toContain(directoryB)
  expect(allowWriteB).not.toContain(directoryA)
})
