import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getKeychainCacheVersionPath,
  keychainCacheState,
  touchKeychainCacheVersion,
} from '../src/utils/secureStorage/macOsKeychainHelpers.ts'

let duringSecurityRead: () => void = () => {}
const securityRead = mock(() => {
  duringSecurityRead()
  return JSON.stringify({ claudeAiOauth: { accessToken: 'offline-token' } })
})
mock.module('../src/utils/execFileNoThrowPortable.js', () => ({
  execSyncWithDefaults_DEPRECATED: securityRead,
}))

async function loadStorage() {
  return import('../src/utils/secureStorage/macOsKeychainStorage.ts')
}

let tempDir: string
let oldConfig: string | undefined

beforeEach(async () => {
  oldConfig = process.env.CLAUDE_CONFIG_DIR
  tempDir = await mkdtemp(join(tmpdir(), 'flash-keychain-storage-'))
  process.env.CLAUDE_CONFIG_DIR = tempDir
  keychainCacheState.cache = { data: null, cachedAt: 0, cacheVersion: null }
  keychainCacheState.generation = 0
  keychainCacheState.readInFlight = null
  securityRead.mockClear()
  duringSecurityRead = () => {}
})

afterEach(async () => {
  if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = oldConfig
  await rm(tempDir, { recursive: true, force: true })
})

test('missing marker initializes once and the second read uses TTL cache', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')
  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')

  expect(securityRead).toHaveBeenCalledTimes(1)
  const marker = JSON.parse(readFileSync(getKeychainCacheVersionPath(), 'utf8'))
  expect(marker.version).toBe(keychainCacheState.cache.cacheVersion)
})

test('a version change during the security read prevents a stale TTL cache', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  duringSecurityRead = () => touchKeychainCacheVersion()

  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
})
