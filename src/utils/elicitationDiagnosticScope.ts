import { AsyncLocalStorage } from 'node:async_hooks'

export const MASKED_ELICITATION_DIAGNOSTIC = '[masked]'

const diagnosticScope = new AsyncLocalStorage<boolean>()

export function runWithElicitationDiagnosticScope<T>(
  personOnly: boolean,
  run: () => T,
): T {
  return diagnosticScope.run(personOnly, run)
}

export function shouldMaskElicitationDiagnostic(): boolean {
  return diagnosticScope.getStore() === true
}

export function maskElicitationDiagnostic<T>(
  diagnostic: T,
): T | typeof MASKED_ELICITATION_DIAGNOSTIC {
  return shouldMaskElicitationDiagnostic()
    ? MASKED_ELICITATION_DIAGNOSTIC
    : diagnostic
}
