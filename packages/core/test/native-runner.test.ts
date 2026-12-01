import { expect, it } from 'vitest';
import { runNativeEphemeral } from '../src/native-runner.js';
const input = { binary: '/does-not-exist', scratchRoot: '/does-not-exist', authFile: '/does-not-exist', mode: 'question' as const, model: 'configured-model', reasoning: 'high', prompt: 'Synthetic context' };
it('refuses every resume or mutation mode before spawning or reading auth', async () => {
  for (const mode of ['session_sync', 'change_request', 'resume']) await expect(runNativeEphemeral({ ...input, mode: mode as any })).rejects.toThrow(/Explicit supported/);
});
it('requires explicit safe model and reasoning and bounded supplied context', async () => {
  for (const patch of [{ model: '' }, { reasoning: '' }, { model: 'model; command' }]) await expect(runNativeEphemeral({ ...input, ...patch })).rejects.toThrow(/Explicit supported/);
  await expect(runNativeEphemeral({ ...input, prompt: 'x'.repeat(128 * 1024 + 1) })).rejects.toThrow(/too large/);
});
