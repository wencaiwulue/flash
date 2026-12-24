import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { mock } from 'bun:test'

const role = process.env.WORKER_ROLE!
const testTempDir = process.env.TEST_TEMP_DIR!
const sessionId = process.env.SHARED_SESSION_ID!
const transcriptPath = process.env.TRANSCRIPT_PATH!
const projectRoot = resolve(process.env.TEST_PROJECT_ROOT!)

process.env.CLAUDE_CONFIG_DIR = join(testTempDir, 'config')
process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
process.env.NODE_ENV = 'test'

const marker = (name: string) => join(testTempDir, name)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const waitForMarker = async (name: string) => {
  while (!existsSync(marker(name))) await sleep(5)
}

await mkdir(dirname(transcriptPath), { recursive: true, mode: 0o700 })

if (role === 'lock-holder') {
  const lockfile = await import(join(projectRoot, 'src/utils/lockfile.ts'))
  const release = await lockfile.lock(transcriptPath, { stale: 10000 })
  await writeFile(marker('external-lock-ready'), 'ready')
  await sleep(100)
  await release()
  await writeFile(marker('external-lock-released'), 'released')
  process.exit(0)
}

if (role === 'tombstone-remover') {
  const realFs = await import('fs/promises')
  const realOpen = realFs.open
  const lockfile = await import(join(projectRoot, 'src/utils/lockfile.ts'))

  mock.module('fs/promises', () => ({
    ...realFs,
    open: async (
      path: Parameters<typeof realOpen>[0],
      flags: Parameters<typeof realOpen>[1],
      ...rest: unknown[]
    ) => {
      const fh = await realOpen(path, flags, ...(rest as []))
      if (String(path) === transcriptPath && flags === 'r+') {
        // The fixed remover holds the async lock before opening r+. The old
        // remover does not, which tells the parent how to release the barrier
        // without making the fixed writer wait forever for its own lock.
        if (await lockfile.check(transcriptPath, { stale: 10000 })) {
          await writeFile(marker('remover-lock-acquired'), 'held')
        }
        const originalTruncate = fh.truncate.bind(fh)
        fh.truncate = async (len: number) => {
          await writeFile(marker('remover-ready'), String(len))
          while (
            !existsSync(marker('writer-done')) &&
            !existsSync(marker('release-remover'))
          ) {
            await sleep(5)
          }
          return originalTruncate(len)
        }
      }
      return fh
    },
  }))

  const { switchSession } = await import(
    join(projectRoot, 'src/bootstrap/state.ts')
  )
  const { removeTranscriptMessage, setSessionFileForTesting } = await import(
    join(projectRoot, 'src/utils/sessionStorage.ts')
  )
  switchSession(sessionId as never, dirname(transcriptPath))
  setSessionFileForTesting(transcriptPath)
  await removeTranscriptMessage('target-uuid' as never)
  process.exit(0)
}

if (role === 'locked-writer') {
  await waitForMarker('remover-ready')
  const { switchSession } = await import(
    join(projectRoot, 'src/bootstrap/state.ts')
  )
  const { flushSessionStorage, recordTranscript } = await import(
    join(projectRoot, 'src/utils/sessionStorage.ts')
  )
  switchSession(sessionId as never, dirname(transcriptPath))
  await recordTranscript([
    {
      type: 'user',
      uuid: 'concurrent-uuid',
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'must survive tombstone' },
      isMeta: false,
    } as never,
  ])
  await writeFile(marker('writer-started'), 'started')
  await flushSessionStorage()
  await writeFile(marker('writer-done'), 'done')
  process.exit(0)
}

