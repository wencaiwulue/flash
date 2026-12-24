import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getKeychainCacheVersionPath,
  keychainCacheState,
  primeKeychainCacheFromPrefetch,
  touchKeychainCacheVersion,
} from '../src/utils/secureStorage/macOsKeychainHelpers.ts'
import { createFallbackStorage } from '../src/utils/secureStorage/fallbackStorage.ts'
import { plainTextStorage } from '../src/utils/secureStorage/plainTextStorage.ts'
import type { SecureStorageData } from '../src/utils/secureStorage/types.ts'

const securityWrite = mock(() => ({ exitCode: 1 }))
mock.module('execa', () => ({ execaSync: securityWrite }))

let duringSecurityRead: () => void = () => {}
const securityRead = mock(() => {
  duringSecurityRead()
  return JSON.stringify({ claudeAiOauth: { accessToken: 'offline-token' } })
})
mock.module('../src/utils/execFileNoThrowPortable.js', () => ({
  execSyncWithDefaults_DEPRECATED: securityRead,
}))

let duringSecurityReadAsync: () => void = () => {}
const securityReadAsync = mock(async () => {
  duringSecurityReadAsync()
  return {
    stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'offline-token' } }),
    stderr: '',
    code: 0,
  }
})
mock.module('../src/utils/execFileNoThrow.js', () => ({
  execFileNoThrow: securityReadAsync,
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
  securityWrite.mockClear()
  duringSecurityRead = () => {}
  securityReadAsync.mockClear()
  duringSecurityReadAsync = () => {}
})

function useFileAsConfigDir() {
  const configFile = join(tempDir, 'config-file')
  writeFileSync(configFile, 'not a directory', { mode: 0o600 })
  process.env.CLAUDE_CONFIG_DIR = join(configFile, 'child')
}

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

test('sync read returns Keychain data when marker initialization fails', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()

  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')
  expect(securityRead).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
})

test('sync read serves stale data when marker initialization and security fail', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()
  keychainCacheState.cache = {
    data: { claudeAiOauth: { accessToken: 'stale-token' } },
    cachedAt: 0,
    cacheVersion: null,
  }
  duringSecurityRead = () => {
    throw new Error('security unavailable')
  }

  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('stale-token')
  expect(securityRead).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache.cachedAt).toBeGreaterThan(0)
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
})

test('sync read returns null when marker initialization and security fail', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()
  duringSecurityRead = () => {
    throw new Error('security unavailable')
  }

  expect(macOsKeychainStorage.read()).toBeNull()
  expect(securityRead).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache.cachedAt).toBeGreaterThan(0)
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
})

test('async read returns Keychain data when marker initialization fails', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()

  await expect(macOsKeychainStorage.readAsync()).resolves.toMatchObject({
    claudeAiOauth: { accessToken: 'offline-token' },
  })
  expect(securityReadAsync).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
  expect(keychainCacheState.readInFlight).toBeNull()
})

test('async read serves stale data when marker initialization and security fail', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()
  keychainCacheState.cache = {
    data: { claudeAiOauth: { accessToken: 'stale-token' } },
    cachedAt: 0,
    cacheVersion: null,
  }
  duringSecurityReadAsync = () => {
    throw new Error('security unavailable')
  }

  await expect(macOsKeychainStorage.readAsync()).resolves.toMatchObject({
    claudeAiOauth: { accessToken: 'stale-token' },
  })
  expect(securityReadAsync).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache.cachedAt).toBeGreaterThan(0)
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
  expect(keychainCacheState.readInFlight).toBeNull()
})

test('async read returns null when marker initialization and security fail', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()
  duringSecurityReadAsync = () => {
    throw new Error('security unavailable')
  }

  await expect(macOsKeychainStorage.readAsync()).resolves.toBeNull()
  expect(securityReadAsync).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache.cachedAt).toBeGreaterThan(0)
  expect(keychainCacheState.cache.cacheVersion).toBeNull()
  expect(keychainCacheState.readInFlight).toBeNull()
})

