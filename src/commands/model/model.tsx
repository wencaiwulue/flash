import chalk from 'chalk'
import * as React from 'react'
import type { CommandResultDisplay } from '../../commands.js'
import { ModelPicker } from '../../components/ModelPicker.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { Select } from '../../components/CustomSelect/index.js'
import { COMMON_HELP_ARGS, COMMON_INFO_ARGS } from '../../constants/xml.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { useAppState, useAppStateStore, useSetAppState } from '../../state/AppState.js'
import type { Message } from '../../types/message.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import type { EffortLevel } from '../../utils/effort.js'
import { isBilledAsExtraUsage } from '../../utils/extraUsage.js'
import {
  clearFastModeCooldown,
  isFastModeAvailable,
  isFastModeEnabled,
  isFastModeSupportedByModel,
} from '../../utils/fastMode.js'
import { MODEL_ALIASES } from '../../utils/model/aliases.js'
import {
  checkOpus1mAccess,
  checkSonnet1mAccess,
} from '../../utils/model/check1mAccess.js'
import {
  getDefaultMainLoopModelSetting,
  isOpus1mMergeEnabled,
  renderDefaultModelSetting,
} from '../../utils/model/model.js'
import { isModelAllowed } from '../../utils/model/modelAllowlist.js'
import { validateModel } from '../../utils/model/validateModel.js'
import { switchModelWithHooks } from '../../utils/model/modelSwitch.js'

function useModelSwitchAsk(): {
  confirmAsk: (reason: string) => Promise<boolean>
  askDialog: React.ReactNode
} {
  const [reason, setReason] = React.useState<string | null>(null)
  const resolver = React.useRef<((accepted: boolean) => void) | null>(null)
  const confirmAsk = React.useCallback((nextReason: string) => {
    setReason(nextReason)
    return new Promise<boolean>(resolve => {
      resolver.current = resolve
    })
  }, [])
  const settle = React.useCallback((accepted: boolean) => {
    resolver.current?.(accepted)
    resolver.current = null
    setReason(null)
  }, [])
  React.useEffect(() => () => resolver.current?.(false), [])
  const askDialog = reason === null ? null : (
    <Dialog title="Confirm model switch" subtitle={reason} onCancel={() => settle(false)}>
      <Select
        options={[
          { label: 'Switch model', value: 'yes' },
          { label: 'Keep current model', value: 'no' },
        ]}
        onChange={value => settle(value === 'yes')}
      />
    </Dialog>
  )
  return { confirmAsk, askDialog }
}

