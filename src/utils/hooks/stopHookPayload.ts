import type { SessionCronTask } from '../../bootstrap/state.js'
import { isBackgroundTask, type TaskState } from '../../tasks/types.js'

export type BackgroundTaskHookItem = {
  id: string
  type: string
  status: 'running' | 'pending'
  description: string
  command?: string
  agent_type?: string
  server?: string
  tool?: string
  name?: string
}

export type SessionCronHookItem = {
  id: string
  schedule: string
  recurring: boolean
  prompt: string
}

function clipHookText(value: string): string {
  if (value.length <= 1000) return value
  return `${value.slice(0, 1000)}… [+${value.length - 1000} chars]`
}

const taskTypes: Record<string, string> = {
  local_bash: 'shell',
  local_agent: 'subagent',
  remote_agent: 'subagent',
  in_process_teammate: 'subagent',
  monitor_mcp: 'monitor',
  local_workflow: 'workflow',
}

export function buildStopHookPayload({
  tasks,
  crons,
  ownerSessionId,
  includeLegacyCrons,
}: {
  tasks: TaskState[]
  crons: Array<Pick<SessionCronTask, 'id' | 'cron' | 'prompt' | 'recurring' | 'ownerSessionId'>>
  ownerSessionId: string
  includeLegacyCrons: boolean
}): {
  background_tasks: BackgroundTaskHookItem[]
  session_crons: SessionCronHookItem[]
} {
  const background_tasks = tasks.filter(isBackgroundTask).map((task): BackgroundTaskHookItem => {
    const value = task as TaskState & {
      command?: string
      agentType?: string
      server?: string
      tool?: string
      serverName?: string
      toolName?: string
      workflowName?: string
    }
    return {
      id: task.id,
      type: taskTypes[task.type] ?? task.type,
      status: task.status === 'pending' ? 'pending' : 'running',
      description: clipHookText(task.description),
      ...(task.type === 'local_bash' && value.command !== undefined
        ? { command: clipHookText(value.command) }
        : {}),
      ...(task.type === 'local_agent' && value.agentType !== undefined
        ? { agent_type: value.agentType }
        : {}),
      ...(task.type === 'monitor_mcp' && (value.server ?? value.serverName) !== undefined
        ? { server: value.server ?? value.serverName }
        : {}),
      ...(task.type === 'monitor_mcp' && (value.tool ?? value.toolName) !== undefined
        ? { tool: value.tool ?? value.toolName }
        : {}),
      ...(task.type === 'local_workflow' && value.workflowName !== undefined
        ? { name: value.workflowName }
        : {}),
    }
  })
  const session_crons = crons
    .filter(cron =>
      cron.ownerSessionId === ownerSessionId ||
      (includeLegacyCrons && cron.ownerSessionId === undefined),
    )
    .map(cron => ({
      id: cron.id,
      schedule: cron.cron,
      recurring: cron.recurring ?? false,
      prompt: clipHookText(cron.prompt),
    }))
  return { background_tasks, session_crons }
}
