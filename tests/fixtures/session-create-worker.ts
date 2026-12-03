import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { mock } from 'bun:test'

const role = process.env.WORKER_ROLE!
const testTempDir = process.env.TEST_TEMP_DIR!
const sessionId = process.env.SHARED_SESSION_ID!
const projectRoot = resolve(process.env.TEST_PROJECT_ROOT!)
const projectCwd = join(testTempDir, 'project')
await mkdir(projectCwd, { recursive: true })
const canonicalProjectCwd = await realpath(projectCwd)
const markerDir = join(testTempDir, 'config', 'projects')
const { sanitizePath } = require(join(projectRoot, 'src/utils/sessionStoragePortable.ts'))
const transcriptPath = join(markerDir, sanitizePath(canonicalProjectCwd), `${sessionId}.jsonl`)

process.env.CLAUDE_CONFIG_DIR = join(testTempDir, 'config')
process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
process.env.NODE_ENV = 'test'

if (role === 'stat-error' || role === 'create-error') {
  await mkdir(dirname(transcriptPath), { recursive: true })
  await writeFile(transcriptPath, JSON.stringify({ uuid: 'sentinel-uuid' }) + '\n')
}

const realFs = await import('fs/promises')
const realStat = realFs.stat
const realWriteFile = realFs.writeFile
mock.module('fs/promises', () => ({
  ...realFs,
  stat: async (path: Parameters<typeof realStat>[0]) => {
    if (role === 'stat-error' && String(path) === transcriptPath) {
      const error = new Error('simulated stat EACCES') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    }
    return realStat(path)
  },
  writeFile: async (
    path: Parameters<typeof realWriteFile>[0],
    data: Parameters<typeof realWriteFile>[1],
    options: Parameters<typeof realWriteFile>[2],
  ) => {
    if (
      role === 'create-error' &&
      String(path) === transcriptPath &&
      data === '' &&
      typeof options === 'object' &&
      options !== null &&
      options.flag === 'wx'
    ) {
      const error = new Error('simulated exclusive create EACCES') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    }
    if (
      role === 'delayed' && String(path) === transcriptPath && data === ''
    ) {
      await realWriteFile(join(testTempDir, 'delayed-entered'), 'ready')
      while (!existsSync(join(testTempDir, 'writer-appended'))) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }
    return realWriteFile(path, data, options)
  },
}))

const { switchSession } = require(join(projectRoot, 'src/bootstrap/state.ts'))
const {
  recordTranscript,
  flushSessionStorage,
} = require(join(projectRoot, 'src/utils/sessionStorage.ts'))

switchSession(sessionId as any, dirname(transcriptPath))
if (role === 'writer') {
  while (!existsSync(join(testTempDir, 'delayed-entered'))) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

await recordTranscript([{
  type: 'user',
  uuid: `${role}-uuid`,
  parentUuid: null,
  message: { role: 'user', content: `${role} message` },
  isMeta: false,
}])
await flushSessionStorage()

if (role === 'writer') {
  await writeFile(join(testTempDir, 'writer-appended'), 'done')
}

const content = await readFile(transcriptPath, 'utf8')
console.log(`TRANSCRIPT_CONTENT:${Buffer.from(content).toString('base64')}`)
process.exit(0)