if (role === 'in-process-reentrancy') {
  const realFs = await import('fs/promises')
  const realAppendFile = realFs.appendFile
  let notifyAppendPaused!: () => void
  let continueAppend!: () => void
  const appendPaused = new Promise<void>(resolve => {
    notifyAppendPaused = resolve
  })
  const appendMayContinue = new Promise<void>(resolve => {
    continueAppend = resolve
  })

  mock.module('fs/promises', () => ({
    ...realFs,
    appendFile: async (
      path: Parameters<typeof realAppendFile>[0],
      data: Parameters<typeof realAppendFile>[1],
      options: Parameters<typeof realAppendFile>[2],
    ) => {
      if (String(path) === transcriptPath && String(data).includes('async-uuid')) {
        notifyAppendPaused()
        await appendMayContinue
      }
      return realAppendFile(path, data, options)
    },
  }))

  const { switchSession } = await import(
    join(projectRoot, 'src/bootstrap/state.ts')
  )
  const lockfile = await import(join(projectRoot, 'src/utils/lockfile.ts'))
  const {
    flushSessionStorage,
    recordTranscript,
    saveCustomTitle,
    setSessionFileForTesting,
  } = await import(join(projectRoot, 'src/utils/sessionStorage.ts'))

  switchSession(sessionId as never, dirname(transcriptPath))
  setSessionFileForTesting(transcriptPath)
  const pendingAppend = (async () => {
    await recordTranscript([
      {
        type: 'user',
        uuid: 'async-uuid',
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'async append' },
        isMeta: false,
      } as never,
    ])
    await flushSessionStorage()
  })()

  await appendPaused
  if (!(await lockfile.check(transcriptPath, { stale: 10000 }))) {
    throw new Error('async append paused without holding the transcript lock')
  }
  await saveCustomTitle(sessionId as never, 'reentrant-title', transcriptPath)
  continueAppend()
  await pendingAppend
  await flushSessionStorage()

  const content = await readFile(transcriptPath, 'utf8')
  const entries = content
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
  if (
    !entries.some(entry => entry.uuid === 'prefix-uuid') ||
    !entries.some(entry => entry.uuid === 'async-uuid') ||
    !entries.some(entry => entry.customTitle === 'reentrant-title')
  ) {
    throw new Error(`in-process writes were lost: ${content}`)
  }
  console.log('REENTRANCY_OK')
  process.exit(0)
}

if (role === 'in-process-tombstone-reentrancy') {
  const realFs = await import('fs/promises')
  const realOpen = realFs.open
  let notifyTruncated!: () => void
  let continueRewrite!: () => void
  const truncated = new Promise<void>(resolve => {
    notifyTruncated = resolve
  })
  const rewriteMayContinue = new Promise<void>(resolve => {
    continueRewrite = resolve
  })

  mock.module('fs/promises', () => ({
    ...realFs,
    open: async (
      path: Parameters<typeof realOpen>[0],
      flags: Parameters<typeof realOpen>[1],
      ...rest: unknown[]
    ) => {
      const fh = await realOpen(path, flags, ...(rest as []))
      if (String(path) === transcriptPath && flags === 'r+') {
        const originalTruncate = fh.truncate.bind(fh)
        fh.truncate = async (len: number) => {
          await originalTruncate(len)
          // Pause after truncation but before removeMessageByUuid writes the
          // surviving suffix back to its new position.
          notifyTruncated()
          await rewriteMayContinue
        }
      }
      return fh
    },
  }))

  const { switchSession } = await import(
    join(projectRoot, 'src/bootstrap/state.ts')
  )
  const {
    flushSessionStorage,
    removeTranscriptMessage,
    saveCustomTitle,
    setSessionFileForTesting,
  } = await import(join(projectRoot, 'src/utils/sessionStorage.ts'))

  switchSession(sessionId as never, dirname(transcriptPath))
  setSessionFileForTesting(transcriptPath)
  const pendingRemoval = removeTranscriptMessage('target-uuid' as never)
  await truncated
  await saveCustomTitle(sessionId as never, 'deferred-title', transcriptPath)
  const contentBeforeRewrite = await readFile(transcriptPath, 'utf8')
  if (contentBeforeRewrite.includes('deferred-title')) {
    throw new Error('sync metadata executed inside the tombstone RMW window')
  }
  continueRewrite()
  await pendingRemoval
  await flushSessionStorage()
  process.exit(0)
}

throw new Error(`Unknown session mutation worker role: ${role}`)
