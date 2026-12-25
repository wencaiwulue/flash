import chalk from 'chalk'
import figures from 'figures'
import * as React from 'react'
import { useEffect, useState } from 'react'
import { Text } from '../ink.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import { toError } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import {
  getEnabledSettingSources,
  getSettingSourceName,
  type SettingSource,
} from '../utils/settings/constants.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import {
  getEnvironmentSelectionInfo,
  resolveDefaultEnvironment,
  type IgnoredEnvironment,
} from '../utils/teleport/environmentSelection.js'
import type { EnvironmentResource } from '../utils/teleport/environments.js'
import { ConfigurableShortcutHint } from './ConfigurableShortcutHint.js'
import { Select } from './CustomSelect/select.js'
import { Byline } from './design-system/Byline.js'
import { Dialog } from './design-system/Dialog.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { LoadingState } from './design-system/LoadingState.js'

const DIALOG_TITLE = 'Select Remote Environment'
const SETUP_HINT = `Configure environments at: https://claude.ai/code`

type Props = {
  onDone: (message?: string) => void
}

type LoadingState = 'loading' | 'updating' | null
type RemoteEnvironmentSettingSource =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'

export function RemoteEnvironmentDialog({ onDone }: Props): React.ReactNode {
  const [loadingState, setLoadingState] = useState<LoadingState>('loading')
  const [environments, setEnvironments] = useState<EnvironmentResource[]>([])
  const [selectedEnvironment, setSelectedEnvironment] =
    useState<EnvironmentResource | null>(null)
  const [selectedEnvironmentSource, setSelectedEnvironmentSource] =
    useState<SettingSource | null>(null)
  const [ignoredEnvironment, setIgnoredEnvironment] =
    useState<IgnoredEnvironment | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function fetchInfo(): Promise<void> {
      try {
        const result = await getEnvironmentSelectionInfo()
        if (cancelled) return
        setEnvironments(result.availableEnvironments)
        setSelectedEnvironment(result.selectedEnvironment)
        setSelectedEnvironmentSource(result.selectedEnvironmentSource)
        setIgnoredEnvironment(result.ignoredEnvironment)
        setLoadingState(null)
      } catch (err) {
        if (cancelled) return
        const fetchError = toError(err)
        logError(fetchError)
        setError(fetchError.message)
        setLoadingState(null)
      }
    }
    void fetchInfo()
    return () => {
      cancelled = true
    }
  }, [])

  function handleSelect(value: string): void {
    if (value === 'cancel') {
      onDone()
      return
    }

    setLoadingState('updating')

    const selectedEnv = environments.find(env => env.environment_id === value)

    if (!selectedEnv) {
      onDone('Error: Selected environment not found')
      return
    }

    const enabledSources = new Set(getEnabledSettingSources())
    if (!enabledSources.has('userSettings')) {
      setError('Cannot select a remote environment: user settings are disabled')
      setLoadingState(null)
      return
    }

    // Write the trusted user selection first. If that fails, leave repository
    // overrides untouched. Later cleanup failures roll back earlier writes so
    // the dialog never reports a selection that the resolver will not use.
    const writes: Array<{
      source: RemoteEnvironmentSettingSource
      value: string | undefined
      previous: string | undefined
    }> = [
      {
        source: 'userSettings',
        value: selectedEnv.environment_id,
        previous: getSettingsForSource('userSettings')?.remote
          ?.defaultEnvironmentId,
      },
    ]
    for (const source of ['projectSettings', 'localSettings'] as const) {
      if (!enabledSources.has(source)) continue
      const previous =
        getSettingsForSource(source)?.remote?.defaultEnvironmentId
      if (previous !== undefined) {
        writes.push({ source, value: undefined, previous })
      }
    }

    const applied: typeof writes = []
    for (const write of writes) {
      const result = updateSettingsForSource(write.source, {
        remote: { defaultEnvironmentId: write.value },
      })
      if (result.error) {
        logError(result.error)
        const rollbackErrors: string[] = []
        for (const appliedWrite of [...applied].reverse()) {
          const rollback = updateSettingsForSource(appliedWrite.source, {
            remote: { defaultEnvironmentId: appliedWrite.previous },
          })
          if (rollback.error) {
            logError(rollback.error)
            rollbackErrors.push(
              `${getSettingSourceName(appliedWrite.source)}: ${rollback.error.message}`,
            )
          }
        }
        setError(
          `Failed to update ${getSettingSourceName(write.source)} settings: ${result.error.message}` +
            (rollbackErrors.length > 0
              ? `; rollback also failed for ${rollbackErrors.join(', ')}`
              : ''),
        )
        setLoadingState(null)
        return
      }
      applied.push(write)
    }

    const effective = resolveDefaultEnvironment()
    const precedenceNote =
      effective.id !== undefined &&
      effective.id !== selectedEnv.environment_id &&
      effective.source !== undefined
        ? ` — note: ${getSettingSourceName(effective.source)} settings pin ${effective.id}, which takes precedence here`
        : ''
    onDone(
      `Set default remote environment to ${chalk.bold(selectedEnv.name)} (${selectedEnv.environment_id})${precedenceNote}`,
    )
  }

  // Loading state
  if (loadingState === 'loading') {
    return (
      <Dialog title={DIALOG_TITLE} onCancel={onDone} hideInputGuide>
        <LoadingState message="Loading environments…" />
      </Dialog>
    )
  }

  // Error state
  if (error) {
    return (
      <Dialog title={DIALOG_TITLE} onCancel={onDone}>
        <Text color="error">Error: {error}</Text>
      </Dialog>
    )
  }

  // No environments available
  if (!selectedEnvironment) {
    return (
      <Dialog title={DIALOG_TITLE} subtitle={SETUP_HINT} onCancel={onDone}>
        <IgnoredEnvironmentWarning ignoredEnvironment={ignoredEnvironment} />
        <Text>No remote environments available.</Text>
      </Dialog>
    )
  }

  // Single environment - just show info
  if (environments.length === 1) {
    return (
      <SingleEnvironmentContent
        environment={selectedEnvironment}
        ignoredEnvironment={ignoredEnvironment}
        onDone={onDone}
      />
    )
  }

  // Multiple environments - show selection UI
  return (
    <MultipleEnvironmentsContent
      environments={environments}
      selectedEnvironment={selectedEnvironment}
      selectedEnvironmentSource={selectedEnvironmentSource}
      ignoredEnvironment={ignoredEnvironment}
      loadingState={loadingState}
      onSelect={handleSelect}
      onCancel={onDone}
    />
  )
}

