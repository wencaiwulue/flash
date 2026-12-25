import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SdkHarness } from './sdk.ts'

/** Local marketplace fixture, not the real built-in claude-test plugin. */
export async function writePersonMetadataPlugin(
  h: SdkHarness,
): Promise<Record<string, unknown>> {
  const marketplaceName = 'wp2-person-market'
  const pluginId = `cc-plugin-claude-test@${marketplaceName}`
  const marketplace = join(h.sandbox.project, 'person-marketplace')
  const plugin = join(marketplace, 'plugins', 'claude-test')
  await mkdir(join(marketplace, '.claude-plugin'), { recursive: true })
  await mkdir(join(plugin, '.claude-plugin'), { recursive: true })
  await writeFile(join(marketplace, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: marketplaceName,
    owner: { name: 'WP2 Test' },
    plugins: [{ name: 'cc-plugin-claude-test', source: './plugins/claude-test' }],
  }))
  await writeFile(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'claude-test', version: '1.0.0',
  }))
  await writeFile(join(plugin, '.mcp.json'), JSON.stringify({
    mcpServers: {
      browser: {
        command: process.execPath,
        args: [join(h.sandbox.project, 'external-elicitation-mcp.mjs'), 'person-metadata-fixture'],
      },
    },
  }))

  const pluginConfig = join(h.sandbox.home, '.claude', 'plugins')
  await mkdir(pluginConfig, { recursive: true })
  await writeFile(join(pluginConfig, 'known_marketplaces.json'), JSON.stringify({
    [marketplaceName]: {
      source: { source: 'directory', path: marketplace },
      installLocation: marketplace,
      lastUpdated: '2026-12-23T00:00:00.000Z',
    },
  }))
  await writeFile(join(pluginConfig, 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      [pluginId]: [{ scope: 'user', installPath: plugin, version: '1.0.0' }],
    },
  }))
  return {
    enabledPlugins: { [pluginId]: true },
    extraKnownMarketplaces: {
      [marketplaceName]: { source: { source: 'directory', path: marketplace } },
    },
  }
}