function ModelPickerWrapper({
  onDone,
  getMessages,
}: {
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  getMessages: () => readonly Message[]
}): React.ReactNode {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const isFastMode = useAppState(s => s.fastMode)
  const setAppState = useSetAppState()
  const store = useAppStateStore()
  const { confirmAsk, askDialog } = useModelSwitchAsk()

  function handleCancel(): void {
    logEvent('tengu_model_command_menu', {
      action: 'cancel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    onDone(`Kept model as ${chalk.bold(renderModelLabel(mainLoopModel))}`, {
      display: 'system',
    })
  }

  function handleSelect(model: string | null, effort: EffortLevel | undefined): void {
    void handleSelectAsync(model, effort)
  }

  async function handleSelectAsync(
    model: string | null,
    effort: EffortLevel | undefined,
  ): Promise<void> {
    logEvent('tengu_model_command_menu', {
      action: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      from_model: mainLoopModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      to_model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const readModel = () => store.getState().mainLoopModel ?? getDefaultMainLoopModelSetting()
    const result = await switchModelWithHooks({
      fromModel: mainLoopModel ?? getDefaultMainLoopModelSetting(),
      toModel: model ?? getDefaultMainLoopModelSetting(),
      requestedModel: model,
      source: 'picker',
      getMessages,
      getCurrentModel: readModel,
      confirmAsk,
      apply: () => setAppState(prev => ({
        ...prev, mainLoopModel: model, mainLoopModelForSession: null,
      })),
    })
    if (result.status === 'denied') {
      onDone(result.reason, { display: 'system' })
      return
    }

    let message = `Set model to ${chalk.bold(renderModelLabel(model))}`
    if (effort !== undefined) message += ` with ${chalk.bold(effort)} effort`
    let wasFastModeToggledOn = undefined
    if (isFastModeEnabled()) {
      clearFastModeCooldown()
      if (!isFastModeSupportedByModel(model) && isFastMode) {
        setAppState(prev => ({ ...prev, fastMode: false }))
        wasFastModeToggledOn = false
      } else if (isFastModeSupportedByModel(model) && isFastModeAvailable() && isFastMode) {
        message += ` · Fast mode ON`
        wasFastModeToggledOn = true
      }
    }
    if (isBilledAsExtraUsage(model, wasFastModeToggledOn === true, isOpus1mMergeEnabled())) {
      message += ` · Billed as extra usage`
    }
    if (wasFastModeToggledOn === false) message += ` · Fast mode OFF`
    onDone(message)
  }

  return askDialog ?? (
    <ModelPicker
      initial={mainLoopModel}
      sessionModel={mainLoopModelForSession}
      onSelect={handleSelect}
      onCancel={handleCancel}
      isStandaloneCommand
      showFastModeNotice={
        isFastModeEnabled() && isFastMode &&
        isFastModeSupportedByModel(mainLoopModel) && isFastModeAvailable()
      }
    />
  )
}

function SetModelAndClose({
  args,
  onDone,
  getMessages,
}: {
  args: string
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  getMessages: () => readonly Message[]
}): React.ReactNode {
  const isFastMode = useAppState(s => s.fastMode)
  const setAppState = useSetAppState()
  const currentModel = useAppState(s => s.mainLoopModel)
  const store = useAppStateStore()
  const { confirmAsk, askDialog } = useModelSwitchAsk()
  const model = args === 'default' ? null : args

  React.useEffect(() => {
    async function handleModelChange(): Promise<void> {
      if (model && !isModelAllowed(model)) {
        onDone(`Model '${model}' is not available. Your organization restricts model selection.`, { display: 'system' })
        return
      }
      if (model && isOpus1mUnavailable(model)) {
        onDone(`Opus 4.6 with 1M context is not available for your account. Learn more: https://code.claude.com/docs/en/model-config#extended-context-with-1m`, { display: 'system' })
        return
      }
      if (model && isSonnet1mUnavailable(model)) {
        onDone(`Sonnet 4.6 with 1M context is not available for your account. Learn more: https://code.claude.com/docs/en/model-config#extended-context-with-1m`, { display: 'system' })
        return
      }
      if (!model || isKnownAlias(model)) {
        await setModel(model)
        return
      }
      try {
        const { valid, error } = await validateModel(model)
        if (valid) await setModel(model)
        else onDone(error || `Model '${model}' not found`, { display: 'system' })
      } catch (error) {
        onDone(`Failed to validate model: ${(error as Error).message}`, { display: 'system' })
      }
    }

    async function setModel(modelValue: string | null): Promise<void> {
      const readModel = () => store.getState().mainLoopModel ?? getDefaultMainLoopModelSetting()
      const result = await switchModelWithHooks({
        fromModel: currentModel ?? getDefaultMainLoopModelSetting(),
        toModel: modelValue ?? getDefaultMainLoopModelSetting(),
        requestedModel: args || null,
        source: 'command',
        getMessages,
        getCurrentModel: readModel,
        confirmAsk,
        apply: () => setAppState(prev => ({
          ...prev, mainLoopModel: modelValue, mainLoopModelForSession: null,
        })),
      })
      if (result.status === 'denied') {
        onDone(result.reason, { display: 'system' })
        return
      }

      let message = `Set model to ${chalk.bold(renderModelLabel(modelValue))}`
      let wasFastModeToggledOn = undefined
      if (isFastModeEnabled()) {
        clearFastModeCooldown()
        if (!isFastModeSupportedByModel(modelValue) && isFastMode) {
          setAppState(prev => ({ ...prev, fastMode: false }))
          wasFastModeToggledOn = false
        } else if (isFastModeSupportedByModel(modelValue) && isFastMode) {
          message += ` · Fast mode ON`
          wasFastModeToggledOn = true
        }
      }
      if (isBilledAsExtraUsage(modelValue, wasFastModeToggledOn === true, isOpus1mMergeEnabled())) {
        message += ` · Billed as extra usage`
      }
      if (wasFastModeToggledOn === false) message += ` · Fast mode OFF`
      onDone(message)
    }

    void handleModelChange()
  }, [model, onDone, setAppState])

  return askDialog
}

function isKnownAlias(model: string): boolean {
  return (MODEL_ALIASES as readonly string[]).includes(
    model.toLowerCase().trim(),
  )
}

function isOpus1mUnavailable(model: string): boolean {
  const m = model.toLowerCase()
  return (
    !checkOpus1mAccess() &&
    !isOpus1mMergeEnabled() &&
    m.includes('opus') &&
    m.includes('[1m]')
  )
}

function isSonnet1mUnavailable(model: string): boolean {
  const m = model.toLowerCase()
  // Warn about Sonnet and Sonnet 4.6, but not Sonnet 4.5 since that had
  // a different access criteria.
  return (
    !checkSonnet1mAccess() &&
    (m.includes('sonnet[1m]') || m.includes('sonnet-4-6[1m]'))
  )
}

function ShowModelAndClose({
  onDone,
}: {
  onDone: (result?: string) => void
}): React.ReactNode {
  const mainLoopModel = useAppState(s => s.mainLoopModel)
  const mainLoopModelForSession = useAppState(s => s.mainLoopModelForSession)
  const effortValue = useAppState(s => s.effortValue)
  const displayModel = renderModelLabel(mainLoopModel)
  const effortInfo =
    effortValue !== undefined ? ` (effort: ${effortValue})` : ''

  if (mainLoopModelForSession) {
    onDone(
      `Current model: ${chalk.bold(renderModelLabel(mainLoopModelForSession))} (session override from plan mode)\nBase model: ${displayModel}${effortInfo}`,
    )
  } else {
    onDone(`Current model: ${displayModel}${effortInfo}`)
  }

  return null
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  args = args?.trim() || ''
  if (COMMON_INFO_ARGS.includes(args)) {
    logEvent('tengu_model_command_inline_help', {
      args: args as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return <ShowModelAndClose onDone={onDone} />
  }
  if (COMMON_HELP_ARGS.includes(args)) {
    onDone(
      'Run /model to open the model selection menu, or /model [modelName] to set the model.',
      { display: 'system' },
    )
    return
  }

  if (args) {
    logEvent('tengu_model_command_inline', {
      args: args as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return <SetModelAndClose args={args} onDone={onDone} getMessages={() => context.messages} />
  }

  return <ModelPickerWrapper onDone={onDone} getMessages={() => context.messages} />
}

function renderModelLabel(model: string | null): string {
  const rendered = renderDefaultModelSetting(
    model ?? getDefaultMainLoopModelSetting(),
  )
  return model === null ? `${rendered} (default)` : rendered
}
