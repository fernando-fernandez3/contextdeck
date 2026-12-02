import { SecurityError, type RunnerHarnessId } from '@contextdeck/core';

export interface RunnerCapabilityOptions {
  /**
   * Explicit owner opt-in loaded strictly from a SHA-256-trusted `~/.contextdeck/runners.yaml`.
   * Defaults to `false` so fresh public installs execute zero local CLI commands.
   */
  allowLocalExecution?: boolean;
}

const OPT_IN_CAPABLE_HARNESSES = new Set<RunnerHarnessId>(['codex', 'claude-code']);

/**
 * Capability gate for local CLI runners. Closed by default; only `codex` (`-s read-only`)
 * and `claude-code` (`--safe-mode --restricted --strict-mcp-config --tools ""`) may execute
 * when explicitly opted in via SHA-256-trusted `~/.contextdeck/runners.yaml` (`allowLocalExecution: true`).
 */
export function runnerCapability(
  harness: RunnerHarnessId,
  options?: RunnerCapabilityOptions,
): { execution: boolean; reason: string } {
  if (options?.allowLocalExecution === true && OPT_IN_CAPABLE_HARNESSES.has(harness)) {
    return {
      execution: true,
      reason: `Explicitly opted-in local ${harness} runner via trusted runners.yaml.`,
    };
  }
  const reason = harness === 'codex'
    ? 'Codex 0.164.0 flags were checked in installed help. Native configuration, subscription routing and sandbox enforcement remain unverified.'
    : harness === 'grok'
      ? 'Grok documents a read-only sandbox, but the installed binary and OS enforcement have not been verified.'
      : `${harness} native configuration and permission enforcement have not been verified.`;
  return { execution: false, reason: `${reason} Use MCP or portable context transfer.` };
}
export function assertRunnerCapability(
  harness: RunnerHarnessId,
  options?: RunnerCapabilityOptions,
): void {
  const capability = runnerCapability(harness, options);
  if (!capability.execution) throw new SecurityError(capability.reason);
}
