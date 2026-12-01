import { vi } from 'vitest';
// Native provider capability is deliberately unavailable. These suites exercise process supervision
// with injected local fake programs, while the process-wide guard rejects every real provider.
vi.mock('../src/runner-capabilities.js', () => ({
  runnerCapability: () => ({ execution: true, reason: 'Injected deterministic fixture capability' }),
  assertRunnerCapability: () => {},
}));
