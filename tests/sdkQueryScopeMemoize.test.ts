import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createSdkQuery } from '../src/utils/sdkQuery.ts'
import { loadAllPluginsCacheOnly } from '../src/utils/plugins/pluginLoader.ts'

test('evicts owner-keyed memoize entries on final query cleanup', async () => {
  const home = await mkdtemp(join('/tmp', 'sdk-query-scope-memoize-'))
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  process.env.ANTHROPIC_API_KEY = 'offline-test-placeholder'
  const baselineSize = loadAllPluginsCacheOnly.cache.size
  const query = createSdkQuery({
    prompt: (async function* () {})(),
    options: { tools: [], persistSession: false },
  })
  try {
    await query.getSettings()
    // Explicit reload also exercises loadAllPlugins()'s manual warm of the
    // cache-only memoize, not just resolver-populated entries.
    await query.reloadPlugins()
    expect(loadAllPluginsCacheOnly.cache.size).toBeGreaterThan(baselineSize)
    await query.return(undefined)
    expect(loadAllPluginsCacheOnly.cache.size).toBe(baselineSize)
  } finally {
    await query.return(undefined).catch(() => {})
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
    await rm(home, { recursive: true, force: true })
  }
})
