import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { createServer, type Server } from 'http'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'fs/promises'
import { join } from 'path'
import { strToU8, zipSync } from 'fflate'
import { getTurnZeroSkillDiscovery } from '../src/services/skillSearch/prefetch.ts'
import { searchRemoteSkills } from '../src/services/skillSearch/remoteSearch.ts'
import {
  clearDiscoveredRemoteSkills,
  getDiscoveredRemoteSkill,
  registerDiscoveredRemoteSkill,
} from '../src/services/skillSearch/remoteSkillState.ts'
import type { ToolUseContext } from '../src/Tool.ts'
import {
  createAssistantMessage,
  createUserMessage,
} from '../src/utils/messages.ts'
import {
  clearActivePathsForTesting,
  getActivePathsCount,
  loadRemoteSkill,
  releaseCachedSkill,
} from '../src/services/skillSearch/remoteSkillLoader.ts'
import { getClaudeConfigHomeDir } from '../src/utils/envUtils.ts'
import { SkillHubClient } from '../src/services/skillSearch/skillhubClient.ts'

const { SkillTool } = await import('../src/tools/SkillTool/SkillTool.ts')
const remoteSkillExecutionTest = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? test
  : test.skip

let server: Server
let baseUrl: string
let cacheDir: string
let version = '1.0.0'
let packageEntries: Record<string, Uint8Array> = {}
const originalUrl = process.env.CLAUDE_SKILL_REGISTRY_URL
const originalUserType = process.env.USER_TYPE
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

beforeEach(async () => {
  clearActivePathsForTesting()
  version = '1.0.0'
  packageEntries = {
    'SKILL.md': strToU8('---\nname: demo\n---\nUse demo instructions'),
    'refs/info.txt': strToU8('reference'),
  }
  cacheDir = await mkdtemp(join('/tmp', 'claude-skill-cache-'))
  process.env.CLAUDE_CONFIG_DIR = join(cacheDir, 'config')
  getClaudeConfigHomeDir.cache.clear()
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname === '/api/v1/skills') {
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          code: 0,
          data: [
            {
              namespace: 'default',
              slug: 'demo',
              name: 'Demo Skill',
              description: 'Demonstrate remote skills',
              version,
              id: 'short-demo',
            },
          ],
        }),
      )
      return
    }
    if (url.pathname === '/api/v1/skills/default/demo/resolve') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ code: 0, data: { version } }))
      return
    }
    if (
      url.pathname ===
        `/api/v1/skills/default/demo/versions/${version}/download` ||
      url.pathname === '/api/v1/skills/default/demo/download'
    ) {
      response.setHeader('content-type', 'application/zip')
      response.end(Buffer.from(zipSync(packageEntries)))
      return
    }
    response.statusCode = 404
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  baseUrl = `http://127.0.0.1:${address.port}`
  process.env.CLAUDE_SKILL_REGISTRY_URL = baseUrl
})

afterEach(async () => {
  clearActivePathsForTesting()
  clearDiscoveredRemoteSkills()
  if (originalUrl === undefined) delete process.env.CLAUDE_SKILL_REGISTRY_URL
  else process.env.CLAUDE_SKILL_REGISTRY_URL = originalUrl
  if (originalUserType === undefined) delete process.env.USER_TYPE
  else process.env.USER_TYPE = originalUserType
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  getClaudeConfigHomeDir.cache.clear()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(cacheDir, { recursive: true, force: true })
})

function skillUrl(): string {
  return `${baseUrl}/api/v1/skills/default/demo`
}