function IgnoredEnvironmentWarning({
  ignoredEnvironment,
}: {
  ignoredEnvironment: IgnoredEnvironment | null
}): React.ReactNode {
  if (!ignoredEnvironment) return null
  return (
    <Text color="warning">
      Ignoring self-hosted pool default {ignoredEnvironment.id} from{' '}
      {getSettingSourceName(ignoredEnvironment.source)} settings; self-hosted
      pools require user, managed, or --settings.
    </Text>
  )
}

function EnvironmentLabel({
  environment,
}: {
  environment: EnvironmentResource
}): React.ReactNode {
  return (
    <Text>
      {figures.tick} Using <Text bold>{environment.name}</Text>{' '}
      <Text dimColor>({environment.environment_id})</Text>
    </Text>
  )
}

function SingleEnvironmentContent({
  environment,
  ignoredEnvironment,
  onDone,
}: {
  environment: EnvironmentResource
  ignoredEnvironment: IgnoredEnvironment | null
  onDone: () => void
}): React.ReactNode {
  // Handle Enter to continue
  useKeybinding('confirm:yes', onDone, { context: 'Confirmation' })

  return (
    <Dialog title={DIALOG_TITLE} subtitle={SETUP_HINT} onCancel={onDone}>
      <IgnoredEnvironmentWarning ignoredEnvironment={ignoredEnvironment} />
      <EnvironmentLabel environment={environment} />
    </Dialog>
  )
}

function MultipleEnvironmentsContent({
  environments,
  selectedEnvironment,
  selectedEnvironmentSource,
  ignoredEnvironment,
  loadingState,
  onSelect,
  onCancel,
}: {
  environments: EnvironmentResource[]
  selectedEnvironment: EnvironmentResource
  selectedEnvironmentSource: SettingSource | null
  ignoredEnvironment: IgnoredEnvironment | null
  loadingState: LoadingState
  onSelect: (value: string) => void
  onCancel: () => void
}): React.ReactNode {
  const sourceSuffix =
    selectedEnvironmentSource && selectedEnvironmentSource !== 'localSettings'
      ? ` (from ${getSettingSourceName(selectedEnvironmentSource)} settings)`
      : ''

  const subtitle = (
    <Text>
      Currently using: <Text bold>{selectedEnvironment.name}</Text>
      {sourceSuffix}
    </Text>
  )

  return (
    <Dialog
      title={DIALOG_TITLE}
      subtitle={subtitle}
      onCancel={onCancel}
      hideInputGuide
    >
      <IgnoredEnvironmentWarning ignoredEnvironment={ignoredEnvironment} />
      <Text dimColor>{SETUP_HINT}</Text>
      {loadingState === 'updating' ? (
        <LoadingState message="Updating…" />
      ) : (
        <Select
          options={environments.map(env => ({
            label: (
              <Text>
                {env.name} <Text dimColor>({env.environment_id})</Text>
              </Text>
            ),
            value: env.environment_id,
          }))}
          defaultValue={selectedEnvironment.environment_id}
          onChange={onSelect}
          onCancel={() => onSelect('cancel')}
          layout="compact-vertical"
        />
      )}
      <Text dimColor>
        <Byline>
          <KeyboardShortcutHint shortcut="Enter" action="select" />
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Confirmation"
            fallback="Esc"
            description="cancel"
          />
        </Byline>
      </Text>
    </Dialog>
  )
}
