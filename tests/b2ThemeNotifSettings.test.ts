import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import {
  ThemeProvider,
  useTheme,
  useThemeSetting,
} from '../src/components/design-system/ThemeProvider.tsx'
import { renderSync } from '../src/ink/root.ts'
import type { TerminalNotification } from '../src/ink/useTerminalNotification.ts'
import { sendNotification } from '../src/services/notifier.ts'
import { env } from '../src/utils/env.ts'
import {
  getSystemThemeName,
  setCachedSystemTheme,
} from '../src/utils/systemTheme.ts'
import type { ThemeName, ThemeSetting } from '../src/utils/theme.ts'
import {
  getPreferredNotifChannel,
  getTerminalProgressBarEnabled,
  getThemeSetting,
  saveGlobalConfig,
} from '../src/utils/config.ts'
import { setSessionSettingsCache } from '../src/utils/settings/settingsCache.ts'
import { SettingsSchema } from '../src/utils/settings/types.ts'

// Upstream 2.1.311 "Any file" scope with legacy ~/.claude.json fallback: the
// merged settings-file value wins; a legacy value applies only when no settings
// file sets it. getInitialSettings() reads the session settings cache;
// getGlobalConfig() returns TEST_GLOBAL_CONFIG_FOR_TESTING under NODE_ENV=test.
function setSettings(key: string, value: string | boolean | undefined): void {
  setSessionSettingsCache({
    settings: value === undefined ? {} : { [key]: value },
    errors: [],
  })
}

function setGlobal(key: string, value: string | boolean | undefined): void {
  saveGlobalConfig(current => ({ ...current, [key]: value }))
}

describe('getThemeSetting (settings layer + legacy fallback)', () => {
  beforeEach(() => {
    setSettings('theme', undefined)
    setGlobal('theme', undefined)
  })

  it('defaults to dark when neither settings file nor legacy config sets it', () => {
    expect(getThemeSetting()).toBe('dark')
  })

  it('settings-file value overrides legacy config', () => {
    setGlobal('theme', 'dark')
    setSettings('theme', 'light')
    expect(getThemeSetting()).toBe('light')
  })

  it('legacy ~/.claude.json value applies when no settings file sets it', () => {
    setSettings('theme', undefined)
    setGlobal('theme', 'light')
    expect(getThemeSetting()).toBe('light')
  })
})

describe('getPreferredNotifChannel (settings layer + legacy fallback)', () => {
  beforeEach(() => {
    setSettings('preferredNotifChannel', undefined)
    setGlobal('preferredNotifChannel', undefined)
  })

  it('defaults to auto when nothing sets it', () => {
    expect(getPreferredNotifChannel()).toBe('auto')
  })

  it('settings-file value overrides legacy config', () => {
    setGlobal('preferredNotifChannel', 'terminal_bell')
    setSettings('preferredNotifChannel', 'iterm2')
    expect(getPreferredNotifChannel()).toBe('iterm2')
  })

  it('legacy ~/.claude.json value applies when no settings file sets it', () => {
    setSettings('preferredNotifChannel', undefined)
    setGlobal('preferredNotifChannel', 'terminal_bell')
    expect(getPreferredNotifChannel()).toBe('terminal_bell')
  })
})

async function renderThemeProvider(initialState?: ThemeSetting): Promise<{
  setting: ThemeSetting
  current: ThemeName
}> {
  const stdout = new PassThrough() as NodeJS.WriteStream
  const stderr = new PassThrough() as NodeJS.WriteStream
  const stdin = new PassThrough() as NodeJS.ReadStream
  Object.assign(stdout, { columns: 80, rows: 24, isTTY: false })
  Object.assign(stderr, { columns: 80, rows: 24, isTTY: false })
  Object.assign(stdin, { isTTY: false })

  let observed: { setting: ThemeSetting; current: ThemeName } | undefined
  function ThemeConsumer() {
    const [current] = useTheme()
    observed = { setting: useThemeSetting(), current }
    return null
  }

  const instance = renderSync(
    createElement(
      ThemeProvider,
      { initialState },
      createElement(ThemeConsumer),
    ),
    { stdout, stderr, stdin, patchConsole: false, exitOnCtrlC: false },
  )
  try {
    await Bun.sleep(0)
    if (!observed) throw new Error('Theme consumer did not render')
    return observed
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.end()
    stderr.end()
    stdin.end()
  }
}