describe('SkillHub discovery and loading', () => {
  test('searches, registers canonical skills, and surfaces them in prefetch', async () => {
    const matches = await searchRemoteSkills('demo')
    expect(matches[0]).toMatchObject({
      slug: 'default/demo',
      name: 'Demo Skill',
      shortId: 'short-demo',
    })
    expect(getDiscoveredRemoteSkill('default/demo')?.url).toBe(skillUrl())

    const context = {
      messages: [createUserMessage({ content: 'use demo' })],
      discoveredSkillNames: new Set<string>(),
    } as unknown as ToolUseContext
    const attachments = await getTurnZeroSkillDiscovery(
      'demo',
      context.messages,
      context,
      [],
    )
    expect(attachments).toHaveLength(1)
    expect(attachments[0]?.source).toBe('aki')
    expect(attachments[0]?.skills[0]).toMatchObject({
      name: '_canonical_default/demo',
      shortId: 'short-demo',
    })
  })

  test('downloads safely, caches by version, and invalidates on version change', async () => {
    const leasedPaths: string[] = []
    try {
      const first = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
      leasedPaths.push(first.skillPath)
      expect(first.cacheHit).toBe(false)
      expect(first.content).toContain('Use demo instructions')
      expect(first.fileCount).toBe(2)
      expect(first.totalBytes).toBeGreaterThan(0)
      expect((await stat(join(first.skillPath, 'refs/info.txt'))).isFile()).toBe(true)

      const second = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
      leasedPaths.push(second.skillPath)
      expect(second.cacheHit).toBe(true)
      expect(second.content).toBe(first.content)

      version = '1.0.1'
      packageEntries['SKILL.md'] = strToU8('updated instructions')
      const updated = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
      leasedPaths.push(updated.skillPath)
      expect(updated.cacheHit).toBe(false)
      expect(updated.content).toBe('updated instructions')
    } finally {
      for (const skillPath of leasedPaths) releaseCachedSkill(skillPath)
    }
  })

  test('rechecks an expired cache lease acquired between enumeration and removal', async () => {
    const expired = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
    releaseCachedSkill(expired.skillPath)
    const expiredDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await utimes(expired.skillPath, expiredDate, expiredDate)

    const realFs = await import('fs/promises')
    const realStat = realFs.stat
    const expiredVersionClient = new SkillHubClient({
      baseUrl,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 0, data: { version: '1.0.0' } }), {
          headers: { 'content-type': 'application/json' },
        }),
    })
    let reacquired: Awaited<ReturnType<typeof loadRemoteSkill>> | undefined
    let acquireOnRemove = true
    mock.module('fs/promises', () => ({
      ...realFs,
      stat: async (path: Parameters<typeof realStat>[0]) => {
        const result = await realStat(path)
        if (String(path) === expired.skillPath && acquireOnRemove) {
          acquireOnRemove = false
          // A query-only URL difference avoids joining the outer in-flight
          // request while resolving to the exact same cache key.
          reacquired = await loadRemoteSkill('default/demo', `${skillUrl()}?lease=1`, {
            cacheDir,
            client: expiredVersionClient,
          })
        }
        return result
      },
    }))

    let refreshed: Awaited<ReturnType<typeof loadRemoteSkill>> | undefined
    try {
      version = '2.0.0'
      refreshed = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
      expect(reacquired?.skillPath).toBe(expired.skillPath)
      expect((await stat(expired.skillPath)).isDirectory()).toBe(true)
    } finally {
      if (reacquired) releaseCachedSkill(reacquired.skillPath)
      if (refreshed) releaseCachedSkill(refreshed.skillPath)
      mock.module('fs/promises', () => realFs)
    }
  })

  test('does not replace a leased cache directory after a cache-read failure', async () => {
    const first = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
    const destination = first.skillPath
    await writeFile(join(destination, '.skillhub.json'), 'not-json')
    await writeFile(join(destination, 'lease-sentinel'), 'still in use')
    packageEntries['SKILL.md'] = strToU8('refreshed instructions')

    let cacheError: unknown
    try {
      await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
    } catch (error) {
      cacheError = error
    }
    expect(cacheError).toBeInstanceOf(SyntaxError)
    expect(await readFile(join(destination, 'lease-sentinel'), 'utf8')).toBe(
      'still in use',
    )

    releaseCachedSkill(destination)
    const retry = await loadRemoteSkill('default/demo', skillUrl(), { cacheDir })
    try {
      expect(retry.cacheHit).toBe(false)
      expect(retry.content).toBe('refreshed instructions')
    } finally {
      releaseCachedSkill(retry.skillPath)
      releaseCachedSkill(destination)
    }
  })

  remoteSkillExecutionTest(
    'releases the remote cache lease when SkillTool fails after loading',
    async () => {
      process.env.USER_TYPE = 'ant'
      registerDiscoveredRemoteSkill({
        slug: 'default/demo',
        name: 'Demo Skill',
        description: 'Demonstrate remote skills',
        url: skillUrl(),
      })
      const queryTracking = mock(() => {
        throw new Error('post-load query tracking failure')
      })
      const context = {} as ToolUseContext
      Object.defineProperty(context, 'queryTracking', { get: queryTracking })

      await expect(
        SkillTool.call(
          { skill: '_canonical_default/demo' },
          context,
          undefined as never,
          createAssistantMessage({ content: 'invoke demo' }),
        ),
      ).rejects.toThrow('post-load query tracking failure')

      expect(queryTracking).toHaveBeenCalledTimes(1)
      expect(getActivePathsCount()).toBe(0)
    },
  )

  test('rejects path traversal and symlink entries without writing outside cache', async () => {
    version = '2.0.0'
    packageEntries = { '../escape.txt': strToU8('bad'), 'SKILL.md': strToU8('bad') }
    await expect(
      loadRemoteSkill('default/demo', skillUrl(), { cacheDir }),
    ).rejects.toThrow('Unsafe path')
    await expect(readFile(join(cacheDir, '../escape.txt'), 'utf8')).rejects.toThrow()
  })

  test('rejects symlink entries', async () => {
    version = '3.0.0'
    const bytes = zipSync({ 'SKILL.md': strToU8('bad') })
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let offset = 0; offset + 46 <= bytes.length; offset++) {
      if (view.getUint32(offset, true) !== 0x02014b50) continue
      view.setUint32(offset + 38, 0o120777 << 16, true)
    }
    packageEntries = {}
    server.removeAllListeners('request')
    server.on('request', (request, response) => {
      if (request.url?.includes('/resolve')) {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ code: 0, data: { version } }))
        return
      }
      response.setHeader('content-type', 'application/zip')
      response.end(Buffer.from(bytes))
    })
    await expect(
      loadRemoteSkill('default/demo', skillUrl(), { cacheDir }),
    ).rejects.toThrow('symlink')
  })
})
