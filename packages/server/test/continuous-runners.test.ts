import { expect, it, vi } from 'vitest';
import { RunnerEntrySchema, RunnerConfigSchema } from '@contextdeck/core';
import { buildRunnerArgs, runTrustedRunnerCommand, type LocalRunnerInfo } from '../src/runner.js';
const base: LocalRunnerInfo = { harness: 'codex', cli: 'codex', label: 'fixture', binaryPath: '/fixture/codex', allowQuestion: true, allowBackfill: true, allowSessionSync: true, allowChangeRequest: false, allowDangerousPermissions: false };
it('gates native transport independently by mode, resume, explicit settings and fixed binary', async () => {
 const runner = { ...base, native: { scratchRoot: '/fixture', authFile: '/fixture/auth.json' }, modes: { question: { model: 'configured-model', reasoning: 'high' as const } } };
 const input = { runner, cwd: '/fixture', prompt: 'synthetic', timeoutMs: 1000 };
 await expect(runTrustedRunnerCommand({ ...input, mode: 'session_sync' })).rejects.toThrow(/Resume/);
 await expect(runTrustedRunnerCommand({ ...input, mode: 'change_request' })).rejects.toThrow(/Resume/);
 await expect(runTrustedRunnerCommand({ ...input, mode: 'question', nativeSessionId: 'thread' })).rejects.toThrow(/Resume/);
 await expect(runTrustedRunnerCommand({ ...input, mode: 'backfill' })).rejects.toThrow(/explicit/);
 await expect(runTrustedRunnerCommand({ ...input, mode: 'question', runner: { ...runner, allowQuestion: false } })).rejects.toThrow(/authorized/);
 await expect(runTrustedRunnerCommand({ ...input, mode: 'question' })).rejects.toThrow();
});
it('uses explicit per-mode model/reasoning without arbitrary argv and disables Grok execution', () => {
 const entry = RunnerEntrySchema.parse({ modes: { question: { model: 'gpt-6-astra', reasoning: 'high' }, backfill: { model: 'gpt-6.1' } } });
 const args = buildRunnerArgs({ ...base, modes: entry.modes }, 'question');
 expect(args).toContain('gpt-6-astra'); expect(args).toContain('model_reasoning_effort="high"'); expect(args.at(-1)).toBe('-');
 expect(buildRunnerArgs({ ...base, modes: entry.modes }, 'backfill')).toContain('gpt-6.1');
 expect(() => RunnerEntrySchema.parse({ modes: { question: { model: '--dangerous' } } })).toThrow();
 expect(() => RunnerEntrySchema.parse({ extraArgv: ['--dangerous'] })).toThrow();
 expect(RunnerConfigSchema.parse({ runners: { grok: {} } }).runners.grok).toBeDefined();
 expect(() => buildRunnerArgs({ ...base, harness: 'grok' }, 'question')).toThrow('disabled');
});

it('keeps production capabilities closed by default and allows only codex/claude-code on explicit allowLocalExecution opt-in', async () => {
 const native = await vi.importActual<typeof import('../src/runner-capabilities.js')>('../src/runner-capabilities.js');
 for (const harness of ['codex', 'claude-code', 'grok', 'antigravity'] as const) {
  expect(native.runnerCapability(harness).execution).toBe(false);
  expect(() => native.assertRunnerCapability(harness)).toThrow(/verified/);
 }
 expect(native.runnerCapability('codex', { allowLocalExecution: true }).execution).toBe(true);
 expect(native.runnerCapability('claude-code', { allowLocalExecution: true }).execution).toBe(true);
 expect(native.runnerCapability('grok', { allowLocalExecution: true }).execution).toBe(false);
 expect(native.runnerCapability('antigravity', { allowLocalExecution: true }).execution).toBe(false);
});