describe('ThemeProvider effective settings', () => {
  beforeEach(() => {
    setSettings('theme', undefined)
    setGlobal('theme', undefined)
  })

  it('uses the settings-file theme instead of a different legacy value', async () => {
    setGlobal('theme', 'dark')
    setSettings('theme', 'light')

    expect(await renderThemeProvider()).toEqual({
      setting: 'light',
      current: 'light',
    })
  })

  it('uses the legacy theme when the settings file does not set one', async () => {
    setGlobal('theme', 'light')

    expect(await renderThemeProvider()).toEqual({
      setting: 'light',
      current: 'light',
    })
  })

  it('defaults to dark when neither source sets a theme', async () => {
    expect(await renderThemeProvider()).toEqual({
      setting: 'dark',
      current: 'dark',
    })
  })

  it('keeps the explicit initialState override above both config sources', async () => {
    setGlobal('theme', 'dark')
    setSettings('theme', 'light')

    expect(await renderThemeProvider('dark')).toEqual({
      setting: 'dark',
      current: 'dark',
    })
  })

  it('preserves auto as the setting and resolves it to the system theme', async () => {
    const previousSystemTheme = getSystemThemeName()
    setCachedSystemTheme('light')
    try {
      expect(await renderThemeProvider('auto')).toEqual({
        setting: 'auto',
        current: 'light',
      })
    } finally {
      setCachedSystemTheme(previousSystemTheme)
    }
  })
})

async function deliverNotification(): Promise<TerminalNotification> {
  const terminal: TerminalNotification = {
    notifyITerm2: mock(() => {}),
    notifyKitty: mock(() => {}),
    notifyGhostty: mock(() => {}),
    notifyBell: mock(() => {}),
    progress: mock(() => {}),
  }
  await sendNotification(
    { message: 'test notification', notificationType: 'test' },
    terminal,
  )
  return terminal
}

describe('sendNotification effective settings', () => {
  beforeEach(() => {
    setSettings('preferredNotifChannel', undefined)
    setGlobal('preferredNotifChannel', undefined)
  })

  it('delivers through the settings-file channel instead of a different legacy value', async () => {
    setGlobal('preferredNotifChannel', 'terminal_bell')
    setSettings('preferredNotifChannel', 'iterm2')

    const terminal = await deliverNotification()
    expect(terminal.notifyITerm2).toHaveBeenCalledTimes(1)
    expect(terminal.notifyBell).not.toHaveBeenCalled()
  })

  it('delivers through the legacy channel when the settings file does not set one', async () => {
    setGlobal('preferredNotifChannel', 'terminal_bell')

    const terminal = await deliverNotification()
    expect(terminal.notifyBell).toHaveBeenCalledTimes(1)
    expect(terminal.notifyITerm2).not.toHaveBeenCalled()
  })

  it('uses auto channel selection when neither source sets a channel', async () => {
    const previousTerminal = env.terminal
    env.terminal = 'iTerm.app'
    try {
      const terminal = await deliverNotification()
      expect(terminal.notifyITerm2).toHaveBeenCalledTimes(1)
      expect(terminal.notifyBell).not.toHaveBeenCalled()
    } finally {
      env.terminal = previousTerminal
    }
  })
})

describe('getTerminalProgressBarEnabled (settings layer + legacy fallback)', () => {
  beforeEach(() => {
    setSettings('terminalProgressBarEnabled', undefined)
    setGlobal('terminalProgressBarEnabled', undefined)
  })

  it('defaults to true when nothing sets it', () => {
    expect(getTerminalProgressBarEnabled()).toBe(true)
  })

  it('settings-file value false overrides legacy config true', () => {
    setGlobal('terminalProgressBarEnabled', true)
    setSettings('terminalProgressBarEnabled', false)
    expect(getTerminalProgressBarEnabled()).toBe(false)
  })

  it('legacy ~/.claude.json value applies when no settings file sets it', () => {
    setSettings('terminalProgressBarEnabled', undefined)
    setGlobal('terminalProgressBarEnabled', false)
    expect(getTerminalProgressBarEnabled()).toBe(false)
  })
})

// autoConnectIde / autoInstallIdeExtension are Global config (~/.claude.json)
// scope at runtime, but the upstream settings schema still declares the keys, so
// flash declares them for path/type alignment while the runtime read stays on
// GlobalConfig.
describe('IDE settings schema (Global config scope, path/type alignment)', () => {
  it('autoConnectIde accepts boolean and rejects a non-boolean value', () => {
    expect(SettingsSchema().parse({ autoConnectIde: true }).autoConnectIde).toBe(true)
    expect(SettingsSchema().parse({ autoConnectIde: false }).autoConnectIde).toBe(false)
    expect(() => SettingsSchema().parse({ autoConnectIde: 'yes' })).toThrow()
  })

  it('autoInstallIdeExtension accepts boolean and rejects a non-boolean value', () => {
    expect(
      SettingsSchema().parse({ autoInstallIdeExtension: true })
        .autoInstallIdeExtension,
    ).toBe(true)
    expect(() =>
      SettingsSchema().parse({ autoInstallIdeExtension: 'yes' }),
    ).toThrow()
  })
})
