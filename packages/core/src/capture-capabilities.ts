/** Unenrolled hook compatibility does not establish native authority. Codex's protected
 * enrollment path is validated separately by the processor, never by an env enable flag.
 * Legacy synthetic adapter tests inject this module; production legacy adapters stay gated. */
export function nativeCaptureLimitation(harness: string): string | null {
  if (harness === 'codex') return 'Unenrolled Codex capture is unsupported. Use capture enroll-codex and the protected official TUI launcher for the pinned Linux native path.';
  if (harness === 'claude-code') return 'Claude prompt_id hooks are documented, but native source-account identity is unverified. Native capture is unsupported; use portable ingest.';
  return `${harness} native transcript origin and source-account identity are unverified. Native capture is unsupported; use portable ingest.`;
}