test('update with an unusable marker parent returns failure and still invalidates memory', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()
  keychainCacheState.cache = {
    data: { claudeAiOauth: { accessToken: 'stale-token' } },
    cachedAt: Date.now(),
    cacheVersion: 'stale-version',
  }
  keychainCacheState.generation = 3
  keychainCacheState.readInFlight = Promise.resolve({})

  expect(macOsKeychainStorage.update({
    claudeAiOauth: { accessToken: 'new-token' },
  } as SecureStorageData)).toEqual({ success: false })
  expect(securityWrite).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache).toEqual({
    data: null,
    cachedAt: 0,
    cacheVersion: null,
  })
  expect(keychainCacheState.generation).toBe(4)
  expect(keychainCacheState.readInFlight).toBeNull()
})

test('delete with an unusable marker parent does not throw and still invalidates memory', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  useFileAsConfigDir()
  keychainCacheState.cache = {
    data: { claudeAiOauth: { accessToken: 'stale-token' } },
    cachedAt: Date.now(),
    cacheVersion: 'stale-version',
  }
  keychainCacheState.generation = 5
  keychainCacheState.readInFlight = Promise.resolve({})

  expect(macOsKeychainStorage.delete()).toBe(true)
  expect(securityRead).toHaveBeenCalledTimes(1)
  expect(keychainCacheState.cache).toEqual({
    data: null,
    cachedAt: 0,
    cacheVersion: null,
  })
  expect(keychainCacheState.generation).toBe(6)
  expect(keychainCacheState.readInFlight).toBeNull()
})

test('marker touch failure does not bypass the plaintext fallback', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  mkdirSync(getKeychainCacheVersionPath())
  keychainCacheState.generation = 7
  keychainCacheState.readInFlight = Promise.resolve({})
  const storage = createFallbackStorage(macOsKeychainStorage, plainTextStorage)
  const data = {
    claudeAiOauth: { accessToken: 'fallback-token' },
  } as SecureStorageData

  expect(storage.update(data).success).toBe(true)
  expect(securityWrite).toHaveBeenCalledTimes(1)
  expect(JSON.parse(readFileSync(join(tempDir, '.credentials.json'), 'utf8'))).toEqual(data)
  expect(keychainCacheState.cache).toEqual({
    data: null,
    cachedAt: 0,
    cacheVersion: null,
  })
  expect(keychainCacheState.generation).toBeGreaterThan(7)
  expect(keychainCacheState.readInFlight).toBeNull()
})

test('a corrupt marker is repaired once and subsequent reads use the TTL cache', async () => {
  const { macOsKeychainStorage } = await loadStorage()
  writeFileSync(getKeychainCacheVersionPath(), 'garbage-not-json', { mode: 0o600 })

  for (let i = 0; i < 5; i++) {
    expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('offline-token')
  }

  expect(securityRead).toHaveBeenCalledTimes(1)
  const marker = JSON.parse(readFileSync(getKeychainCacheVersionPath(), 'utf8'))
  expect(marker.version).toBe(keychainCacheState.cache.cacheVersion)
  expect(readdirSync(tempDir).filter(file =>
    file.startsWith('.keychain-cache-version.json.tmp-'),
  )).toEqual([])
})

test('cold-start prefetch without a marker serves the first read without security', async () => {
  const { macOsKeychainStorage } = await loadStorage()

  primeKeychainCacheFromPrefetch(JSON.stringify({
    claudeAiOauth: { accessToken: 'prefetched-token' },
  }))

  expect(keychainCacheState.cache.cacheVersion).toEqual(expect.any(String))
  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('prefetched-token')
  expect(macOsKeychainStorage.read()?.claudeAiOauth?.accessToken).toBe('prefetched-token')
  expect(securityRead).not.toHaveBeenCalled()
})
