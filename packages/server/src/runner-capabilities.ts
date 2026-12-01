import { SecurityError, type RunnerHarnessId } from '@contextdeck/core';

/** Compatibility evidence is not sandbox enforcement evidence. Only a version/OS/profile
 * combination verified independently of model output may become executable here. There is no
 * user-local switch that bypasses this gate. Tests inject fixture capabilities in their setup. */
export function runnerCapability(harness: RunnerHarnessId): { execution: boolean; reason: string } {
  const reason = harness === 'codex'
    ? 'Codex 0.164.0 flags were checked in installed help. Native configuration, subscription routing and sandbox enforcement remain unverified.'
    : harness === 'grok'
      ? 'Grok documents a read-only sandbox, but the installed binary and OS enforcement have not been verified.'
      : `${harness} native configuration and permission enforcement have not been verified.`;
  return { execution: false, reason: `${reason} Use MCP or portable context transfer.` };
}
export function assertRunnerCapability(harness: RunnerHarnessId): void {
  const capability = runnerCapability(harness);
  if (!capability.execution) throw new SecurityError(capability.reason);
}
