import { afterEach, beforeEach, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { Config } from '../src/components/Settings/Config.tsx'
import { createRoot, type Root } from '../src/ink.ts'
import { KeybindingSetup } from '../src/keybindings/KeybindingProviderSetup.tsx'
import { AppStateProvider } from '../src/state/AppState.tsx'
import type { LocalJSXCommandContext } from '../src/commands.ts'
import { saveGlobalConfig } from '../src/utils/config.ts'
import { setSessionSettingsCache } from '../src/utils/settings/settingsCache.ts'

let activeRoot: Root | undefined
const previousAgentTeams = process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS

function streamPair() {
  const stdout = new PassThrough() as NodeJS.WriteStream
  Object.assign(stdout, { columns: 120, rows: 40, isTTY: false })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })
  const stdin = new PassThrough() as NodeJS.ReadStream
  Object.assign(stdin, {
    isTTY: true,
    isRaw: false,
    setRawMode: (mode: boolean) => {
      Object.assign(stdin, { isRaw: mode })
      return stdin
    },
    ref: () => stdin,
    unref: () => stdin,
  })
  return { stdin, stdout, output: () => stripAnsi(output) }
}

async function waitFor(
  condition: () => boolean,
  output: () => string,
): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for Config to render:\n${output()}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function mountConfig() {
  const streams = streamPair()
  activeRoot = await createRoot({
    stdin: streams.stdin,
    stdout: streams.stdout,
    stderr: streams.stdout,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  const context = {
    messages: [],
    options: { mcpClients: [] },
  } as unknown as LocalJSXCommandContext
  activeRoot.render(
    <AppStateProvider>
      <KeybindingSetup>
        <React.Suspense fallback={null}>
          <Config
            context={context}
            contentHeight={60}
            onClose={() => {}}
            setTabsHidden={() => {}}
          />
        </React.Suspense>
      </KeybindingSetup>
    </AppStateProvider>,
  )
  await waitFor(
    () => streams.output().includes('Teammate mode'),
    streams.output,
  )
  return streams
}

beforeEach(() => {
  process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
  setSessionSettingsCache({ settings: {}, errors: [] })
  saveGlobalConfig(current => ({ ...current, teammateMode: undefined }))
})

afterEach(() => {
  activeRoot?.unmount()
  activeRoot = undefined
  if (previousAgentTeams === undefined) {
    delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
  } else {
    process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = previousAgentTeams
  }
})

test('Config renders the effective in-process default when teammateMode is unset', async () => {
  const streams = await mountConfig()
  const teammateRow = streams
    .output()
    .split('\n')
    .find(line => line.includes('Teammate mode'))
  expect(teammateRow).toMatch(/Teammate mode\s+in-process/)
})
