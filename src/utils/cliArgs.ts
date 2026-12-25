/**
 * Options whose next token is a required value, even when that token looks
 * like another option or the standalone `--` delimiter. Optional-value and
 * boolean options are deliberately absent.
 */
const REQUIRED_VALUE_OPTIONS = new Set([
  '--debug-file',
  '--output-format',
  '--json-schema',
  '--input-format',
  '--thinking',
  '--max-thinking-tokens',
  '--max-turns',
  '--max-budget-usd',
  '--task-budget',
  '--allowedTools',
  '--allowed-tools',
  '--tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--mcp-config',
  '--permission-prompt-tool',
  '--system-prompt',
  '--system-prompt-file',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--permission-mode',
  '--prefill',
  '--deep-link-repo',
  '--deep-link-last-fetch',
  '--resume-session-at',
  '--rewind-files',
  '--model',
  '--effort',
  '--agent',
  '--betas',
  '--fallback-model',
  '--workload',
  '--settings',
  '--managed-settings',
  '--add-dir',
  '--session-id',
  '--name',
  '--agents',
  '--setting-sources',
  '--plugin-dir',
  '--file',
  '--advisor',
  '--messaging-socket-path',
  '--channels',
  '--dangerously-load-development-channels',
  '--agent-id',
  '--agent-name',
  '--team-name',
  '--agent-color',
  '--parent-session-id',
  '--teammate-mode',
  '--agent-type',
  '--sdk-url',
  '--scope',
  '--port',
  '--host',
  '--auth-token',
  '--unix',
  '--workspace',
  '--idle-timeout',
  '--max-sessions',
  '--email',
  '--sparse',
  '--output',
  '--description',
  '--list',
  '--status',
  '--subject',
  '--owner',
  '-n',
  '-s',
  '-l',
])

/**
 * Extract one eager option in a single pass. Required values belonging to
 * other options remain opaque, and only an unconsumed `--` ends option
 * scanning. The remaining argv retains the delimiter and all later literals.
 */
export function extractEagerCliFlagValues(
  flagName: string,
  argv: string[] = process.argv,
): { values: string[]; remaining: string[] } {
  const values: string[] = []
  const remaining: string[] = []
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i]!
    if (arg === '--') {
      remaining.push(...argv.slice(i))
      break
    }
    if (arg === flagName) {
      values.push(argv[i + 1] ?? '')
      i += 2
      continue
    }
    if (arg.startsWith(`${flagName}=`)) {
      values.push(arg.slice(flagName.length + 1))
      i++
      continue
    }
    remaining.push(arg)
    i++
    if (REQUIRED_VALUE_OPTIONS.has(arg) && i < argv.length) {
      remaining.push(argv[i]!)
      i++
    }
  }
  return { values, remaining }
}

/**
 * Parse every occurrence of a CLI flag before Commander.js processes arguments.
 * Both --flag=value and --flag value forms are supported.
 */
export function eagerParseCliFlagValues(
  flagName: string,
  argv: string[] = process.argv,
): string[] {
  return extractEagerCliFlagValues(flagName, argv).values
}

/**
 * Preserve the original first-value semantics used by --settings and
 * --setting-sources. Callers needing last-value behavior can consume all
 * values and select the final occurrence explicitly.
 */
export function eagerParseCliFlag(
  flagName: string,
  argv: string[] = process.argv,
): string | undefined {
  return eagerParseCliFlagValues(flagName, argv)[0]
}

/**
 * Handle the standard Unix `--` separator convention in CLI arguments.
 *
 * When using Commander.js with `.passThroughOptions()`, the `--` separator
 * is passed through as a positional argument rather than being consumed.
 * This means when a user runs:
 *   `cmd --opt value name -- subcmd --flag arg`
 *
 * Commander parses it as:
 *   positional1 = "name", positional2 = "--", rest = ["subcmd", "--flag", "arg"]
 *
 * This function corrects the parsing by extracting the actual command from
 * the rest array when the positional is `--`.
 *
 * @param commandOrValue - The parsed positional that may be "--"
 * @param args - The remaining arguments array
 * @returns Object with corrected command and args
 */
export function extractArgsAfterDoubleDash(
  commandOrValue: string,
  args: string[] = [],
): { command: string; args: string[] } {
  if (commandOrValue === '--' && args.length > 0) {
    return {
      command: args[0]!,
      args: args.slice(1),
    }
  }
  return { command: commandOrValue, args }
}
