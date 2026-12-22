import chalk from 'chalk'
import figures from 'figures'
import React, { useEffect } from 'react'
import {
  getAdditionalDirectoriesForClaudeMd,
  setAdditionalDirectoriesForClaudeMd,
} from '../../bootstrap/state.js'
import type { LocalJSXCommandContext } from '../../commands.js'
import { MessageResponse } from '../../components/MessageResponse.js'
import { AddWorkspaceDirectory } from '../../components/permissions/rules/AddWorkspaceDirectory.js'
import { Box, Text } from '../../ink.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import {
  applyPermissionUpdate,
  persistPermissionUpdate,
} from '../../utils/permissions/PermissionUpdate.js'
import type { PermissionUpdateDestination } from '../../utils/permissions/PermissionUpdateSchema.js'
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js'
import { executeDirectoryAddedHooks } from '../../utils/hooks.js'
import { createSystemMessage } from '../../utils/messages.js'
import {
  addDirHelpMessage,
  validateDirectoryForWorkspace,
} from './validation.js'
import {
  getAddDirGeneration,
  isCurrentAddDirOwner,
} from './lifecycle.js'

export { invalidateAddDirOwner } from './lifecycle.js'

function AddDirError({
  message,
  args,
  onDone,
}: {
  message: string
  args: string
  onDone: () => void
}): React.ReactNode {
  useEffect(() => {
    // We need to defer calling onDone to avoid the "return null" bug where
    // the component unmounts before React can render the error message.
    // Using setTimeout ensures the error displays before the command exits.
    const timer = setTimeout(onDone, 0)
    return () => clearTimeout(timer)
  }, [onDone])

  return (
    <Box flexDirection="column">
      <Text dimColor>
        {figures.pointer} /add-dir {args}
      </Text>
      <MessageResponse>
        <Text>{message}</Text>
      </MessageResponse>
    </Box>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args?: string,
): Promise<React.ReactNode> {
  const directoryPath = (args ?? '').trim()
  const appState = context.getAppState()
  const owner = context.abortController
  const isCurrentOwner = (generation: number) =>
    isCurrentAddDirOwner(owner, generation)
  const appendHookMessage = (text: string, generation: number, isError = false) => {
    if (!isCurrentOwner(generation)) return
    context.setMessages(prev => {
      if (!isCurrentOwner(generation)) return prev
      return [...prev, createSystemMessage(text, isError ? 'error' : 'info')]
    })
  }

  // Helper to handle adding a directory (shared by both with-path and no-path cases)
  const handleAddDirectory = async (path: string, remember = false) => {
    // Generation marks the owner lifetime, not an individual addition. Every
    // committed addition keeps its own reply; only owner close invalidates it.
    const generation = getAddDirGeneration(owner)
    const destination: PermissionUpdateDestination = remember
      ? 'localSettings'
      : 'session'

    const permissionUpdate = {
      type: 'addDirectories' as const,
      directories: [path],
      destination,
    }

    // Apply to session context
    const latestAppState = context.getAppState()
    const updatedContext = applyPermissionUpdate(
      latestAppState.toolPermissionContext,
      permissionUpdate,
    )
    context.setAppState(prev => ({
      ...prev,
      toolPermissionContext: updatedContext,
    }))

    // Update sandbox config so Bash commands can access the new directory.
    // Bootstrap state is the source of truth for session-only dirs; persisted
    // dirs are picked up via the settings subscription, but we refresh
    // eagerly here to avoid a race when the user acts immediately.
    const currentDirs = getAdditionalDirectoriesForClaudeMd()
    if (!currentDirs.includes(path)) {
      setAdditionalDirectoriesForClaudeMd([...currentDirs, path])
    }
    SandboxManager.refreshConfig()

    let message: string

    if (remember) {
      try {
        persistPermissionUpdate(permissionUpdate)
        message = `Added ${chalk.bold(path)} as a working directory and saved to local settings`
      } catch (error) {
        message = `Added ${chalk.bold(path)} as a working directory. Failed to save to local settings: ${error instanceof Error ? error.message : 'Unknown error'}`
      }
    } else {
      message = `Added ${chalk.bold(path)} as a working directory for this session`
    }

    const messageWithHint = `${message} ${chalk.dim('· /permissions to manage')}`
    onDone(messageWithHint)

    // The addition and its first reply are already settled. Hook feedback is a
    // separate UI-only reply and must not settle onDone a second time.
    void (async () => {
      try {
        for await (const result of executeDirectoryAddedHooks(
          path,
          'slash_command',
          owner.signal,
        )) {
          if (result.blockingError) {
            appendHookMessage(result.blockingError.blockingError, generation, true)
          }
          const message = result.message
          const attachment = message && 'attachment' in message
            ? message.attachment
            : undefined
          if (result.outcome === 'cancelled' && attachment?.type !== 'hook_cancelled') {
            appendHookMessage(
              'DirectoryAdded hook was cancelled or timed out',
              generation,
              true,
            )
          }
          if (!attachment) continue
          if (attachment.type === 'hook_system_message') {
            appendHookMessage(attachment.content, generation)
          } else if (attachment.type === 'hook_non_blocking_error') {
            appendHookMessage(attachment.stderr, generation, true)
          } else if (attachment.type === 'hook_error_during_execution') {
            appendHookMessage(attachment.content, generation, true)
          } else if (attachment.type === 'hook_cancelled') {
            appendHookMessage(
              'DirectoryAdded hook was cancelled or timed out',
              generation,
              true,
            )
          }
        }
      } catch (error) {
        appendHookMessage(
          `DirectoryAdded hook failed: ${error instanceof Error ? error.message : String(error)}`,
          generation,
          true,
        )
      }
    })()
  }

  // When no path is provided, show AddWorkspaceDirectory input form directly
  // and return to REPL after confirmation
  if (!directoryPath) {
    return (
      <AddWorkspaceDirectory
        permissionContext={appState.toolPermissionContext}
        onAddDirectory={handleAddDirectory}
        onCancel={() => {
          onDone('Did not add a working directory.')
        }}
      />
    )
  }

  const result = await validateDirectoryForWorkspace(
    directoryPath,
    appState.toolPermissionContext,
  )

  if (result.resultType !== 'success') {
    const message = addDirHelpMessage(result)

    return (
      <AddDirError
        message={message}
        args={args ?? ''}
        onDone={() => onDone(message)}
      />
    )
  }

  return (
    <AddWorkspaceDirectory
      directoryPath={result.absolutePath}
      permissionContext={appState.toolPermissionContext}
      onAddDirectory={handleAddDirectory}
      onCancel={() => {
        onDone(
          `Did not add ${chalk.bold(result.absolutePath)} as a working directory.`,
        )
      }}
    />
  )
}
